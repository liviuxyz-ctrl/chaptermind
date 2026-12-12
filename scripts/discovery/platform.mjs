/** Manually started local exercise. No arbitrary feed URLs, input files or administrative HTTP routes. */
import { lstatSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCollector } from './collector.mjs';
import { fixturePolls } from './fixture.mjs';
import { preview } from './preview.mjs';

const prefix = join(tmpdir(), 'cm119-');
const start = Date.parse('2026-12-11T06:00:00Z');
const session = { installationId: 'local-studio', grantId: 'lab-read' };

function workspace(resume) {
  if (typeof process.getuid !== 'function') throw new Error('Use Linux or WSL for the local exercise');
  if (resume !== undefined && !/^[a-zA-Z0-9]{6}$/.test(resume)) throw new Error('Expected the printed run ID');
  const root = resume ? prefix + resume : mkdtempSync(prefix);
  const dir = lstatSync(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw new Error('Unsafe run directory');
  const path = join(root, 'lab.sqlite');
  if (resume) {
    const db = lstatSync(path);
    if (!db.isFile() || db.uid !== dir.uid || db.nlink !== 1) throw new Error('Unsafe collector store');
  }
  return { path, root, id: root.slice(prefix.length) };
}

function requestFor(url) {
  const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
  const request = { feedId: 'lab' };
  for (const [key, value] of params) {
    if (Object.hasOwn(request, key)) throw new Error('Duplicate field');
    if (key === 'bootstrap' && value === 'true') request.bootstrap = true;
    else if (['generation', 'after', 'through', 'limit'].includes(key) && /^(0|[1-9]\d{0,15})$/.test(value)) {
      request[key] = Number(value);
    } else throw new Error('Invalid request');
  }
  if (!request.limit || request.limit > 50) throw new Error('Missing limit');
  return request;
}

export async function platform({ port = 0, resume, intervalMs = 60_000 } = {}) {
  const { root, id, path } = workspace(resume);
  let clock = start;
  const collector = openCollector(path, { now: () => clock, maxEvents: 4 });
  const polls = fixturePolls();
  let failed = false;
  function collectThrough(count) {
    for (let index = collector.state().checkpointVersion; index < count; index++) {
      clock = start + index * 6 * 3600000;
      collector.poll({ status: 200, body: polls[index] });
    }
    clock = start + (count - 1) * 6 * 3600000 + 75 * 60000;
  }
  function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers['sec-fetch-site'] !== 'same-origin' || req.headers['x-cm-run'] !== id ||
        req.headers['content-length'] || req.headers['transfer-encoding']) {
      return res.writeHead(403).end();
    }
    if (failed) return res.writeHead(503).end();
    let request;
    try { request = requestFor(req.url); } catch { return res.writeHead(400).end(); }
    try {
      const body = JSON.stringify(collector.page(session, { ...request, limit: Math.min(request.limit, 2) }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }).end(body);
    } catch (error) {
      res.writeHead(error.status ?? 503).end();
    }
  }

  try {
    if (!resume) collector.grant(session, start + 7 * 86400000);
    const { checkpointVersion, generation } = collector.state();
    if (generation !== 7 || checkpointVersion > polls.length) throw new Error('Unexpected collector checkpoint');
    // Only expose complete mornings. Resume an interrupted second morning from the committed poll.
    collectThrough(checkpointVersion > 1 ? polls.length : 1);
    const app = await preview(port, { id, serve });
    const timer = collector.state().checkpointVersion === 1 ? setTimeout(() => {
      try {
        collectThrough(polls.length);
        console.log('Morning 2 collected. Open Studio or choose Check for updates.');
      } catch {
        failed = true;
        console.error('Collection paused. Restart this run to resume from SQLite.');
      }
    }, intervalMs) : undefined;
    return {
      root, id, url: app.url, state: collector.state,
      async close() {
        clearTimeout(timer);
        await app.close();
        collector.close();
      },
    };
  } catch (error) { collector.close(); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--resume')) {
    throw new Error('Usage: npm run preview:local -- [--resume RUN_ID]');
  }
  const app = await platform({ port: 8779, resume: args[1] });
  console.log('Local synthetic Studio at', app.url);
  console.log(app.state().lastSeq === 1 ? 'Morning 1 ready. Morning 2 runs in 60 seconds.' : 'Morning 2 ready.');
  console.log('Restart with npm run preview:local -- --resume', app.id);
  console.log('Private fixture directory:', app.root);
  process.once('SIGINT', () => void app.close());
  process.once('SIGTERM', () => void app.close());
}
