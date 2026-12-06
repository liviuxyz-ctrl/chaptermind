#!/usr/bin/env node
// Tests for scripts/deploy.mjs and scripts/rotate-rag-key.mjs without a Cloudflare login:
// argument parsing, compareSmoke(), and full --dry-run runs against a local HTTP stub.
//
//   node cloudflare-rag/test-local/deploy-dry-run.mjs
//
// Uses a throwaway key and a temp JSON under cloudflare-rag/.wrangler-verify (gitignored).

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RAG_DIR } from '../scripts/lib-wrangler.mjs';
import { parseArgs, compareSmoke, UsageError } from '../scripts/deploy.mjs';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  (${detail})` : ''}`);
};

// --- parseArgs
const p1 = parseArgs(['--yes', '--smoke-config', 'a.json', '--dry-run']);
check('parseArgs: --yes --smoke-config <f> --dry-run', p1.yes && p1.dryRun && p1.smokeConfig === 'a.json');
check('parseArgs: --smoke-config=<f>', parseArgs(['--smoke-config=b.json']).smokeConfig === 'b.json');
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
mkdirSync(tmpDir, { recursive: true });
const cfgFile = join(tmpDir, 'smoke.json');
const cfg = { ragEndpointUrl: url, ragApiKey: KEY, ragCfAccessClientId: ACCESS_ID, ragCfAccessClientSecret: ACCESS_SECRET, other: 'keep' };
writeFileSync(cfgFile, JSON.stringify(cfg));

function run(script, args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [join(RAG_DIR, 'scripts', script), ...args], { cwd: RAG_DIR });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => resolve({ code, out }));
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
  const cmds = ['npx wrangler whoami', 'd1 export chaptermind-rag-db --remote', 'd1 migrations list chaptermind-rag-db --remote', 'd1 migrations apply chaptermind-rag-db --remote', 'npx wrangler deploy'];
  const missing = cmds.filter((c) => !r.out.includes(c));
  const restore = r.out.includes('d1 time-travel restore chaptermind-rag-db --timestamp=') && /d1 execute chaptermind-rag-db --remote --file=backups\/.*\.restore\.sql/.test(r.out);
  check(`deploy --dry-run [${m}] exit ${expectCode}, "${expectText}", all commands printed, restore commands printed, nothing secret printed`,
    r.code === expectCode && r.out.includes(expectText) && missing.length === 0 && restore && leaks(r.out).length === 0,
    `code=${r.code} missing=${missing.join('|')} restore=${restore} leaks=${leaks(r.out).length}\n${r.out.slice(-1500)}`);
}
const bad = await run('deploy.mjs', ['--dry-run', '--bogus']);
check('deploy: unknown argument -> exit 2', bad.code === 2);
const noFile = await run('deploy.mjs', ['--dry-run', '--smoke-config', join(tmpDir, 'missing.json')]);
check('deploy: unreadable smoke config -> exit 2', noFile.code === 2);
mode = 'ok';
healthCalls = 0;
const noSmoke = await run('deploy.mjs', ['--dry-run']);
check('deploy --dry-run without smoke config -> exit 0', noSmoke.code === 0 && noSmoke.out.includes('smoke test skipped'), noSmoke.out.slice(-500));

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

server.close();
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
