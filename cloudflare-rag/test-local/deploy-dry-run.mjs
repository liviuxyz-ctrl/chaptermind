#!/usr/bin/env node
// Tests for scripts/deploy.mjs and scripts/rotate-rag-key.mjs without a Cloudflare login:
// argument parsing, compareSmoke(), the backup verification helpers, full --dry-run runs against a
// local HTTP stub, the real (non-dry) deploy flow against an in-process stub wrangler, and the real
// rotate flow against a stub wrangler script (CHAPTERMIND_WRANGLER_BIN).
//
//   node cloudflare-rag/test-local/deploy-dry-run.mjs
//
// Uses throwaway keys and temp files under cloudflare-rag/.wrangler-verify (gitignored), plus two
// short-lived gitignored files (<repo>/.local-rotate-test*.json, cloudflare-rag/rotate-test.sqlite)
// that are removed again.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { RAG_DIR } from '../scripts/lib-wrangler.mjs';
import { parseArgs, compareSmoke, UsageError, runDeploy, DeployExit } from '../scripts/deploy.mjs';
import { SCHEMA_QUERY, countInsertsPerTable, verifyBackupCounts, rowCountQuery, rowCountsFromResults } from '../scripts/lib-backup.mjs';

const REPO_DIR = resolve(RAG_DIR, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  (${detail})` : ''}`);
};

// --- parseArgs
const p1 = parseArgs(['--yes', '--smoke-config', 'a.json', '--dry-run']);
check('parseArgs: --yes --smoke-config <f> --dry-run', p1.yes && p1.dryRun && p1.smokeConfig === 'a.json' && !p1.allowEmpty);
check('parseArgs: --smoke-config=<f>', parseArgs(['--smoke-config=b.json']).smokeConfig === 'b.json');
check('parseArgs: --allow-empty', parseArgs(['--allow-empty']).allowEmpty === true);
const throws = (argv) => {
  try {
    parseArgs(argv);
    return false;
  } catch (e) {
    return e instanceof UsageError;
  }
};
check('parseArgs: unknown flag rejected', throws(['--remote']));
check('parseArgs: --smoke-config without value rejected', throws(['--smoke-config']) && throws(['--smoke-config', '--yes']));

// --- compareSmoke
const good = { healthStatus: 200, videoCount: 5, chunkCount: 50, expectedDims: 768, searchStatus: 200, searchHits: 3 };
check('compareSmoke: identical counts + hits + 401 -> pass', compareSmoke(good, good, 401).pass);
check('compareSmoke: chunkCount changed -> fail', !compareSmoke(good, { ...good, chunkCount: 49 }, 401).pass);
check('compareSmoke: missing expectedDims -> fail', !compareSmoke(good, { ...good, expectedDims: undefined }, 401).pass);
check('compareSmoke: no hits -> fail', !compareSmoke(good, { ...good, searchHits: 0 }, 401).pass);
check('compareSmoke: wrong key accepted -> fail', !compareSmoke(good, good, 200).pass);
check('compareSmoke: health 500 -> fail', !compareSmoke(good, { ...good, healthStatus: 500 }, 401).pass);

// --- backup verification helpers (pure)
const trickyDump = [
  'PRAGMA defer_foreign_keys=TRUE;',
  'CREATE TABLE chunks (id TEXT PRIMARY KEY, text TEXT);',
  `INSERT INTO "chunks" ("id","text") VALUES('a:0','semi; colon and a fake\nINSERT INTO "chunks" VALUES(''x'');');`,
  `INSERT INTO "chunks" ("id","text") VALUES('a:1','it''s fine');`,
  '-- a comment; with INSERT INTO "chunks" in it',
  'CREATE TABLE "odd ""name""" (x);',
  `INSERT INTO "odd ""name""" VALUES(1);`,
  'INSERT INTO kb_profile VALUES(1,\'{}\',1)',
].join('\n');
const dc = countInsertsPerTable(trickyDump);
check('countInsertsPerTable: counts real statements only (quotes, escaped quotes, comments, quoted names)',
  dc.get('chunks') === 2 && dc.get('odd "name"') === 1 && dc.get('kb_profile') === 1 && dc.size === 3, JSON.stringify([...dc]));
check('verifyBackupCounts: equal counts -> no problems',
  verifyBackupCounts(['chunks', 'kb_profile'], new Map([['chunks', 2], ['kb_profile', 1]]), dc).length === 0);
check('verifyBackupCounts: zero INSERTs for a non-empty table -> problem',
  verifyBackupCounts(['chunks'], new Map([['chunks', 2]]), new Map())[0] === 'chunks: 2 rows in the database, 0 in the backup');
check('verifyBackupCounts: an empty table with no INSERTs is fine', verifyBackupCounts(['chunks'], new Map([['chunks', 0]]), new Map()).length === 0);
check('rowCountQuery / rowCountsFromResults',
  rowCountQuery(['chunks', `we'ird"t`]) === `SELECT column1 AS t, column2 AS n FROM (VALUES ('chunks', (SELECT count(*) FROM "chunks")), ('we''ird"t', (SELECT count(*) FROM "we'ird""t")))` &&
    rowCountsFromResults([{ t: 'chunks', n: 3 }]).get('chunks') === 3);

// --- stub Worker
const KEY = randomBytes(16).toString('base64url');
const ACCESS_ID = 'stub-access-id.access';
const ACCESS_SECRET = randomBytes(16).toString('hex');
let mode = 'ok';
let healthCalls = 0;
const server = createServer((req, res) => {
  const authed = req.headers.authorization === `Bearer ${KEY}`;
  const accessOk = req.headers['cf-access-client-id'] === ACCESS_ID && req.headers['cf-access-client-secret'] === ACCESS_SECRET;
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (!accessOk) return send(403, { error: 'access' });
  if (!authed && mode !== 'acceptsAnyKey') return send(401, { ok: false });
  if (req.url === '/health') {
    healthCalls += 1;
    const after = healthCalls > 1;
    return send(200, {
      ok: true,
      videoCount: 4,
      chunkCount: after && mode === 'lostRows' ? 39 : 40,
      expectedDims: after && mode === 'oldWorker' ? undefined : 768,
    });
  }
  if (req.url === '/search') return send(200, { ok: true, hits: [{ score: 1 }] });
  send(404, {});
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;

const tmpDir = join(RAG_DIR, '.wrangler-verify', 'deploy-test');
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });
const cfgFile = join(tmpDir, 'smoke.json');
const cfg = { ragEndpointUrl: url, ragApiKey: KEY, ragCfAccessClientId: ACCESS_ID, ragCfAccessClientSecret: ACCESS_SECRET, other: 'keep' };
writeFileSync(cfgFile, JSON.stringify(cfg));

function run(script, args, env = {}) {
  return new Promise((resolvePromise) => {
    const c = spawn(process.execPath, [join(RAG_DIR, 'scripts', script), ...args], { cwd: RAG_DIR, env: { ...process.env, ...env } });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => resolvePromise({ code, out }));
  });
}
const leaks = (out) => [KEY, ACCESS_SECRET, ACCESS_ID, url].filter((s) => out.includes(s));

for (const [m, expectCode, expectText] of [
  ['ok', 0, 'SMOKE TEST: PASS'],
  ['lostRows', 1, 'chunkCount changed: 40 -> 39'],
  ['oldWorker', 1, 'no expectedDims'],
  ['acceptsAnyKey', 1, 'expected 401'],
]) {
  mode = m;
  healthCalls = 0;
  const r = await run('deploy.mjs', ['--dry-run', '--smoke-config', cfgFile]);
  const cmds = ['npx wrangler whoami', 'npx wrangler deploy --dry-run --outdir=', 'd1 export chaptermind-rag-db --remote', 'd1 migrations list chaptermind-rag-db --remote', 'd1 migrations apply chaptermind-rag-db --remote', 'npx wrangler deploy\n'];
  const missing = cmds.filter((c) => !r.out.includes(c));
  const buildFirst = r.out.indexOf('deploy --dry-run --outdir=') < r.out.indexOf('d1 migrations apply');
  const restore = r.out.includes('d1 time-travel restore chaptermind-rag-db --timestamp=') && /d1 execute chaptermind-rag-db --remote --file=backups\/.*\.restore\.sql/.test(r.out);
  check(`deploy --dry-run [${m}] exit ${expectCode}, "${expectText}", all commands printed (build before migrations), restore commands printed, nothing secret printed`,
    r.code === expectCode && r.out.includes(expectText) && missing.length === 0 && buildFirst && restore && leaks(r.out).length === 0,
    `code=${r.code} missing=${missing.join('|')} buildFirst=${buildFirst} restore=${restore} leaks=${leaks(r.out).length}\n${r.out.slice(-1500)}`);
}
const bad = await run('deploy.mjs', ['--dry-run', '--bogus']);
check('deploy: unknown argument -> exit 2', bad.code === 2);
const noFile = await run('deploy.mjs', ['--dry-run', '--smoke-config', join(tmpDir, 'missing.json')]);
check('deploy: unreadable smoke config -> exit 2', noFile.code === 2);
mode = 'ok';
healthCalls = 0;
const noSmoke = await run('deploy.mjs', ['--dry-run']);
check('deploy --dry-run without smoke config -> exit 0', noSmoke.code === 0 && noSmoke.out.includes('smoke test skipped'), noSmoke.out.slice(-500));

// --- real (non-dry) deploy flow against an in-process stub wrangler
const SCHEMA_ROWS = [
  { type: 'table', name: 'chunks', tbl_name: 'chunks', sql: 'CREATE TABLE chunks (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT)' },
  { type: 'table', name: 'kb_entries', tbl_name: 'kb_entries', sql: 'CREATE TABLE kb_entries (video_id TEXT PRIMARY KEY)' },
  { type: 'table', name: 'd1_migrations', tbl_name: 'd1_migrations', sql: 'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)' },
];
const FULL_DUMP = [
  'PRAGMA defer_foreign_keys=TRUE;',
  'CREATE TABLE chunks (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT);',
  `INSERT INTO "chunks" ("seq","id","text") VALUES(1,'abcd:0','one; two');`,
  `INSERT INTO "chunks" ("seq","id","text") VALUES(2,'abcd:1','three');`,
  'CREATE TABLE kb_entries (video_id TEXT PRIMARY KEY);',
  `INSERT INTO "kb_entries" ("video_id") VALUES('abcd');`,
  'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);',
  `INSERT INTO "d1_migrations" ("id","name") VALUES(1,'0001_init.sql');`,
].join('\n');
const LIVE_COUNTS = [{ t: 'chunks', n: 2 }, { t: 'kb_entries', n: 1 }, { t: 'd1_migrations', n: 1 }];

async function stubDeploy(argv, scenario) {
  const calls = [];
  const out = [];
  const backupDir = join(tmpDir, `backups-${scenario.name}`);
  const json = (results) => ({ code: 0, stdout: JSON.stringify([{ results, success: true }]), stderr: '' });
  const runner = async (args) => {
    const line = args.join(' ');
    calls.push(line);
    if (args[0] === 'whoami') return { code: 0, stdout: 'You are logged in with an API Token. Account ID: x', stderr: '' };
    if (args[0] === 'deploy' && args.includes('--dry-run')) return { code: scenario.buildFails ? 1 : 0, stdout: '', stderr: scenario.buildFails ? 'Build failed: TS error' : '' };
    if (args[0] === 'deploy') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'd1' && args[1] === 'execute' && line.includes(SCHEMA_QUERY)) return json(scenario.schema ?? SCHEMA_ROWS);
    if (args[0] === 'd1' && args[1] === 'execute' && line.includes('count(*)')) return json(scenario.counts ?? LIVE_COUNTS);
    if (args[0] === 'd1' && args[1] === 'export') {
      writeFileSync(args.find((a) => a.startsWith('--output=')).slice('--output='.length), scenario.dump ?? FULL_DUMP);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'd1' && args[1] === 'migrations' && args[2] === 'apply') return { code: scenario.applyFails ? 1 : 0, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  let exitCode = 0;
  try {
    await runDeploy(argv, {
      runWrangler: runner,
      log: (m) => out.push(m),
      error: (m) => out.push(m),
      exit: (code) => {
        throw new DeployExit(code);
      },
      wranglerConfigText: '{ "d1_databases": [{ "database_id": "00000000-0000-4000-8000-000000000000" }] }',
      backupDir,
      cwd: RAG_DIR,
    });
  } catch (err) {
    if (!(err instanceof DeployExit)) throw err;
    exitCode = err.code;
  }
  const files = existsSync(backupDir) ? readdirSync(backupDir) : [];
  return { calls, out: out.join('\n'), exitCode, files, backupDir };
}
const idx = (calls, prefix) => calls.findIndex((c) => c.startsWith(prefix));

{
  const r = await stubDeploy(['--yes'], { name: 'ok' });
  const order = ['whoami', 'deploy --dry-run', 'd1 execute', 'd1 export', 'd1 migrations list', 'd1 migrations apply'].map((p) => idx(r.calls, p));
  const restoreSql = r.files.find((f) => f.endsWith('.restore.sql'));
  check('stub deploy [ok]: build check runs before the backup and the migrations; backup verified; deploy runs',
    r.exitCode === 0 && order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])) && r.calls.at(-1) === 'deploy' && restoreSql && r.out.includes('4 rows in 3 tables, verified'),
    `exit=${r.exitCode} order=${order} files=${r.files}\n${r.out.slice(-800)}`);
  check('stub deploy [ok]: the build check writes to a temp --outdir that is removed afterwards',
    (() => {
      const dir = r.calls.find((c) => c.startsWith('deploy --dry-run'))?.split('--outdir=')[1];
      return Boolean(dir) && !existsSync(dir);
    })(), r.calls.join(' | '));
}
{
  const r = await stubDeploy(['--yes'], { name: 'buildFails', buildFails: true });
  check('stub deploy [build fails]: abort before any d1 command (no backup, no migration, no deploy), no restore hint',
    r.exitCode === 1 && r.out.includes('does not build') && !r.calls.some((c) => c.startsWith('d1 ')) && r.calls.filter((c) => c === 'deploy').length === 0 && !r.out.includes('time-travel'),
    `exit=${r.exitCode} calls=${r.calls.join(' | ')}`);
}
{
  const dumpNoRows = FULL_DUMP.split('\n').filter((l) => !l.startsWith('INSERT')).join('\n');
  const r = await stubDeploy(['--yes'], { name: 'zeroRows', dump: dumpNoRows });
  check('stub deploy [export has zero rows but the DB has rows]: abort before migrations',
    r.exitCode === 1 && r.out.includes('backup verification failed') && r.out.includes('chunks: 2 rows in the database, 0 in the backup') && idx(r.calls, 'd1 migrations apply') < 0 && !r.files.some((f) => f.endsWith('.restore.sql')),
    `exit=${r.exitCode}\n${r.out.slice(-600)}`);
}
{
  const dumpMissingOne = FULL_DUMP.replace(`INSERT INTO "chunks" ("seq","id","text") VALUES(2,'abcd:1','three');\n`, '');
  const r = await stubDeploy(['--yes'], { name: 'mismatch', dump: dumpMissingOne });
  check('stub deploy [one row missing from the export]: abort naming the table',
    r.exitCode === 1 && r.out.includes('chunks: 2 rows in the database, 1 in the backup') && !r.out.includes('kb_entries:') && idx(r.calls, 'd1 migrations apply') < 0,
    `exit=${r.exitCode}\n${r.out.slice(-600)}`);
}
{
  const r = await stubDeploy(['--yes'], { name: 'noTables', schema: [] });
  check('stub deploy [zero tables, no --allow-empty]: abort, nothing applied',
    r.exitCode === 1 && r.out.includes('--allow-empty') && idx(r.calls, 'd1 migrations apply') < 0 && idx(r.calls, 'd1 export') < 0,
    `exit=${r.exitCode}\n${r.out.slice(-600)}`);
  const r2 = await stubDeploy(['--yes', '--allow-empty'], { name: 'noTablesAllowed', schema: [], applyFails: true });
  check('stub deploy [zero tables, --allow-empty, migration fails]: continues past the backup; restore hint has NO restore-from-file command',
    r2.exitCode === 1 && idx(r2.calls, 'd1 migrations apply') >= 0 && r2.out.includes('time-travel restore') && !r2.out.includes('--file=') && r2.out.includes('no backup file was written'),
    `exit=${r2.exitCode}\n${r2.out.slice(-800)}`);
}
{
  const r = await stubDeploy(['--yes'], { name: 'applyFails', applyFails: true });
  const m = /--file=(\S+\.restore\.sql)/.exec(r.out);
  check('stub deploy [migration fails after a verified backup]: restore-from-file command names an existing file',
    r.exitCode === 1 && Boolean(m) && existsSync(join(RAG_DIR, m[1])), `exit=${r.exitCode} file=${m?.[1]}\n${r.out.slice(-800)}`);
}

// --- rotate-rag-key --dry-run
const beforeRot = readFileSync(cfgFile, 'utf8');
const rot = await run('rotate-rag-key.mjs', [cfgFile, '--dry-run']);
check('rotate --dry-run: exit 0, prints the rotated message, file unchanged, no key printed',
  rot.code === 0 && rot.out.includes(`rotated; paste the new key from ${cfgFile}`) && readFileSync(cfgFile, 'utf8') === beforeRot && !rot.out.includes(KEY) && rot.out.includes('ragEndpointUrl, ragCfAccessClientId, ragCfAccessClientSecret, other'),
  rot.out);
const rotBad = await run('rotate-rag-key.mjs', ['--dry-run']);
check('rotate: missing file argument -> exit 2', rotBad.code === 2);
const notIgnored = join(RAG_DIR, 'test-local', 'fixtures', 'schema-v0-98a418e.sql');
const rotTracked = await run('rotate-rag-key.mjs', [notIgnored, '--dry-run']);
check('rotate: refuses a file that is not gitignored / not JSON', rotTracked.code !== 0);

// --- rotate-rag-key, real flow against a stub wrangler script
const stubBin = join(tmpDir, 'stub-wrangler.mjs');
writeFileSync(
  stubBin,
  `import { readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
let input = '';
for await (const c of process.stdin) input += c;
const settings = process.env.STUB_SETTINGS;
const dir = dirname(settings);
const stem = basename(settings).replace(/\\.json$/, '');
// every file next to the settings file that holds the new key right now = the temp file(s)
const tmpFiles = readdirSync(dir).filter((f) => f !== basename(settings) && f.startsWith(stem) && readFileSync(join(dir, f), 'utf8').includes(input));
const ignored = tmpFiles.map((f) => spawnSync('git', ['check-ignore', '-q', join(dir, f)], { cwd: dir }).status === 0);
writeFileSync(process.env.STUB_REPORT, JSON.stringify({ args: process.argv.slice(2), keyLength: input.length, tmpFiles, ignored }));
if (process.env.STUB_MODE === 'fail') { console.error('Authentication error [code: 10000]'); process.exit(1); }
if (process.env.STUB_MODE === 'breakRename') { rmSync(settings, { force: true }); mkdirSync(settings); mkdirSync(join(settings, 'blocker')); }
console.log('Success! Uploaded secret RAG_API_KEY');
`
);
const report = join(tmpDir, 'stub-report.json');
const rotSettings = join(REPO_DIR, `.local-rotate-test-${process.pid}.json`);
const tmpOf = (f) => f.replace(/\.json$/, '.tmp.json');
const original = { ragEndpointUrl: 'http://127.0.0.1:1', ragApiKey: 'old-key-value', other: 'keep' };
const rotEnv = (stubMode, settings = rotSettings) => ({ CHAPTERMIND_WRANGLER_BIN: stubBin, STUB_MODE: stubMode, STUB_SETTINGS: settings, STUB_REPORT: report });
try {
  writeFileSync(rotSettings, JSON.stringify(original));
  rmSync(report, { force: true });
  const ok = await run('rotate-rag-key.mjs', [rotSettings], rotEnv('ok'));
  const rep = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : {};
  const after = JSON.parse(readFileSync(rotSettings, 'utf8'));
  check('rotate (stub wrangler, ok): key piped on stdin, file updated with other fields kept, temp file gone, key never printed',
    ok.code === 0 && rep.args?.join(' ') === 'secret put RAG_API_KEY' && rep.keyLength === 43 && after.ragApiKey !== original.ragApiKey && after.ragApiKey.length === 43 && after.other === 'keep' &&
      !existsSync(tmpOf(rotSettings)) && !ok.out.includes(after.ragApiKey),
    `code=${ok.code} rep=${JSON.stringify(rep)}\n${ok.out}`);
  check('rotate: the temp file holding the new key (while wrangler runs) is gitignored, named <name>.tmp.json',
    rep.tmpFiles?.length === 1 && rep.tmpFiles[0] === tmpOf(rotSettings).split(/[\\/]/).pop() && rep.ignored?.[0] === true, JSON.stringify(rep));

  writeFileSync(rotSettings, JSON.stringify(original));
  const failed = await run('rotate-rag-key.mjs', [rotSettings], rotEnv('fail'));
  check('rotate (stub wrangler fails): exit 1, file unchanged, temp file removed',
    failed.code === 1 && failed.out.includes('old key is still active') && JSON.parse(readFileSync(rotSettings, 'utf8')).ragApiKey === original.ragApiKey && !existsSync(tmpOf(rotSettings)),
    failed.out);

  writeFileSync(rotSettings, JSON.stringify(original));
  const broken = await run('rotate-rag-key.mjs', [rotSettings], rotEnv('breakRename'));
  const kept = existsSync(tmpOf(rotSettings)) ? JSON.parse(readFileSync(tmpOf(rotSettings), 'utf8')).ragApiKey : null;
  check('rotate (secret set, final rename fails): exit 1, says the key is ACTIVE and names the temp file that holds it, temp file kept, key never printed',
    broken.code === 1 && broken.out.includes('ACTIVE') && broken.out.includes(tmpOf(rotSettings)) && typeof kept === 'string' && kept.length === 43 && !broken.out.includes(kept),
    broken.out);
} finally {
  rmSync(rotSettings, { recursive: true, force: true });
  rmSync(tmpOf(rotSettings), { force: true });
}

// A file whose own name is gitignored but whose temp name would not be: refuse before writing.
const sqliteNamed = join(RAG_DIR, `rotate-test-${process.pid}.sqlite`); // ignored by *.sqlite; "<name>.sqlite.tmp" is not
try {
  writeFileSync(sqliteNamed, JSON.stringify(original));
  rmSync(report, { force: true });
  const refused = await run('rotate-rag-key.mjs', [sqliteNamed], rotEnv('ok', sqliteNamed));
  check('rotate: refuses when the temp file would not be gitignored (nothing written, wrangler not called)',
    refused.code === 1 && refused.out.includes(`${sqliteNamed}.tmp is inside a git repository but not gitignored`) && !existsSync(`${sqliteNamed}.tmp`) && !existsSync(report) &&
      JSON.parse(readFileSync(sqliteNamed, 'utf8')).ragApiKey === original.ragApiKey,
    refused.out);
} finally {
  rmSync(sqliteNamed, { force: true });
  rmSync(`${sqliteNamed}.tmp`, { force: true });
}

server.close();
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
