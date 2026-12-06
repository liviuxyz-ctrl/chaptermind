#!/usr/bin/env node
// One-command deploy of the ChapterMind RAG Worker: backup -> migrations -> deploy -> smoke test.
//
//   node cloudflare-rag/scripts/deploy.mjs [--yes] [--smoke-config <file.json>] [--dry-run]
//
//   --smoke-config  JSON with ragEndpointUrl, ragApiKey and (if the Worker sits behind Cloudflare
//                   Access) ragCfAccessClientId, ragCfAccessClientSecret; optional smokeQuery.
//                   Keep it in a gitignored file (e.g. ../.local-cf-rag-import.json). The URL, key
//                   and headers are never printed.
//   --yes           do not ask before applying migrations and deploying
//   --dry-run       print the wrangler commands instead of running them (no Cloudflare login needed);
//                   the smoke test still runs against --smoke-config (e.g. a local stub)
//
// Every step is printed; any failure aborts. If anything fails after the database was changed, the
// exact restore commands for the backup taken in step 3 are printed.

import { createInterface } from 'node:readline/promises';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAG_DIR, DB_NAME, runWrangler, parseD1Json } from './lib-wrangler.mjs';
import { SCHEMA_QUERY, exportableTables, buildRestoreSql } from './lib-backup.mjs';

const MARK_0001_SQL =
  "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_init.sql');";

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = { yes: false, dryRun: false, smokeConfig: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--smoke-config') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new UsageError('--smoke-config needs a file path');
      opts.smokeConfig = v;
    } else if (a.startsWith('--smoke-config=')) {
      opts.smokeConfig = a.slice('--smoke-config='.length);
      if (!opts.smokeConfig) throw new UsageError('--smoke-config needs a file path');
    } else throw new UsageError(`unknown argument: ${a}`);
  }
  return opts;
}

export function loadSmokeConfig(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read smoke config (${err.code || 'invalid JSON'})`);
  }
  for (const f of ['ragEndpointUrl', 'ragApiKey']) {
    if (typeof raw[f] !== 'string' || !raw[f].trim()) throw new UsageError(`smoke config is missing ${f}`);
  }
  let url;
  try {
    url = new URL(raw.ragEndpointUrl.trim());
  } catch {
    throw new UsageError('smoke config ragEndpointUrl is not a URL');
  }
  return {
    base: url.href.replace(/\/+$/, ''),
    key: raw.ragApiKey.trim(),
    accessId: typeof raw.ragCfAccessClientId === 'string' ? raw.ragCfAccessClientId.trim() : '',
    accessSecret: typeof raw.ragCfAccessClientSecret === 'string' ? raw.ragCfAccessClientSecret.trim() : '',
    query: typeof raw.smokeQuery === 'string' && raw.smokeQuery.trim() ? raw.smokeQuery.trim() : 'introduction overview summary',
  };
}

async function smokeFetch(cfg, path, { key = cfg.key, body } = {}) {
  const headers = { Authorization: `Bearer ${key}` };
  if (cfg.accessId && cfg.accessSecret) {
    headers['CF-Access-Client-Id'] = cfg.accessId;
    headers['CF-Access-Client-Secret'] = cfg.accessSecret;
  }
  if (body) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(cfg.base + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual', // an Access login redirect must not count as success
      signal: AbortSignal.timeout(30_000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, json };
  } catch (err) {
    // never echo the URL: report only the error class / code
    return { status: 0, json: null, error: err?.cause?.code || err?.name || 'fetch failed' };
  }
}

/** Snapshot used before and after the deploy. */
export async function takeSnapshot(cfg) {
  const health = await smokeFetch(cfg, '/health');
  const search = await smokeFetch(cfg, '/search', { body: { query: cfg.query, topK: 3 } });
  return {
    healthStatus: health.status,
    healthError: health.error,
    videoCount: health.json?.videoCount,
    chunkCount: health.json?.chunkCount,
    expectedDims: health.json?.expectedDims,
    searchStatus: search.status,
    searchHits: Array.isArray(search.json?.hits) ? search.json.hits.length : null,
  };
}

/**
 * Pure comparison of the before/after snapshots. Returns { pass, failures[] }.
 * `before` may be null when there was no pre-deploy snapshot (then only absolute checks apply).
 */
export function compareSmoke(before, after, wrongKeyStatus) {
  const failures = [];
  if (after.healthStatus !== 200) failures.push(`/health returned ${after.healthStatus || after.healthError}`);
  if (before) {
    if (after.videoCount !== before.videoCount) failures.push(`videoCount changed: ${before.videoCount} -> ${after.videoCount}`);
    if (after.chunkCount !== before.chunkCount) failures.push(`chunkCount changed: ${before.chunkCount} -> ${after.chunkCount}`);
  }
  if (!(Number.isInteger(after.expectedDims) && after.expectedDims > 0)) failures.push('/health has no expectedDims (old Worker still serving?)');
  if (after.searchStatus !== 200) failures.push(`/search returned ${after.searchStatus}`);
  else if (!(after.searchHits > 0)) failures.push('/search returned no hits (set "smokeQuery" in the smoke config to a phrase from your library)');
  if (wrongKeyStatus !== 401) failures.push(`a wrong API key got ${wrongKeyStatus}, expected 401`);
  return { pass: failures.length === 0, failures };
}

// ---------------------------------------------------------------------------------------------
function q(arg) {
  return /[\s"';&|<>()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}
function fmt(args) {
  return `npx wrangler ${args.map(q).join(' ')}`;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}\nusage: node cloudflare-rag/scripts/deploy.mjs [--yes] [--smoke-config <file.json>] [--dry-run]`);
    process.exit(2);
  }
  if (opts.help) {
    console.log('usage: node cloudflare-rag/scripts/deploy.mjs [--yes] [--smoke-config <file.json>] [--dry-run]');
    return;
  }
  const dry = opts.dryRun;
  let smokeCfg = null;
  if (opts.smokeConfig) {
    try {
      smokeCfg = loadSmokeConfig(opts.smokeConfig);
    } catch (err) {
      console.error(`error: ${err.message}`);
      process.exit(2);
    }
  }

  let dbChanged = false;
  let restoreHint = null;
  const step = (n, title) => console.log(`\n[${n}] ${title}${dry ? '  (dry run)' : ''}`);
  const abort = (msg) => {
    console.error(`\nABORTED: ${msg}`);
    if (dbChanged && restoreHint) printRestore(restoreHint);
    process.exit(1);
  };
  /** Run (or, in dry-run, print) a wrangler command. */
  const wr = async (args, { capture = false, input } = {}) => {
    console.log(`    $ ${fmt(args)}`);
    if (dry) return { code: 0, stdout: '', stderr: '' };
    const r = await runWrangler(args, { inherit: !capture, input });
    return r;
  };

  // [0] preflight: the database id must be filled in
  const wranglerCfg = readFileSync(join(RAG_DIR, 'wrangler.jsonc'), 'utf8');
  if (wranglerCfg.includes('REPLACE_WITH_YOUR_D1_DATABASE_ID')) {
    const msg = 'wrangler.jsonc still has database_id REPLACE_WITH_YOUR_D1_DATABASE_ID; put your D1 database id there first (npx wrangler d1 list).';
    if (!dry) abort(msg);
    console.log(`note: ${msg}`);
  }

  // 1. logged in?
  step(1, 'Check Cloudflare login (wrangler whoami)');
  const who = await wr(['whoami'], { capture: true });
  const whoText = who.stdout + who.stderr;
  if (!dry && (who.code !== 0 || /not authenticated|not logged in/i.test(whoText) || !/logged in|associated with the email|Account ID/i.test(whoText))) {
    console.error('Not logged in to Cloudflare.\nrun: npx wrangler login');
    process.exit(1);
  }
  console.log(dry ? '    (login not checked in a dry run)' : '    logged in');

  // 2. smoke "before"
  let before = null;
  if (smokeCfg) {
    step(2, 'Smoke test before deploy (/health, /search)');
    before = await takeSnapshot(smokeCfg);
    if (before.healthStatus !== 200) abort(`/health before deploy returned ${before.healthStatus || before.healthError}; fix access first.`);
    console.log(`    videoCount=${before.videoCount} chunkCount=${before.chunkCount} searchHits=${before.searchHits}`);
  }

  // 3. backup
  step(3, 'Back up the remote D1 database');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupTime = new Date(Date.now() - 1000).toISOString();
  const backupDir = join(RAG_DIR, 'backups');
  const base = join(backupDir, ts);
  const relBase = relative(process.cwd(), base).replace(/\\/g, '/');
  mkdirSync(backupDir, { recursive: true });
  const ignored = spawnSync('git', ['check-ignore', '-q', join(backupDir, 'x.sql')], { cwd: RAG_DIR }).status === 0;
  if (!ignored) abort(`${backupDir} is not gitignored; refusing to write a database backup there.`);
  const schemaRes = await wr(['d1', 'execute', DB_NAME, '--remote', '--json', `--command=${SCHEMA_QUERY}`], { capture: true });
  if (schemaRes.code !== 0) abort(`reading the schema failed:\n${(schemaRes.stderr || schemaRes.stdout).slice(-800)}`);
  const schemaRows = dry ? [] : parseD1Json(schemaRes.stdout).at(-1)?.results ?? [];
  const tables = dry ? ['video_meta', 'chunks', 'kb_entries', 'kb_profile', 'd1_migrations'] : exportableTables(schemaRows);
  if (!dry) writeFileSync(`${base}.schema.json`, JSON.stringify(schemaRows, null, 2));
  const sqlFile = `${base}.sql`;
  restoreHint = { restoreFile: `${relBase}.restore.sql`, backupTime };
  if (tables.length === 0) {
    console.log('    database is empty (no tables): nothing to back up');
  } else {
    // A plain `d1 export` refuses databases with an FTS5 virtual table; export the real tables.
    const ex = await wr(['d1', 'export', DB_NAME, '--remote', '-y', `--output=${sqlFile}`, ...tables.flatMap((t) => ['--table', t])]);
    if (ex.code !== 0) abort('d1 export failed (see output above).');
    if (!dry) {
      let size = 0;
      try {
        size = statSync(sqlFile).size;
      } catch {}
      if (size === 0) abort(`backup file ${sqlFile} is missing or empty.`);
      writeFileSync(`${base}.restore.sql`, buildRestoreSql(schemaRows, readFileSync(sqlFile, 'utf8')));
      console.log(`    backup: ${relBase}.sql (${size} bytes), restore script: ${relBase}.restore.sql`);
    } else {
      console.log(`    would write ${relBase}.sql, ${relBase}.schema.json, ${relBase}.restore.sql`);
    }
  }

  // 4. pending migrations
  step(4, 'Pending migrations');
  const list = await wr(['d1', 'migrations', 'list', DB_NAME, '--remote']);
  if (list.code !== 0) abort('migrations list failed.');

  // 5. confirm
  if (!opts.yes && !dry) {
    step(5, 'Confirm');
    if (!process.stdin.isTTY) abort('stdin is not a terminal; pass --yes to proceed without a prompt.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('    Apply the migrations above and deploy the Worker? [y/N] ')).trim().toLowerCase();
    rl.close();
    if (answer !== 'y' && answer !== 'yes') abort('cancelled by user (nothing was changed).');
  }

  // 6. migrations
  step(6, 'Apply migrations');
  const hasTable = (n) => schemaRows.some((r) => r.type === 'table' && r.name === n);
  if (dry) {
    console.log('    (if d1_migrations is missing and chunks exists, 0001_init.sql is recorded as applied first:)');
    console.log(`    $ ${fmt(['d1', 'execute', DB_NAME, '--remote', `--command=${MARK_0001_SQL}`])}`);
  } else if (!hasTable('d1_migrations') && hasTable('chunks')) {
    console.log('    database was created from the old schema.sql: recording 0001_init.sql as applied');
    dbChanged = true;
    const mark = await wr(['d1', 'execute', DB_NAME, '--remote', '-y', `--command=${MARK_0001_SQL}`]);
    if (mark.code !== 0) abort('recording 0001 failed.');
  }
  dbChanged = true;
  const apply = await wr(['d1', 'migrations', 'apply', DB_NAME, '--remote']);
  if (apply.code !== 0) abort('migrations apply failed (D1 rolls a failed migration file back; check the output above).');

  // 7. deploy
  step(7, 'Deploy the Worker');
  const dep = await wr(['deploy']);
  if (dep.code !== 0) abort('wrangler deploy failed.');

  // 8. smoke "after"
  if (smokeCfg) {
    step(8, 'Smoke test after deploy');
    const after = await takeSnapshot(smokeCfg);
    const wrong = await smokeFetch(smokeCfg, '/health', { key: `wrong-${Date.now()}` });
    const result = compareSmoke(before, after, wrong.status);
    console.log(`    videoCount=${after.videoCount} chunkCount=${after.chunkCount} expectedDims=${after.expectedDims} searchHits=${after.searchHits} wrongKey=${wrong.status}`);
    if (!result.pass) {
      console.error(`\nSMOKE TEST: FAIL\n${result.failures.map((f) => `  - ${f}`).join('\n')}`);
      printRestore(restoreHint);
      process.exit(1);
    }
    console.log('\nSMOKE TEST: PASS');
  } else {
    console.log('\nDeployed. (No --smoke-config given: smoke test skipped.)');
  }
  if (dry) {
    console.log('\n(dry run) On a failure after step 6 this would print:');
    printRestore(restoreHint);
  }
}

function printRestore({ restoreFile, backupTime }) {
  console.error(
    [
      '',
      'To restore the database to the state before this deploy, run from cloudflare-rag/ EITHER:',
      `  npx wrangler d1 time-travel restore ${DB_NAME} --timestamp=${backupTime}`,
      'OR, from the backup file taken in step 3:',
      `  npx wrangler d1 execute ${DB_NAME} --remote --file=${relative(RAG_DIR, join(process.cwd(), restoreFile)).replace(/\\/g, '/')}`,
      'and put the previous Worker version back with:',
      '  npx wrangler rollback',
    ].join('\n')
  );
}

const norm = (p) => resolve(p).toLowerCase();
if (process.argv[1] && norm(fileURLToPath(import.meta.url)) === norm(process.argv[1])) {
  main().catch((err) => {
    console.error(`ABORTED: ${err?.message || err}`);
    process.exit(1);
  });
}
