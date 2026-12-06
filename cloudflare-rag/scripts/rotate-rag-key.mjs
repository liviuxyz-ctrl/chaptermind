#!/usr/bin/env node
// Rotate the Worker's RAG_API_KEY.
//
//   node cloudflare-rag/scripts/rotate-rag-key.mjs <settings.json> [--dry-run]
//
// 1. generates a new random key (32 bytes, base64url)
// 2. writes it to <settings.json>.tmp (ragApiKey field, other fields preserved)
// 3. sets it with `wrangler secret put RAG_API_KEY`, passing it on stdin (never as an argument)
// 4. moves the .tmp file over <settings.json>
// The key is never printed. <settings.json> must be gitignored (checked with git check-ignore).
// --dry-run: checks the file and prints the command; generates nothing persistent, writes nothing.

import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { runWrangler } from './lib-wrangler.mjs';

function fail(msg, code = 1) {
  console.error(`error: ${msg}`);
  process.exit(code);
}

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const rest = args.filter((a) => a !== '--dry-run');
if (rest.length !== 1 || rest[0].startsWith('--')) {
  fail('usage: node cloudflare-rag/scripts/rotate-rag-key.mjs <settings.json> [--dry-run]', 2);
}
const file = resolve(rest[0]);

let settings;
try {
  settings = JSON.parse(readFileSync(file, 'utf8'));
} catch (err) {
  fail(`cannot read ${file} as JSON (${err.code || 'invalid JSON'})`);
}
if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail(`${file} must contain a JSON object`);

const inRepo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dirname(file), encoding: 'utf8' }).stdout?.trim() === 'true';
if (inRepo && spawnSync('git', ['check-ignore', '-q', file], { cwd: dirname(file) }).status !== 0) {
  fail(`${file} is inside a git repository but not gitignored; refusing to write a secret there.`);
}

const newKey = randomBytes(32).toString('base64url');
const tmp = `${file}.tmp`;

if (dry) {
  console.log('(dry run) would run: npx wrangler secret put RAG_API_KEY   (new key piped on stdin)');
  console.log(`(dry run) would set ragApiKey in ${file} (fields kept: ${Object.keys(settings).filter((k) => k !== 'ragApiKey').join(', ') || 'none'})`);
  console.log(`rotated; paste the new key from ${file} into the extension's Search index settings   (dry run: nothing changed)`);
  process.exit(0);
}

writeFileSync(tmp, JSON.stringify({ ...settings, ragApiKey: newKey }, null, 2) + '\n', { mode: 0o600 });
const r = await runWrangler(['secret', 'put', 'RAG_API_KEY'], { input: newKey });
if (r.code !== 0) {
  rmSync(tmp, { force: true });
  // wrangler never echoes the secret; still, strip it defensively before printing its output
  fail(`wrangler secret put failed; the old key is still active and ${file} is unchanged.\n${(r.stderr || r.stdout).split(newKey).join('***').slice(-800)}`);
}
renameSync(tmp, file);
console.log(`rotated; paste the new key from ${file} into the extension's Search index settings`);
