import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { revisionOf } from '../src/shared/discovery/protocol';
import { openCollector } from '../scripts/discovery/collector.mjs';
import { createFixture } from '../scripts/discovery/fixture.mjs';

const hour = 3600000;
const day = 24 * hour;
const start = Date.parse('2026-12-11T00:00:00Z');
const session = { installationId: 'one', grantId: 'read' };
const bootstrap = { feedId: 'lab', bootstrap: true, limit: 50 };
const cursor = { feedId: 'lab', generation: 7, after: 0 };
const a = {
  publisherId: 'lab', itemId: 'cmPilot0001', kind: 'video', title: 'Clip transcription',
  canonicalUrl: 'https://example.org/short-clip?version=a#t=23',
};
const b = { ...a, title: 'Correction about transcription' };
const other = { ...a, itemId: 'cmPilot0002', title: 'Lecture transcription', canonicalUrl: 'https://example.org/full-lecture' };
const ok = (...rows) => ({ status: 200, body: JSON.stringify(rows), etag: '"a"' });
const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
  vi.unstubAllGlobals();
});

function file() {
  const dir = mkdtempSync(join(tmpdir(), 'discovery-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'feed.sqlite');
}

function harness(path = ':memory:', options = {}) {
  let clock = start;
  const c = openCollector(path, { now: () => clock, ...options });
  cleanup.push(c.close);
  c.grant(session, start + 90 * day);
  return { c, advance: ms => { clock += ms; }, read: (request = bootstrap) => c.page(session, request) };
}

describe('offline SQLite discovery', () => {
  it('reopens the exact demo with two immutable clip payloads, a reversion and the contrary lecture', async () => {
    const fetch = vi.fn(() => { throw new Error('unexpected network'); });
    vi.stubGlobal('fetch', fetch);
    const path = file();
    const seed = createFixture(path);
    const snapshot = seed.page(bootstrap);
    seed.close();
    const reopened = createFixture(path);
    cleanup.push(reopened.close);
    expect(reopened.page(bootstrap)).toEqual(snapshot);
    expect(snapshot).toMatchObject({
      schema: 'feed-page.v1', feedId: 'lab', generation: 7, floor: 1, highWater: 4, latestSeq: 4,
      next: 4, hasMore: false, coverageVersion: 5, lastSuccessAt: '2026-12-12T06:00:00.000Z',
      nextDueAt: '2026-12-12T12:00:00.000Z', missedSlots: 0, historyGap: null,
    });
    const [first, correction, reverted, lecture] = snapshot.items;
    expect(snapshot.items.map(e => e.seq)).toEqual([1, 2, 3, 4]);
    expect(first.revision).toBe(reverted.revision);
    expect(first.revision).not.toBe(correction.revision);
    expect(lecture.itemId).toBe(other.itemId);
    for (const e of snapshot.items) {
      expect(e.title).toContain('transcription');
      expect(e.revision).toBe(await revisionOf(e));
    }
    const db = new DatabaseSync(path, { readOnly: true });
    cleanup.push(() => db.close());
    expect(db.prepare('SELECT count(*) n FROM feed_payload').get().n).toBe(3);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('normalizes the exact approved fields and sorts before sequence assignment', async () => {
    const { c, read, advance } = harness();
    const row = { ...a, title: '  Cafe\u0301\r\nclip  ', publishedAt: '2026-12-11T02:00:00+02:00', notes: 'private' };
    c.poll(ok(other, row, row));
    const { items } = read();
    expect(items[0]).toMatchObject({ title: 'Café\nclip', itemId: a.itemId, canonicalUrl: a.canonicalUrl,
      publishedAt: '2026-12-11T00:00:00.000Z', description: null });
    expect(items[0].revision).toBe(await revisionOf(items[0]));
    expect(items[0]).not.toHaveProperty('notes');
    advance(6 * hour);
    expect(c.poll(ok({ ...row, title: 'Café\nclip' }))).toMatchObject({ lastSeq: 2, lastOutcome: 'unchanged' });
    advance(6 * hour);
    expect(c.poll(ok(other, row)).lastSeq).toBe(2);
  });

  it.each([
    [ok(a, b), 'conflicting_item'], [ok(a, { ...other, title: '\ud800' }), 'invalid_text'],
    [ok(a, { ...other, itemId: 'bad\u0000' }), 'invalid_id'], [ok({ ...a, title: '😀'.repeat(513) }), 'text_limit'],
    [ok({ ...a, publishedAt: '2026-02-31' }), 'invalid_date'], [ok({ ...a, canonicalUrl: 'file:///local' }), 'invalid_link'],
    [ok(...Array(101).fill(a)), 'item_limit'], [{ status: 200, body: ' '.repeat(1048577) }, 'body_limit'],
    [{ status: 200, body: '<!DOCTYPE feed>' }, 'invalid_json'], [{ status: 302 }, 'invalid_response'],
    [{ ...ok(a), endpoint: 'https://example.org/elsewhere' }, 'unapproved_source'], [{ status: 304 }, 'invalid_304'],
  ])('refuses malformed observations atomically (%#)', (response, reason) => {
    const { c, read } = harness();
    expect(() => c.poll(response)).toThrow(reason);
    expect(c.state()).toMatchObject({ lastSeq: 0, checkpointVersion: 0, coverageVersion: 1, lastError: reason, etag: null });
    expect(read().items).toEqual([]);
  });

  it('fences a changed poll behind an unchanged 304 and vice versa across SQLite connections', () => {
    const path = file();
    const { c, read, advance } = harness(path);
    c.poll(ok(a));
    advance(6 * hour);
    const peer = openCollector(path, { now: () => start + 6 * hour });
    cleanup.push(peer.close);
    const late = peer.beginPoll();
    c.poll({ status: 304, etag: '"next"' });
    expect(() => late(ok(b))).toThrow('stale_poll');
    expect(read().items).toHaveLength(1);
    expect(c.state()).toMatchObject({ checkpointVersion: 2, coverageVersion: 2, etag: '"next"' });
    advance(6 * hour);
    const unchanged = c.beginPoll();
    c.poll(ok(b));
    expect(() => unchanged({ status: 304 })).toThrow('stale_poll');
    expect(read().items).toHaveLength(2);
  });

  it('rolls back payload, event and pointer when the final conditional update affects zero rows', () => {
    const path = file();
    const { c, read } = harness(path);
    const db = new DatabaseSync(path);
    cleanup.push(() => db.close());
    db.exec('CREATE TRIGGER lose BEFORE UPDATE OF checkpointVersion ON feed_state BEGIN SELECT RAISE(IGNORE); END');
    expect(() => c.poll(ok(a, other))).toThrow('stale_poll');
    for (const table of ['feed_payload', 'feed_current', 'feed_event']) {
      expect(db.prepare('SELECT count(*) n FROM ' + table).get().n).toBe(0);
    }
    expect(c.requestsToday()).toBe(1);
    db.exec('DROP TRIGGER lose');
    c.poll(ok(a));
    expect(read().next).toBe(1);
  });

  it('rolls back a storage failure mid-batch without returning storage details', () => {
    const path = file();
    const { c, read } = harness(path);
    const db = new DatabaseSync(path);
    cleanup.push(() => db.close());
    db.exec(`CREATE TRIGGER stop BEFORE INSERT ON feed_event WHEN NEW.seq=2
      BEGIN SELECT RAISE(ABORT, 'internal fixture error'); END`);
    expect(() => c.poll(ok(a, other))).toThrow(expect.objectContaining({
      status: 503, reason: 'storage_error', requestId: expect.any(String),
    }));
    expect(read()).toMatchObject({ next: 0, items: [], coverageVersion: 0 });
    expect(c.state().checkpointVersion).toBe(0);
  });

  it('does not shift the six-hour schedule after a successful retry', () => {
    const { c, advance } = harness();
    expect(() => c.poll({ status: 503 })).toThrow('transient');
    advance(hour / 4);
    const retry = c.beginPoll();
    expect(retry(ok(a))).toMatchObject({ retryAt: null, nextDueAt: '2026-12-11T06:00:00.000Z' });
    expect(() => retry(ok(b))).toThrow('spent_attempt');
    expect(c.state().lastSeq).toBe(1);
  });

  it('reserves the one retry across connections even when its reply is lost', () => {
    const path = file();
    const { c, advance } = harness(path);
    expect(() => c.poll({ status: 503 })).toThrow('transient');
    advance(hour / 4);
    c.beginPoll();
    const peer = openCollector(path, { now: () => start + hour / 4 });
    cleanup.push(peer.close);
    expect(() => peer.beginPoll()).toThrow('not_due');
    expect(c.requestsToday()).toBe(2);
    advance(6 * hour - hour / 4);
    expect(c.poll(ok(a)).lastSeq).toBe(1);
  });

  it('keeps the missed interval anchored to its prior sequence on later success', () => {
    const { c, advance, read } = harness();
    c.poll(ok(a));
    advance(12 * hour);
    c.poll(ok(b));
    advance(6 * hour);
    c.poll(ok(a));
    expect(read()).toMatchObject({ missedSlots: 1, lastMissedAfterSeq: 1, next: 3 });
  });

  it('pins a sweep through its original high water and leaves the next sweep for new events', () => {
    const { c, read, advance } = harness();
    c.poll(ok(a, other));
    const first = read({ ...bootstrap, limit: 1 });
    advance(6 * hour);
    c.poll(ok(b));
    const second = read({ ...cursor, after: first.next, through: first.highWater });
    expect(second).toMatchObject({ highWater: 2, latestSeq: 3, next: 2, hasMore: false });
    expect(read({ ...cursor, after: 2, through: 2 }).items).toEqual([]);
    expect(read({ ...cursor, after: 2 }).items[0].title).toBe(b.title);
    for (const invalid of [{ limit: 0 }, { limit: 51 }, { after: -1 }, { after: 2, through: 1 }, { bootstrap: true }]) {
      expect(() => read({ ...cursor, ...invalid })).toThrow(expect.objectContaining({ status: 400 }));
    }
    for (const invalid of [{ after: 4 }, { through: 4 }, { generation: 8 }]) {
      expect(() => read({ ...cursor, ...invalid })).toThrow(expect.objectContaining({ status: 409 }));
    }
  });

  it('compacts a prefix and retains current digests even across an empty bootstrap', () => {
    const { c, read, advance } = harness();
    c.poll(ok(a));
    advance(6 * hour);
    c.poll(ok(b));
    advance(6 * hour);
    c.poll(ok(a));
    advance(30 * day);
    expect(c.compact()).toBe(3);
    expect(() => read({ ...cursor, after: 1 })).toThrow(expect.objectContaining({ status: 410, window: { generation: 7, floor: 3, latestSeq: 3 } }));
    expect(read({ ...cursor, after: 2 }).items.map(e => e.seq)).toEqual([3]);
    expect(read().historyGap).toEqual([1, 2]);
    advance(hour);
    expect(c.compact()).toBe(4);
    expect(read()).toMatchObject({ after: 3, next: 3, items: [], historyGap: [1, 3] });
    expect(c.poll(ok(a)).lastSeq).toBe(3);
    expect(c.state().missedSlots).toBeGreaterThan(0);
    advance(6 * hour);
    expect(c.poll(ok(b)).lastSeq).toBe(4);
  });

  it('authenticates each read, scopes installation IDs and invalidates outstanding work', () => {
    const { c, read, advance } = harness();
    const second = { installationId: 'two', grantId: 'read' };
    expect(() => c.page(second, bootstrap)).toThrow('invalid_session');
    expect(() => c.page(null, bootstrap)).toThrow('missing_session');
    expect(() => read({ ...bootstrap, feedId: 'foreign' })).toThrow('forbidden');
    c.grant(second, start + hour);
    const stale = c.beginPoll();
    c.pause();
    c.pause(false);
    expect(() => stale(ok(b))).toThrow('stale_poll');
    c.poll(ok(a));
    expect(c.page(second, bootstrap)).toEqual(read());
    advance(hour);
    expect(() => c.page(second, bootstrap)).toThrow('invalid_session');
    c.revoke(session);
    expect(() => read()).toThrow('invalid_session');
    expect(() => c.grant(session, start + day)).toThrow('grant_exists');
    advance(5 * hour);
    const pending = c.beginPoll();
    c.replaceSubscription();
    expect(() => pending(ok(other))).toThrow('stale_poll');
    expect(c.state()).toMatchObject({ generation: 8, lastSeq: 0 });
  });

  it('honors source backoff and permits one retry per scheduled slot', () => {
    const { c, advance, read } = harness();
    expect(() => c.poll({ status: 429, retryAfterMs: hour })).toThrow('transient');
    advance(hour / 4);
    expect(() => c.beginPoll()).toThrow('not_due');
    advance(3 * hour / 4);
    expect(() => c.poll({ status: 503 })).toThrow('transient');
    expect(read()).toMatchObject({ lastOutcome: 'failed', coverageVersion: 2, retryAt: null, nextDueAt: '2026-12-11T06:00:00.000Z' });
    expect(() => c.beginPoll()).toThrow('not_due');
    advance(5 * hour);
    expect(() => c.poll({ status: 403 })).toThrow('denied');
    expect(() => c.beginPoll()).toThrow('paused');
    expect(c.requestsToday()).toBe(3);
  });

  it('charges outstanding requests, caps storage and stops before advancing', () => {
    const { c, advance } = harness(':memory:', { maxEvents: 1 });
    for (let i = 0; i < 8; i++) c.beginPoll();
    expect(() => c.beginPoll()).toThrow('daily_limit');
    advance(day);
    expect(() => c.poll(ok(a, other))).toThrow('storage_limit');
    expect(c.state()).toMatchObject({ paused: 1, lastSeq: 0, checkpointVersion: 0 });
  });
});
