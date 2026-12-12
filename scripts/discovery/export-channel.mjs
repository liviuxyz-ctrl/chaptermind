// Explicit, read-only snapshot of an already successful local channel poll.
// node scripts/discovery/export-channel.mjs [--follow] NEW_OUTPUT_PATH
// Choose an unused path in a trusted local directory. Do not edit or move it while
// following. Open that path in Chrome after the first write. Each refresh replaces
// the complete file at that path. Reopen it for a fresh File, not a cached Blob.
// Follow observes the existing Runtime every 15 seconds for up to two hours. It
// never starts a poll. Ctrl-C leaves the last complete snapshot in place. A new
// invocation needs a new path. Use a Runtime that clears lastOutcome on claim.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { get } from 'node:http';

const fields = ['feedId', 'itemId', 'kind', 'title', 'canonicalUrl', 'publishedAt', 'description', 'publisherId'];
const eventKeys = [...fields, 'revision', 'generation', 'seq', 'observedAt'].sort();
const instant = s => typeof s === 'string' && new Date(s).toISOString() === s;
const normalized = (s, max) => typeof s === 'string' && s === s.trim().normalize('NFC') &&
  !/[\r\uD800-\uDFFF]/u.test(s) && [...s].length <= max;

async function loopback(path, runId, signal) {
  const response = await new Promise((resolve, reject) => {
    get({
      hostname: '127.0.0.1', port: 8780, path: '/v1/youtube/' + path,
      headers: runId ? { 'X-CM-Run': runId } : {}, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), agent: false,
    }, resolve).on('error', reject);
  });
  const chunks = [];
  let size = 0;
  try {
    assert(response.statusCode === 200);
    for await (const chunk of response) {
      size += chunk.length;
      assert(size <= 1048576);
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    response.destroy();
  }
}

async function snapshot(status, read) {
  const { channelId, runId, lastSeq, lastSuccessAt, lastOutcome } = status;
  assert(['ok', 'unchanged'].includes(lastOutcome) && instant(lastSuccessAt) && status.lastAttemptAt === lastSuccessAt);
  assert(Number.isInteger(lastSeq) && lastSeq >= 1 && lastSeq <= 3);
  assert([0, 1].includes(status.pollsRemaining) && (status.pollsRemaining ? instant(status.nextPollAt) : status.nextPollAt === null));
  const events = [];
  const versions = new Map();
  let coverage, missedSlots, lastMissedAfterSeq;
  do {
    const after = events.length;
    const query = after ? { generation: 1, after, through: lastSeq, limit: 1 } : { bootstrap: true, limit: 1 };
    const p = await read('events?' + new URLSearchParams(query), runId);
    assert(p.schema === 'feed-page.v1' && p.feedId === 'youtube:' + channelId && p.generation === 1);
    assert(p.floor === 1 && p.historyGap === null && p.retryAt === null);
    // Missed checks can hide uploads between polls. They do not invalidate
    // contiguous event history. Only accept one consistent account of the gap.
    assert(Number.isSafeInteger(p.missedSlots) && p.missedSlots >= 0);
    if (p.missedSlots) {
      assert(Number.isSafeInteger(p.lastMissedAfterSeq) && p.lastMissedAfterSeq >= 0 && p.lastMissedAfterSeq <= lastSeq);
    } else assert(!Object.hasOwn(p, 'lastMissedAfterSeq'));
    if (after === 0) {
      missedSlots = p.missedSlots;
      lastMissedAfterSeq = p.lastMissedAfterSeq;
    }
    assert(missedSlots === p.missedSlots && lastMissedAfterSeq === p.lastMissedAfterSeq);
    assert(p.lastOutcome === lastOutcome && p.lastSuccessAt === lastSuccessAt &&
      p.lastAttemptAt === lastSuccessAt && p.nextDueAt === status.nextPollAt);
    coverage ??= p.coverageVersion;
    assert([1, 2].includes(coverage) && p.coverageVersion === coverage);
    assert(p.after === after && p.highWater === lastSeq && p.latestSeq === lastSeq);
    assert(Array.isArray(p.items) && p.items.length === Number(after < lastSeq));
    assert(p.next === after + p.items.length && p.hasMore === (p.next < lastSeq));
    for (const row of p.items) {
      assert.deepEqual(Object.keys(row).sort(), eventKeys);
      assert(row.feedId === p.feedId && row.publisherId === channelId && row.kind === 'video');
      assert(row.seq === after + 1 && row.generation === p.generation && instant(row.observedAt));
      assert(typeof row.itemId === 'string' && /^[\w-]{11}$/.test(row.itemId));
      assert(row.canonicalUrl === 'https://www.youtube.com/watch?v=' + row.itemId);
      assert(row.title && normalized(row.title, 512) && (row.description === null || normalized(row.description, 2048)));
      assert(instant(row.publishedAt));
      assert(row.observedAt >= (events.at(-1)?.observedAt ?? '') && row.observedAt <= lastSuccessAt);
      const payload = JSON.stringify(['feed-payload.v1', ...fields.map(key => row[key])]);
      assert(row.revision === createHash('sha256').update(payload).digest('hex'));
      // Match Chrome's latest revision per video, even across intervening listings.
      assert(versions.get(row.itemId) !== row.revision);
      versions.set(row.itemId, row.revision);
      events.push(row);
    }
  } while (events.length < lastSeq);
  assert(versions.size <= 2);
  assert.deepEqual(await read('status'), status);
  const source = { channelId, observedAt: lastSuccessAt, events };
  return missedSlots
    ? { schema: 'chaptermind.channel.v2', ...source, missedSlots, lastMissedAfterSeq }
    : { schema: 'chaptermind.channel.v1', ...source };
}

// The first publication uses an exclusive hard link. Later publications use
// same-directory rename only after checking the exact last file and bytes.
// Keep this synchronous so no JS callbacks run between comparison and rename.
// As with any pathname-based rename, the directory must have no hostile writers.
function publisher(path) {
  const parent = dirname(path);
  const initial = lstatSync(parent, { bigint: true });
  assert(initial.isDirectory() && realpathSync(parent) === parent);
  assert(!(initial.mode & 0o022n) || (initial.mode & 0o1000n));
  let owned;
  function check() {
    const dir = lstatSync(parent, { bigint: true });
    assert(dir.dev === initial.dev && dir.ino === initial.ino && dir.mode === initial.mode);
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!owned) return assert(!stat);
    assert(stat?.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o600n);
    assert(stat.dev === owned.dev && stat.ino === owned.ino && stat.ctimeNs === owned.ctimeNs);
    assert(stat.size === BigInt(owned.bytes.length) && readFileSync(path).equals(owned.bytes));
  }
  check();
  return { check, write(data) {
    const bytes = Buffer.from(JSON.stringify(data) + '\n');
    const stage = mkdtempSync(join(parent, '.cm-export-'));
    const temp = join(stage, 'snapshot');
    try {
      writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx', flush: true });
      chmodSync(temp, 0o600);
      const staged = lstatSync(temp, { bigint: true });
      check();
      if (owned) renameSync(temp, path);
      else {
        linkSync(temp, path);
        unlinkSync(temp);
      }
      const stat = lstatSync(path, { bigint: true });
      assert(stat.dev === staged.dev && stat.ino === staged.ino);
      owned = { dev: stat.dev, ino: stat.ino, ctimeNs: stat.ctimeNs, bytes };
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
      rmdirSync(stage);
    }
  } };
}

function verifyStatus(s, mode) {
  assert(s.schema === 'youtube-status.v1' && s.mode === mode);
  assert(typeof s.channelId === 'string' && /^UC[\w-]{22}$/.test(s.channelId));
  assert(typeof s.runId === 'string' && /^[a-zA-Z0-9]{6}$/.test(s.runId));
  assert([0, 1, 2, 3].includes(s.lastSeq) && [0, 1, 2].includes(s.pollsRemaining));
  assert([null, 'ok', 'unchanged', 'failed'].includes(s.lastOutcome));
  assert(s.pollsRemaining ? instant(s.nextPollAt) : s.nextPollAt === null);
  assert(s.lastAttemptAt === null || instant(s.lastAttemptAt));
  assert(s.lastSuccessAt === null || instant(s.lastSuccessAt));
  if (s.lastOutcome !== null) assert(s.pollsRemaining < 2 && s.lastAttemptAt);
  if (s.lastOutcome === 'ok' || s.lastOutcome === 'unchanged') assert(s.lastAttemptAt === s.lastSuccessAt);
}

// Tests may explicitly inject fixture reads and a virtual 15-second sleep.
// The CLI never accepts mode, URL, timing or transport overrides.
export async function exportChannel(outputPath, {
  follow = false, mode = 'live', read = loopback,
  sleep = (ms, signal) => delay(ms, undefined, { signal }), signal, timeoutMs = 7200000,
} = {}) {
  assert(mode === 'live' || (mode === 'fixture' && read !== loopback));
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const output = publisher(resolve(outputPath));
  const request = async (path, runId) => {
    stop.throwIfAborted();
    const response = await read(path, runId, stop);
    stop.throwIfAborted();
    return structuredClone(response);
  };
  let prior, saved, writes = 0;
  for (;;) {
    stop.throwIfAborted();
    output.check();
    const s = await request('status');
    verifyStatus(s, mode);
    if (prior) {
      assert(prior.channelId === s.channelId && prior.runId === s.runId);
      assert(s.pollsRemaining <= prior.pollsRemaining && s.lastSeq >= prior.lastSeq);
    }
    const successful = s.lastOutcome === 'ok' || s.lastOutcome === 'unchanged';
    if (!follow) assert(successful && s.lastSeq);
    if (successful && s.lastSeq && (!saved || s.lastSuccessAt !== saved.observedAt || s.lastSeq !== saved.events.length)) {
      const data = await snapshot(s, request);
      if (saved) {
        assert(data.observedAt >= saved.observedAt);
        if (saved.missedSlots) {
          assert(data.missedSlots >= saved.missedSlots);
          assert(data.missedSlots === saved.missedSlots
            ? data.lastMissedAfterSeq === saved.lastMissedAfterSeq
            : data.lastMissedAfterSeq >= saved.events.length);
        }
        assert.deepEqual(data.events.slice(0, saved.events.length), saved.events);
      }
      stop.throwIfAborted();
      output.write(data);
      saved = data;
      writes++;
    }
    if (!follow || (s.pollsRemaining === 0 && s.lastOutcome !== null)) {
      output.check();
      return { writes, events: saved?.events.length ?? 0, outcome: s.lastOutcome };
    }
    prior = s;
    await sleep(15000, stop);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const follow = args[0] === '--follow';
  if (follow) args.shift();
  if (args.length !== 1 || !args[0] || args[0].startsWith('-')) {
    console.error('Usage: node scripts/discovery/export-channel.mjs [--follow] NEW_OUTPUT_PATH');
    process.exitCode = 2;
  } else {
    if (follow) console.log('Watching local channel status every 15 seconds for up to two hours. Ctrl-C stops.');
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    try {
      const result = await exportChannel(args[0], { follow, signal: controller.signal });
      console.log('Verified events: %d. Writes: %d. Final outcome: %s.', result.events, result.writes, result.outcome);
      if (!result.writes || result.outcome === 'failed') process.exitCode = 1;
    } catch {
      console.error('Channel export refused. Check the local poll, feed integrity and output path.');
      process.exitCode = controller.signal.aborted ? 130 : 1;
    }
  }
}
