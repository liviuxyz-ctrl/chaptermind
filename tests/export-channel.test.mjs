import { chmodSync, linkSync, openSync, closeSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { exportChannel } from '../scripts/discovery/export-channel.mjs';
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

function responsesFor({ events }) {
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
  return [{ path: 'status', body: status }, ...pages, { path: 'status', body: { ...status } }];
}

function run(snapshot, mutate = () => {}, args = []) {
  const responses = responsesFor(snapshot);
  mutate(responses);
  return spawnSync(process.execPath, ['--import', preload, 'scripts/discovery/export-channel.mjs', ...args, target],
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

function followOptions(data, stages, onSleep = () => {}) {
  let index = 0;
  const initial = { ...data, observedAt: early, events: data.events.slice(0, 1) };
  return {
    follow: true, mode: 'fixture',
    async read(path, runId) {
      const stage = stages[index];
      const first = stage === 'first';
      const responses = responsesFor(first ? initial : data);
      const entry = responses.find(r => r.path === path);
      expect(entry).toBeDefined();
      const lastSuccessAt = first ? early : late;
      if (path === 'status') {
        expect(runId).toBeUndefined();
        const base = { ...entry.body, mode: 'fixture', lastSuccessAt, lastAttemptAt: lastSuccessAt,
          nextPollAt: first ? late : null, pollsRemaining: first ? 1 : 0 };
        return typeof stage === 'object' ? { ...base, ...stage } : base;
      }
      expect(runId).toBe('ABC123');
      return { ...entry.body, lastSuccessAt, lastAttemptAt: lastSuccessAt, coverageVersion: first ? 1 : 2,
        nextDueAt: first ? late : null };
    },
    async sleep(ms, signal) {
      expect(ms).toBeGreaterThanOrEqual(15000);
      expect(signal.aborted).toBe(false);
      await onSleep(index++);
      expect(index).toBeLessThan(stages.length);
    },
  };
}

it('follows pending and empty states, keeps the old open file readable, and publishes only whole snapshots', async () => {
  const data = await fixture();
  const waiting = { lastOutcome: null, lastSeq: 0, lastSuccessAt: null, lastAttemptAt: null,
    pollsRemaining: 2, nextPollAt: early };
  const failed = { ...waiting, lastOutcome: 'failed', lastAttemptAt: early, nextPollAt: late, pollsRemaining: 1 };
  const empty = { ...failed, lastOutcome: 'ok', lastSuccessAt: early };
  const pending = { lastOutcome: null, lastSuccessAt: early, lastSeq: 1 };
  let fd;
  try {
    const options = followOptions(data, [waiting, empty, 'first', 'first', pending, 'final'], i => {
      if (i < 2) expect(existsSync(target)).toBe(false);
      else {
        fd ??= openSync(target, 'r');
        expect(JSON.parse(readFileSync(target, 'utf8')).events).toEqual(data.events.slice(0, 1));
      }
    });
    expect(await exportChannel(target, options)).toEqual({ writes: 2, events: 3, outcome: 'ok' });
    expect(JSON.parse(readFileSync(fd, 'utf8')).events).toHaveLength(1);
    expect(await verifySnapshot(JSON.parse(readFileSync(target, 'utf8')))).toEqual(data);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    await expect(exportChannel(target, options)).rejects.toThrow();
  } finally { if (fd !== undefined) closeSync(fd); }
});

it('stops after exhausted failure without publishing a failed or empty result', async () => {
  const failed = { lastOutcome: 'failed', lastSuccessAt: null, lastSeq: 0 };
  const options = followOptions(await fixture(), [{ ...failed, pollsRemaining: 1, nextPollAt: late }, failed]);
  expect(await exportChannel(target, options)).toEqual({ writes: 0, events: 0, outcome: 'failed' });
  expect(existsSync(target)).toBe(false);
});

it.each([
  ['revoked', { mode: 'disabled' }], ['new run', { runId: 'NEW123' }],
  ['new channel', { channelId: 'UC' + 'b'.repeat(22) }], ['rollback', { lastSeq: 0 }],
])('stops on %s and leaves the previous complete file', async (_label, status) => {
  await expect(exportChannel(target, followOptions(await fixture(), ['first', status]))).rejects.toThrow();
  expect(JSON.parse(readFileSync(target, 'utf8')).events).toHaveLength(1);
});

it('rejects a rehashed fork of a previously exported event', async () => {
  const data = await fixture();
  const options = followOptions(data, ['first', 'final'], async () => {
    data.events[0].title = 'Fork';
    data.events[0].revision = await revisionOf(data.events[0]);
  });
  await expect(exportChannel(target, options)).rejects.toThrow();
  expect(JSON.parse(readFileSync(target, 'utf8')).events[0].title).toBe('First');
});

it.each(['edit', 'replace', 'delete', 'symlink', 'hardlink', 'permissions'])('refuses a destination %s', async fault => {
  const other = join(dir, 'other');
  const options = followOptions(await fixture(), ['first', 'final'], () => {
    if (fault === 'edit') writeFileSync(target, 'mine');
    if (fault === 'replace') {
      writeFileSync(other, readFileSync(target), { mode: 0o600 });
      renameSync(other, target);
    }
    if (fault === 'permissions') chmodSync(target, 0o644);
    if (fault === 'hardlink') linkSync(target, other);
    if (fault === 'delete' || fault === 'symlink') unlinkSync(target);
    if (fault === 'symlink') {
      writeFileSync(other, 'mine');
      symlinkSync(other, target);
    }
  });
  await expect(exportChannel(target, options)).rejects.toThrow();
  if (fault === 'delete') expect(existsSync(target)).toBe(false);
  else if (['edit', 'symlink'].includes(fault)) expect(readFileSync(target, 'utf8')).toBe('mine');
  else expect(JSON.parse(readFileSync(target, 'utf8')).events).toHaveLength(1);
});

it('honors cancellation and deadline, and never enables fixture mode through CLI', async () => {
  const data = await fixture();
  const controller = new AbortController();
  const pending = { lastOutcome: null };
  const options = followOptions(data, [pending, 'final'], () => controller.abort());
  await expect(exportChannel(target, { ...options, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  const { sleep, ...realSleep } = followOptions(data, [pending]);
  await expect(exportChannel(target, { ...realSleep, timeoutMs: 20 })).rejects.toMatchObject({ cause: { name: 'TimeoutError' } });
  expect(run(data, r => { r[0].body.mode = 'fixture'; }, ['--follow']).status).toBe(1);
  expect(existsSync(target)).toBe(false);
});

it('runs the foreground CLI against an already settled budget and exits without another cycle', async () => {
  const data = await fixture();
  const result = run(data, () => {}, ['--follow']);
  expect(result.status).toBe(0);
  expect(await verifySnapshot(JSON.parse(readFileSync(target, 'utf8')))).toEqual(data);
});

it('refuses dangling destination links and symlinked directories before asking for status', async () => {
  const options = { follow: true, mode: 'fixture', read: () => { throw Error('unexpected read'); } };
  const dangling = join(dir, 'absent');
  symlinkSync(dangling, target);
  await expect(exportChannel(target, options)).rejects.toMatchObject({ code: 'ERR_ASSERTION' });
  expect(existsSync(dangling)).toBe(false);
  const alias = join(dir, 'alias');
  symlinkSync(dir, alias);
  await expect(exportChannel(join(alias, 'out.json'), options)).rejects.toMatchObject({ code: 'ERR_ASSERTION' });
  expect(existsSync(join(dir, 'out.json'))).toBe(false);
});

it('publishes the precise coverage warning with all contiguous, verified events', async () => {
  const data = await fixture();
  const info = { missedSlots: 2, lastMissedAfterSeq: 1 };
  expect(run(data, r => r.slice(1, -1).forEach(p => Object.assign(p.body, info))).status).toBe(0);
  expect(await verifySnapshot(JSON.parse(readFileSync(target, 'utf8'))))
    .toEqual({ ...data, schema: 'chaptermind.channel.v2', ...info });
});

it.each([
  ['inconsistent count', { missedSlots: 1 }], ['inconsistent position', { lastMissedAfterSeq: 0 }],
  ['history gap', { historyGap: { start: 0 } }], ['missing prefix', { floor: 2 }],
  ['retry pending', { retryAt: late }], ['future marker', { lastMissedAfterSeq: 4 }],
  ['negative count', { missedSlots: -1 }], ['invalid count', { missedSlots: 1.5 }],
])('withholds recovered files on %s', async (_label, patch) => {
  const result = run(await fixture(), r => {
    r.slice(1, -1).forEach(p => Object.assign(p.body, { missedSlots: 2, lastMissedAfterSeq: 1 }));
    Object.assign(r[2].body, patch);
  });
  expect(result.status).toBe(1);
  expect(existsSync(target)).toBe(false);
});

it('never loses a previously reported gap in follow mode', async () => {
  const data = await fixture();
  const opts = followOptions(data, ['first', 'second']);
  const read = opts.read;
  opts.read = async (...args) => {
    const value = await read(...args);
    return value.schema === 'feed-page.v1' && value.coverageVersion === 1 ?
      { ...value, missedSlots: 2, lastMissedAfterSeq: 0 } : value;
  };
  await expect(exportChannel(target, opts)).rejects.toThrow();
  expect(await verifySnapshot(JSON.parse(readFileSync(target, 'utf8')))).toMatchObject({
    schema: 'chaptermind.channel.v2', missedSlots: 2, lastMissedAfterSeq: 0, observedAt: early,
  });
});
