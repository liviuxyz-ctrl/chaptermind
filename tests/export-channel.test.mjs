import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { verifySnapshot } from '../src/shared/channel';
import { revisionOf } from '../src/shared/discovery/protocol';

// Replace the built-in before the CLI binds its named import. No socket or server is needed.
const preload = 'data:text/javascript,' + encodeURIComponent(`
  import assert from 'node:assert/strict';
  import { readFileSync } from 'node:fs';
  import http from 'node:http';
  import { syncBuiltinESMExports } from 'node:module';
  import { Socket } from 'node:net';
  import { Readable } from 'node:stream';
  Socket.prototype.connect = globalThis.fetch = () => { throw Error('Network disabled'); };
  const responses = JSON.parse(readFileSync(0, 'utf8'));
  http.get = (opts, callback) => {
    const {path, body, code} = responses.shift();
    assert.equal(opts.hostname, '127.0.0.1');
    assert.equal(opts.port, 8780);
    assert.equal(opts.path, '/v1/youtube/' + path);
    assert.deepEqual(opts.headers, path === 'status' ? {} : {'X-CM-Run':'ABC123'});
    const response = Readable.from([Buffer.from(JSON.stringify(body))]);
    response.statusCode = code ?? 200;
    callback(response);
    return response;
  };
  syncBuiltinESMExports();
  process.on('exit', code => { if (!code) assert.equal(responses.length, 0); });
`);

let dir, target;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cm-export-'));
  target = join(dir, 'snapshot.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const channelId = 'UC' + 'a'.repeat(22);
const feedId = 'youtube:' + channelId;
const early = '2026-12-10T00:00:00.000Z';
const late = '2026-12-10T00:30:00.000Z';

async function fixture() {
  const events = [];
  for (const [i, itemId] of ['cmPilot0001', 'cmPilot0002', 'cmPilot0001'].entries()) {
    const row = { seq: i + 1, generation: 1, feedId, publisherId: channelId, itemId,
      title: ['First', 'Second', 'Correction'][i], kind: 'video', description: i ? 'Example' : null,
      publishedAt: early, observedAt: i ? late : early, canonicalUrl: 'https://www.youtube.com/watch?v=' + itemId };
    events.push({ ...row, revision: await revisionOf(row) });
  }
  return { schema: 'chaptermind.channel.v1', channelId, observedAt: late, events };
}

function run({ events }, mutate = () => {}) {
  const lastSeq = events.length;
  const status = { schema: 'youtube-status.v1', mode: 'live', runId: 'ABC123', channelId, lastSeq,
    lastAttemptAt: late, lastSuccessAt: late, nextPollAt: null, pollsRemaining: 0, lastOutcome: 'ok' };
  // A genuinely empty feed still answers bootstrap with a valid zero-cursor page.
  const pages = (lastSeq ? events : [null]).map((row, i) => ({
    path: i ? 'events?generation=1&after=' + i + '&through=' + lastSeq + '&limit=1' : 'events?bootstrap=true&limit=1',
    body: { schema: 'feed-page.v1', generation: 1, feedId, historyGap: null, missedSlots: 0, floor: 1,
      retryAt: null, nextDueAt: null, lastAttemptAt: late, lastSuccessAt: late, lastOutcome: 'ok', coverageVersion: 2,
      after: i, next: row ? i + 1 : 0, latestSeq: lastSeq, highWater: lastSeq, items: row ? [row] : [], hasMore: i + 1 < lastSeq },
  }));
  const responses = [{ path: 'status', body: status }, ...pages, { path: 'status', body: { ...status } }];
  mutate(responses);
  return spawnSync(process.execPath, ['--import', preload, 'scripts/discovery/export-channel.mjs', target],
    { input: JSON.stringify(responses), encoding: 'utf8', timeout: 5000, env: {} });
}

it('exports a complete Chrome-verifiable correction privately and never overwrites a file', async () => {
  const snapshot = await fixture();
  expect(run(snapshot).status).toBe(0);
  expect(statSync(target).mode & 0o777).toBe(0o600);
  const bytes = readFileSync(target, 'utf8');
  expect(await verifySnapshot(JSON.parse(bytes))).toEqual(snapshot);
  snapshot.events.pop();
  expect(run(snapshot).status).toBe(1);
  expect(readFileSync(target, 'utf8')).toBe(bytes);
});

it.each([
  ['empty', rows => rows.splice(0)],
  ['null publication', rows => { rows[0].publishedAt = null; }],
  ['null observation', rows => { rows[0].observedAt = null; }],
  ['unordered', rows => { rows[2].observedAt = early; }],
  ['future', rows => { rows[2].observedAt = '2026-12-10T00:31:00.000Z'; }],
  ['interleaved duplicate', rows => { rows[2] = { ...rows[0], seq: 3, observedAt: late }; }],
  ['wrong URL', rows => { rows[1].canonicalUrl = rows[0].canonicalUrl; }],
])('refuses %s even with recomputed hashes', async (_label, change) => {
  const data = await fixture();
  change(data.events);
  for (const row of data.events) row.revision = await revisionOf(row);
  await expect(verifySnapshot(data)).rejects.toThrow();
  expect(run(data).status).toBe(1);
  expect(existsSync(target)).toBe(false);
});

it.each([
  ['redirect', r => { r[0].code = 302; }],
  ['pending', r => { r[0].body.lastOutcome = null; }],
  ['cursor gap', r => { r[2].body.after = 0; }],
  ['missed slot', r => { r[1].body.missedSlots = 1; }],
  ['tampered content', r => { r[1].body.items[0].description = 'edited'; }],
  ['changed run', r => { r.at(-1).body.runId = 'XYZ999'; }],
])('does not publish a file on %s', async (_label, mutate) => {
  const result = run(await fixture(), mutate);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Channel export refused');
  expect(existsSync(target)).toBe(false);
});
