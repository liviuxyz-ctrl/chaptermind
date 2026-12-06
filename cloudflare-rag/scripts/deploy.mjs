#!/usr/bin/env node
// One-command deploy of the ChapterMind RAG Worker: build check -> backup -> migrations -> deploy -> smoke test.
//
//   node cloudflare-rag/scripts/deploy.mjs [--yes] [--smoke-config <file.json>] [--allow-empty] [--dry-run]
//
//   --smoke-config  JSON with ragEndpointUrl, ragApiKey and (if the Worker sits behind Cloudflare
//                   Access) ragCfAccessClientId, ragCfAccessClientSecret; optional smokeQuery.
//                   Keep it in a gitignored file (e.g. ../.local-cf-rag-import.json). The URL, key
//                   and headers are never printed.
//   --yes           do not ask before applying migrations and deploying
//   --allow-empty   continue when the remote database has no tables at all (a brand-new database);
//                   without it an empty table list aborts, because then there is nothing to restore
//   --dry-run       print the wrangler commands instead of running them (no Cloudflare login needed);
//                   the smoke test still runs against --smoke-config (e.g. a local stub)
//
// Every step is printed; any failure aborts. The Worker is built (`wrangler deploy --dry-run`)
// before anything touches the database. The backup is verified (row count per table == INSERTs in
// the export) before any migration runs. If anything fails after the database was changed, the
// restore commands for that backup are printed.

import { createInterface } from 'node:readline/promises';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAG_DIR, DB_NAME, runWrangler, parseD1Json } from './lib-wrangler.mjs';
import {
  SCHEMA_QUERY,
  exportableTables,
  buildRestoreSql,
  rowCountQuery,
  rowCountsFromResults,
  countInsertsPerTable,
  verifyBackupCounts,
} from './lib-backup.mjs';

const MARK_0001_SQL =
  "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_init.sql');";

const USAGE = 'usage: node cloudflare-rag/scripts/deploy.mjs [--yes] [--smoke-config <file.json>] [--allow-empty] [--dry-run]';

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = { yes: false, dryRun: false, smokeConfig: null, help: false, allowEmpty: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--allow-empty') opts.allowEmpty = true;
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

/** Thrown by the injected exit() in tests; the real CLI exits the process instead. */
export class DeployExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/**
 * The deploy flow. `deps` exists so test-local/deploy-dry-run.mjs can run the real (non-dry) code
 * paths against a stub wrangler: runWrangler, log, error, exit, wranglerConfigText, backupDir,
 * gitIgnored(path), isTTY, cwd.
 */
export async function runDeploy(argv, deps = {}) {
  const log = deps.log ?? ((m) => console.log(m));
  const error = deps.error ?? ((m) => console.error(m));
  const exit =
    deps.exit ??
    ((code) => {
      process.exit(code);
    });
  const runner = deps.runWrangler ?? runWrangler;
  const cwd = deps.cwd ?? process.cwd();

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    error(`error: ${err.message}\n${USAGE}`);
    return exit(2);
  }
  if (opts.help) {
    log(USAGE);
    return;
  }
  const dry = opts.dryRun;
  let smokeCfg = null;
  if (opts.smokeConfig) {
    try {
      smokeCfg = loadSmokeConfig(opts.smokeConfig);
    } catch (err) {
      error(`error: ${err.message}`);
      return exit(2);
    }
  }

  let dbChanged = false;
  let restoreHint = null;
  const step = (n, title) => log(`\n[${n}] ${title}${dry ? '  (dry run)' : ''}`);
  const printRestore = (hint) => error(restoreText(hint, cwd));
  const abort = (msg) => {
    error(`\nABORTED: ${msg}`);
    if (dbChanged && restoreHint) printRestore(restoreHint);
    exit(1);
    throw new DeployExit(1); // only reached when an injected exit() returns
  };
  /** Run (or, in dry-run, print) a wrangler command. */
  const wr = async (args, { capture = false, input } = {}) => {
    log(`    $ ${fmt(args)}`);
    if (dry) return { code: 0, stdout: '', stderr: '' };
    return runner(args, { inherit: !capture, input });
  };

  // [0] preflight: the database id must be filled in
  const wranglerCfg = deps.wranglerConfigText ?? readFileSync(join(RAG_DIR, 'wrangler.jsonc'), 'utf8');
  if (wranglerCfg.includes('REPLACE_WITH_YOUR_D1_DATABASE_ID')) {
    const msg = 'wrangler.jsonc still has database_id REPLACE_WITH_YOUR_D1_DATABASE_ID; put your D1 database id there first (npx wrangler d1 list).';
    if (!dry) abort(msg);
    log(`note: ${msg}`);
  }

  // 1. logged in?
  step(1, 'Check Cloudflare login (wrangler whoami)');
  const who = await wr(['whoami'], { capture: true });
  const whoText = who.stdout + who.stderr;
  if (!dry && (who.code !== 0 || /not authenticated|not logged in/i.test(whoText) || !/logged in|associated with the email|Account ID/i.test(whoText))) {
    error('Not logged in to Cloudflare.\nrun: npx wrangler login');
    exit(1);
    throw new DeployExit(1);
  }
  log(dry ? '    (login not checked in a dry run)' : '    logged in');

  // 2. build check: nothing touches the database unless the Worker compiles and bundles.
  step(2, 'Build the Worker without uploading (wrangler deploy --dry-run)');
  const buildDir = dry ? join(tmpdir(), 'cm-rag-build-XXXXXX') : mkdtempSync(join(tmpdir(), 'cm-rag-build-'));
  try {
    const build = await wr(['deploy', '--dry-run', `--outdir=${buildDir}`]);
    if (build.code !== 0) abort('the Worker does not build (wrangler deploy --dry-run failed, see output above); nothing was changed.');
  } finally {
    if (!dry) rmSync(buildDir, { recursive: true, force: true });
  }
  log('    build ok');

  // 3. smoke "before"
  let before = null;
  if (smokeCfg) {
    step(3, 'Smoke test before deploy (/health, /search)');
    before = await takeSnapshot(smokeCfg);
    if (before.healthStatus !== 200) abort(`/health before deploy returned ${before.healthStatus || before.healthError}; fix access first.`);
    log(`    videoCount=${before.videoCount} chunkCount=${before.chunkCount} searchHits=${before.searchHits}`);
  }

  // 4. backup
  step(4, 'Back up the remote D1 database');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupTime = new Date(Date.now() - 1000).toISOString();
  const backupDir = deps.backupDir ?? join(RAG_DIR, 'backups');
  const base = join(backupDir, ts);
  const relBase = relative(cwd, base).replace(/\\/g, '/');
  mkdirSync(backupDir, { recursive: true });
  const gitIgnored = deps.gitIgnored ?? ((p) => spawnSync('git', ['check-ignore', '-q', p], { cwd: RAG_DIR }).status === 0);
  if (!gitIgnored(join(backupDir, 'x.sql'))) abort(`${backupDir} is not gitignored; refusing to write a database backup there.`);
  const schemaRes = await wr(['d1', 'execute', DB_NAME, '--remote', '--json', `--command=${SCHEMA_QUERY}`], { capture: true });
  if (schemaRes.code !== 0) abort(`reading the schema failed:\n${(schemaRes.stderr || schemaRes.stdout).slice(-800)}`);
  const schemaRows = dry ? [] : parseD1Json(schemaRes.stdout).at(-1)?.results ?? [];
  const tables = dry ? ['video_meta', 'chunks', 'kb_entries', 'kb_profile', 'd1_migrations'] : exportableTables(schemaRows);
  if (!dry) writeFileSync(`${base}.schema.json`, JSON.stringify(schemaRows, null, 2));
  const sqlFile = `${base}.sql`;
  const restoreFile = `${base}.restore.sql`;
  // restoreFile stays null until the restore script exists, so a failure never points at a missing file.
  restoreHint = { restoreFile: null, plannedRestoreFile: dry ? restoreFile : null, backupTime };
  if (tables.length === 0) {
    if (!opts.allowEmpty) {
      abort('the remote database has no tables, so there is nothing to back up and nothing to restore. If this really is a new, empty database, re-run with --allow-empty.');
    }
    log('    database is empty (no tables): nothing to back up (--allow-empty)');
  } else {
    // Row counts first, then the export; the two must agree before any migration runs.
    const countRes = await wr(['d1', 'execute', DB_NAME, '--remote', '--json', `--command=${rowCountQuery(tables)}`], { capture: true });
    if (countRes.code !== 0) abort(`counting rows failed:\n${(countRes.stderr || countRes.stdout).slice(-800)}`);
    const liveCounts = dry ? null : rowCountsFromResults(parseD1Json(countRes.stdout).at(-1)?.results);
    // A plain `d1 export` refuses databases with an FTS5 virtual table; export the real tables.
    const ex = await wr(['d1', 'export', DB_NAME, '--remote', '-y', `--output=${sqlFile}`, ...tables.flatMap((t) => ['--table', t])]);
    if (ex.code !== 0) abort('d1 export failed (see output above).');
    if (!dry) {
      let size = 0;
      try {
        size = statSync(sqlFile).size;
      } catch {}
      if (size === 0) abort(`backup file ${sqlFile} is missing or empty.`);
      const dump = readFileSync(sqlFile, 'utf8');
      const problems = verifyBackupCounts(tables, liveCounts, countInsertsPerTable(dump));
      if (problems.length) {
        abort(
          `backup verification failed (row count per table != INSERT statements in ${relBase}.sql):\n  - ${problems.join('\n  - ')}\n` +
            'Nothing was changed. Writes during the export cause this too: re-run the deploy.'
        );
      }
      writeFileSync(restoreFile, buildRestoreSql(schemaRows, dump));
      restoreHint.restoreFile = restoreFile;
      const total = [...liveCounts.values()].reduce((a, b) => a + b, 0);
      log(`    backup: ${relBase}.sql (${size} bytes, ${total} rows in ${tables.length} tables, verified), restore script: ${relBase}.restore.sql`);
    } else {
      log(`    would count rows per table, export, verify the counts, and write ${relBase}.sql, ${relBase}.schema.json, ${relBase}.restore.sql`);
    }
  }

  // 5. pending migrations
  step(5, 'Pending migrations');
  const list = await wr(['d1', 'migrations', 'list', DB_NAME, '--remote']);
  if (list.code !== 0) abort('migrations list failed.');

  // 6. confirm
  if (!opts.yes && !dry) {
    step(6, 'Confirm');
    const isTTY = deps.isTTY ?? process.stdin.isTTY;
    if (!isTTY) abort('stdin is not a terminal; pass --yes to proceed without a prompt.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('    Apply the migrations above and deploy the Worker? [y/N] ')).trim().toLowerCase();
    rl.close();
    if (answer !== 'y' && answer !== 'yes') abort('cancelled by user (nothing was changed).');
  }

  // 7. migrations
  step(7, 'Apply migrations');
  const hasTable = (n) => schemaRows.some((r) => r.type === 'table' && r.name === n);
  if (dry) {
    log('    (if d1_migrations is missing and chunks exists, 0001_init.sql is recorded as applied first:)');
    log(`    $ ${fmt(['d1', 'execute', DB_NAME, '--remote', `--command=${MARK_0001_SQL}`])}`);
  } else if (!hasTable('d1_migrations') && hasTable('chunks')) {
    log('    database was created from the old schema.sql: recording 0001_init.sql as applied');
    dbChanged = true;
    const mark = await wr(['d1', 'execute', DB_NAME, '--remote', '-y', `--command=${MARK_0001_SQL}`]);
    if (mark.code !== 0) abort('recording 0001 failed.');
  }
  dbChanged = true;
  const apply = await wr(['d1', 'migrations', 'apply', DB_NAME, '--remote']);
  if (apply.code !== 0) abort('migrations apply failed (D1 rolls a failed migration file back; check the output above).');

  // 8. deploy
  step(8, 'Deploy the Worker');
  const dep = await wr(['deploy']);
  if (dep.code !== 0) abort('wrangler deploy failed.');

  // 9. smoke "after"
  if (smokeCfg) {
    step(9, 'Smoke test after deploy');
    const after = await takeSnapshot(smokeCfg);
    const wrong = await smokeFetch(smokeCfg, '/health', { key: `wrong-${Date.now()}` });
    const result = compareSmoke(before, after, wrong.status);
    log(`    videoCount=${after.videoCount} chunkCount=${after.chunkCount} expectedDims=${after.expectedDims} searchHits=${after.searchHits} wrongKey=${wrong.status}`);
    if (!result.pass) {
      error(`\nSMOKE TEST: FAIL\n${result.failures.map((f) => `  - ${f}`).join('\n')}`);
      printRestore(restoreHint);
      exit(1);
      throw new DeployExit(1);
    }
    log('\nSMOKE TEST: PASS');
  } else {
    log('\nDeployed. (No --smoke-config given: smoke test skipped.)');
  }
  if (dry) {
    log('\n(dry run) On a failure after step 7 this would print:');
    printRestore(restoreHint);
  }
}

/** Restore instructions; the from-file command only when that file exists (or, in a dry run, would). */
export function restoreText({ restoreFile, plannedRestoreFile, backupTime }, cwd = process.cwd()) {
  const lines = [
    '',
    'To restore the database to the state before this deploy, run from cloudflare-rag/:',
    `  npx wrangler d1 time-travel restore ${DB_NAME} --timestamp=${backupTime}`,
  ];
  const file = restoreFile && existsSync(restoreFile) ? restoreFile : plannedRestoreFile;
  if (file) {
    lines.push(
      'OR, from the backup file taken in step 4:',
      `  npx wrangler d1 execute ${DB_NAME} --remote --file=${relative(RAG_DIR, resolve(cwd, file)).replace(/\\/g, '/')}`
    );
  } else {
    lines.push('(no backup file was written in step 4, so time travel is the only restore path)');
  }
  lines.push('and put the previous Worker version back with:', '  npx wrangler rollback');
  return lines.join('\n');
}

const norm = (p) => resolve(p).toLowerCase();
if (process.argv[1] && norm(fileURLToPath(import.meta.url)) === norm(process.argv[1])) {
  runDeploy(process.argv.slice(2)).catch((err) => {
    console.error(`ABORTED: ${err?.message || err}`);
    process.exit(1);
  });
}
