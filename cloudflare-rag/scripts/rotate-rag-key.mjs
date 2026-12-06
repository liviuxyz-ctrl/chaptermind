#!/usr/bin/env node
// Rotate the Worker's RAG_API_KEY.
//
//   node cloudflare-rag/scripts/rotate-rag-key.mjs <settings.json> [--dry-run]
//
// 1. generates a new random key (32 bytes, base64url)
// 2. writes it to a temp file next to <settings.json> (ragApiKey field, other fields preserved);
//    the temp name keeps the extension (<name>.tmp.json) so the same gitignore rule covers it
// 3. sets it with `wrangler secret put RAG_API_KEY`, passing it on stdin (never as an argument)
// 4. moves the temp file over <settings.json>
// The key is never printed. Both <settings.json> and the temp file must be gitignored (checked with
// git check-ignore) when they are inside a git work tree.
// --dry-run: checks the file and prints the command; generates nothing persistent, writes nothing.

import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { runWrangler } from './lib-wrangler.mjs';

function fail(msg, code = 1) {
  console.error(`error: ${msg}`);
  process.exit(code);
}

/** `<dir>/<name>.tmp.json` for `<dir>/<name>.json`, else `<file>.tmp`. */
function tempPathFor(file) {
  const ext = extname(file);
  if (ext.toLowerCase() === '.json') return join(dirname(file), `${basename(file, ext)}.tmp${ext}`);
  return `${file}.tmp`;
}

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const rest = args.filter((a) => a !== '--dry-run');
if (rest.length !== 1 || rest[0].startsWith('--')) {
  fail('usage: node cloudflare-rag/scripts/rotate-rag-key.mjs <settings.json> [--dry-run]', 2);
}
const file = resolve(rest[0]);
const tmp = tempPathFor(file);

let settings;
try {
  settings = JSON.parse(readFileSync(file, 'utf8'));
} catch (err) {
  fail(`cannot read ${file} as JSON (${err.code || 'invalid JSON'})`);
}
if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail(`${file} must contain a JSON object`);

const inRepo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dirname(file), encoding: 'utf8' }).stdout?.trim() === 'true';
if (inRepo) {
  for (const p of [file, tmp]) {
    if (spawnSync('git', ['check-ignore', '-q', p], { cwd: dirname(file) }).status !== 0) {
      fail(`${p} is inside a git repository but not gitignored; refusing to write a secret there.`);
    }
  }
}

const newKey = randomBytes(32).toString('base64url');

if (dry) {
  console.log('(dry run) would run: npx wrangler secret put RAG_API_KEY   (new key piped on stdin)');
  console.log(`(dry run) would write the new key to ${tmp}, then move it over ${file}`);
  console.log(`(dry run) would set ragApiKey in ${file} (fields kept: ${Object.keys(settings).filter((k) => k !== 'ragApiKey').join(', ') || 'none'})`);
  console.log(`rotated; paste the new key from ${file} into the extension's Search index settings   (dry run: nothing changed)`);
  process.exit(0);
}

writeFileSync(tmp, JSON.stringify({ ...settings, ragApiKey: newKey }, null, 2) + '\n', { mode: 0o600 });
let r;
try {
  r = await runWrangler(['secret', 'put', 'RAG_API_KEY'], { input: newKey });
} catch (err) {
  r = { code: -1, stdout: '', stderr: String(err?.message || err) };
}
if (r.code !== 0) {
  // The secret was not set: the new key is useless, so it must not stay on disk.
  rmSync(tmp, { force: true });
  // wrangler never echoes the secret; still, strip it defensively before printing its output
  fail(`wrangler secret put failed; the old key is still active and ${file} is unchanged.\n${(r.stderr || r.stdout).split(newKey).join('***').slice(-800)}`);
}
try {
  renameSync(tmp, file);
} catch (err) {
  // The secret IS set now: the old key no longer works and the only copy of the new one is in tmp.
  fail(
    `the new key is ACTIVE on the Worker, but moving ${tmp} over ${file} failed (${err?.code || err?.message || err}).\n` +
      `The new key is in ${tmp}: move that file over ${file} yourself (do not delete it), then paste the key into the extension's Search index settings.`
  );
}
console.log(`rotated; paste the new key from ${file} into the extension's Search index settings`);
