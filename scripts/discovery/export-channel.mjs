// Explicit, read-only snapshot of an already successful local channel poll.
// node scripts/discovery/export-channel.mjs NEW_OUTPUT_PATH
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { get } from 'node:http';

const fields = ['feedId', 'itemId', 'kind', 'title', 'canonicalUrl', 'publishedAt', 'description', 'publisherId'];
const eventKeys = [...fields, 'revision', 'generation', 'seq', 'observedAt'].sort();
const instant = s => typeof s === 'string' && new Date(s).toISOString() === s;
const normalized = (s, max) => typeof s === 'string' && s === s.trim().normalize('NFC') &&
  !/[\r\uD800-\uDFFF]/u.test(s) && [...s].length <= max;

async function read(path, runId) {
  const response = await new Promise((resolve, reject) => {
    get({
      hostname: '127.0.0.1', port: 8780, path: '/v1/youtube/' + path,
      headers: runId ? { 'X-CM-Run': runId } : {}, signal: AbortSignal.timeout(5000), agent: false,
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

async function snapshot() {
  const status = await read('status');
  const { channelId, runId, lastSeq, lastSuccessAt, lastOutcome } = status;
  assert(status.schema === 'youtube-status.v1' && status.mode === 'live');
  assert(typeof channelId === 'string' && /^UC[\w-]{22}$/.test(channelId));
  assert(typeof runId === 'string' && /^[a-zA-Z0-9]{6}$/.test(runId));
  assert(['ok', 'unchanged'].includes(lastOutcome) && instant(lastSuccessAt) && status.lastAttemptAt === lastSuccessAt);
  assert(Number.isInteger(lastSeq) && lastSeq >= 1 && lastSeq <= 3);
  assert([0, 1].includes(status.pollsRemaining) && (status.pollsRemaining ? instant(status.nextPollAt) : status.nextPollAt === null));
  const events = [];
  const versions = new Map();
  let coverage;
  do {
    const after = events.length;
    const query = after ? { generation: 1, after, through: lastSeq, limit: 1 } : { bootstrap: true, limit: 1 };
    const p = await read('events?' + new URLSearchParams(query), runId);
    assert(p.schema === 'feed-page.v1' && p.feedId === 'youtube:' + channelId && p.generation === 1);
    assert(p.floor === 1 && p.historyGap === null && p.missedSlots === 0 && p.retryAt === null);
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
  return { schema: 'chaptermind.channel.v1', channelId, observedAt: lastSuccessAt, events };
}

if (process.argv.length !== 3 || !process.argv[2]) {
  console.error('Usage: node scripts/discovery/export-channel.mjs NEW_OUTPUT_PATH');
  process.exitCode = 2;
} else {
  try {
    const data = await snapshot();
    await writeFile(process.argv[2], JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
    console.log('Exported %d verified channel events.', data.events.length);
  } catch {
    console.error('Channel export refused. Check the local poll, feed integrity and unused output path.');
    process.exitCode = 1;
  }
}
