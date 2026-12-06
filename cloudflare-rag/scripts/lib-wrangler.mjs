// Shared helpers for the cloudflare-rag scripts: locate wrangler and run it without a shell.
//
// Resolution order: cloudflare-rag/node_modules/wrangler (after `npm install`), then a wrangler@4
// already in the npx cache, then `npx --yes wrangler@4` itself (which fills the cache) followed by a
// second lookup. Running `node <wrangler.js> ...args` (no shell) means arguments are never re-parsed
// by cmd.exe / sh, so SQL in --command and file paths need no quoting, and the PID we get is the
// real wrangler process (killable with its children on Windows via taskkill /T).

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RAG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DB_NAME = 'chaptermind-rag-db';

function wranglerFromPackageDir(dir) {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (!String(pkg.version || '').startsWith('4.')) return null;
    const bin = join(dir, 'bin', 'wrangler.js');
    return existsSync(bin) ? { bin, version: pkg.version } : null;
  } catch {
    return null;
  }
}

function npmCacheDir() {
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['config', 'get', 'cache'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  return (r.stdout || '').trim();
}

function findInNpxCache() {
  const cache = npmCacheDir();
  if (!cache) return null;
  const npxDir = join(cache, '_npx');
  if (!existsSync(npxDir)) return null;
  let best = null;
  for (const entry of readdirSync(npxDir)) {
    const hit = wranglerFromPackageDir(join(npxDir, entry, 'node_modules', 'wrangler'));
    if (hit && (!best || hit.version.localeCompare(best.version, undefined, { numeric: true }) > 0)) best = hit;
  }
  return best;
}

let cached = null;
/** Returns { bin, version } for a wrangler 4.x CLI script. */
export function resolveWrangler() {
  if (cached) return cached;
  // Test hook: test-local/deploy-dry-run.mjs points this at a stub script (run with node) so the
  // scripts' real code paths can be exercised without Cloudflare.
  const stub = process.env.CHAPTERMIND_WRANGLER_BIN;
  if (stub) {
    if (!existsSync(stub)) throw new Error(`CHAPTERMIND_WRANGLER_BIN does not exist: ${stub}`);
    cached = { bin: resolve(stub), version: 'stub' };
    return cached;
  }
  cached = wranglerFromPackageDir(join(RAG_DIR, 'node_modules', 'wrangler')) || findInNpxCache();
  if (!cached) {
    // Populate the npx cache once (read-only command), then look again.
    spawnSync('npx --yes wrangler@4 --version', { stdio: 'ignore', shell: true, cwd: RAG_DIR });
    cached = findInNpxCache();
  }
  if (!cached) throw new Error('wrangler 4.x not found; run `npx wrangler@4 --version` in cloudflare-rag/ once.');
  return cached;
}

export function wranglerEnv(extra = {}) {
  return {
    ...process.env,
    WRANGLER_SEND_METRICS: 'false',
    CI: process.env.CI || '1', // non-interactive: no prompts, no browser
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...extra,
  };
}

/**
 * Run wrangler to completion. Returns { code, stdout, stderr }.
 * opts.input: string written to stdin (then closed). opts.inherit: stream output to the console.
 */
export function runWrangler(args, opts = {}) {
  const { bin } = resolveWrangler();
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: opts.cwd || RAG_DIR,
      env: wranglerEnv(opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (opts.inherit) process.stdout.write(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (opts.inherit) process.stderr.write(d);
    });
    child.on('error', (err) => resolvePromise({ code: -1, stdout, stderr: stderr + String(err) }));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** Start a long-running wrangler process (wrangler dev). Caller must stop it with killTree(child.pid). */
export function spawnWrangler(args, opts = {}) {
  const { bin } = resolveWrangler();
  return spawn(process.execPath, [bin, ...args], {
    cwd: opts.cwd || RAG_DIR,
    env: wranglerEnv(opts.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** Kill a process and all of its children (wrangler dev spawns workerd). */
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}

/** Parse the JSON printed by `wrangler d1 execute --json` into the first statement's rows. */
export function parseD1Json(stdout) {
  const start = stdout.indexOf('[');
  if (start < 0) throw new Error(`no JSON in wrangler output: ${stdout.slice(0, 300)}`);
  const parsed = JSON.parse(stdout.slice(start));
  return parsed;
}
