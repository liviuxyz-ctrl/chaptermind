/** Run with Node 24 and the existing offline Playwright Chromium installation. */
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { openCollector } from './collector.mjs';
import { chromium } from 'playwright-core';

const bundle = await build({
  stdin: {
    contents: `export { DiscoveryInbox } from './inbox'; export { revisionOf } from './protocol';`,
    resolveDir: new URL('../../src/shared/discovery/', import.meta.url).pathname,
  },
  bundle: true, write: false, format: 'iife', globalName: 'pilot',
});
const browser = await chromium.launch({ args: ['--disable-background-networking'] });
try {
  const unexpected = [];
  async function profile() {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    // Provide a secure origin for Web Crypto and IndexedDB without a network connection.
    await context.route('**/*', (route) => {
      if (route.request().url() === 'https://inbox.invalid/' && route.request().isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline C2</title>' });
      }
      unexpected.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    await page.goto('https://inbox.invalid/');
    await context.setOffline(true);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return page;
  }
  const [x, y] = await Promise.all([profile(), profile()]);
  // Check real SQLite bytes across the browser boundary. These two identifiers
  // have the same appearance but distinct UTF-8 representations.
  const source = openCollector(':memory:', { now: () => 1 });
  try {
    const grant = { installationId: 'offline', grantId: 'check' };
    source.grant(grant, 1000);
    const ids = ['Café', 'Cafe\u0301'];
    source.poll({ status: 200, body: JSON.stringify(ids.map(itemId => ({
      publisherId: 'lab', kind: 'paper', itemId, title: 'Café', canonicalUrl: 'https://example.org/paper',
    }))) });
    const data = source.page(grant, { feedId: 'lab', bootstrap: true, limit: 50 });
    const actual = await x.evaluate(async page => {
      const inbox = new pilot.DiscoveryInbox('opaque', 'lab');
      const committed = await inbox.pull(async () => page);
      await inbox.close();
      return committed.events.map(row => row.itemId);
    }, data);
    assert.deepEqual(actual.sort(), ids.sort());
  } finally { source.close(); }

  const fixture = await x.evaluate(async () => {
    const time = '2026-12-12T07:15:00.000Z';
    const rows = [];
    for (const [itemId, title] of [['i', 'A'], ['i', 'B'], ['i', 'A'], ['j', 'C'], ['j', 'D'], ['i', 'B']]) {
      const row = {
        feedId: 'f1', generation: 7, seq: rows.length + 1, observedAt: time,
        itemId, kind: 'video', title, canonicalUrl: 'https://example.org/' + itemId,
        publishedAt: null, description: null, publisherId: 'p',
      };
      rows.push({ ...row, revision: await pilot.revisionOf(row) });
    }
    return {
      schema: 'feed-page.v1', feedId: 'f1', generation: 7, floor: 1, after: 0, highWater: 6, latestSeq: 6,
      items: rows, next: 6, hasMore: false, coverageVersion: 6, lastAttemptAt: time, lastSuccessAt: time,
      lastOutcome: 'ok', nextDueAt: null, retryAt: null, missedSlots: 0, historyGap: null,
    };
  });

  await x.evaluate(async (source) => {
    const { DiscoveryInbox } = pilot;
    function check(condition, message) {
      if (!condition) throw new Error(message);
    }
    async function rejects(work, reason) {
      try { await work(); } catch (error) {
        check(error.message.includes(reason), 'Expected ' + reason + ', got ' + error.message);
        return;
      }
      throw new Error('Expected failure: ' + reason);
    }
    function feed({ latest = 6, floor = 1, generation = 7, coverageVersion = latest } = {}) {
      return async ({ after = floor - 1, through = latest, limit, bootstrap }) => {
        const next = Math.min(through, after + limit);
        return {
          ...source, after, generation, floor, highWater: through, latestSeq: latest, next,
          hasMore: next < through, coverageVersion,
          historyGap: bootstrap && floor > 1 ? [1, floor - 1] : null,
          items: source.items.slice(after, next).map((item) => ({ ...item, generation })),
        };
      };
    }
    const a = new DiscoveryInbox('pc', 'f1');
    const b = new DiscoveryInbox('pc', 'f1');
    const phone = new DiscoveryInbox('phone', 'f1');
    const short = { limit: 1, maxPages: 1 };
    const first = await a.pull(feed({ latest: 3 }), short);
    check(first.cursor === 1 && first.through === 3 && first.events.length === 1, 'first page');
    await rejects(() => b.pull(feed(), { ...short, failBeforeCommit: true }), 'Injected failure');
    check(JSON.stringify(await b.snapshot()) === JSON.stringify(first), 'partial commit after abort');
    await b.close();
    const restarted = new DiscoveryInbox('pc', 'f1');
    const resumed = await restarted.pull(async (request) => {
      check(request.through === 3 && request.after === 1, 'lost pinned bound');
      return feed()(request);
    });
    check(resumed.events.map((e) => e.title).join('') === 'ABA' && resumed.cursor === 3 &&
      resumed.latestSeq === 6 && !resumed.page.hasMore, 'reversion or backlog');
    check((await phone.snapshot()).cursor === 0, 'foreign installation advanced');

    for (const mutate of [
      (p) => p.items[1].title = 'wrong digest',
      (p) => p.items[1].seq++,
      (p) => p.items[0].feedId = 'other',
      (p) => p.generation++,
      (p) => p.schema = 'feed-page.v2',
      (p) => p.hiddenField = true,
      (p) => p.after++,
      (p) => p.hasMore = true,
      (p) => p.latestSeq--,
      (p) => p.lastAttemptAt = 'invalid',
      (p) => p.items[0].observedAt = '2026-02-31T12:00:00.000Z',
      async (p) => {
        p.items[0].canonicalUrl = 'https://example.org@foreign.invalid/i';
        p.items[0].revision = await pilot.revisionOf(p.items[0]);
      },
    ]) {
      await rejects(() => a.pull(async (request) => {
        const page = await feed()(request);
        await mutate(page);
        return page;
      }), 'Invalid discovery');
      check((await a.snapshot()).cursor === 3, 'invalid page committed');
    }

    async function race(winner) {
      let release, entered;
      const wait = new Promise((resolve) => { release = resolve; });
      const reading = new Promise((resolve) => { entered = resolve; });
      const late = a.pull(async (request) => {
        entered();
        await wait;
        return feed({ generation: request.generation, floor: request.generation === 8 ? 3 : 1 })(request);
      });
      await reading;
      await winner();
      release();
      await rejects(() => late, 'Stale discovery response');
    }
    await race(() => restarted.pull(feed(), short));
    check((await a.snapshot()).cursor === 4, 'losing tab advanced');
    await race(async () => {
      await restarted.setEnabled(false);
      await rejects(() => restarted.pull(feed()), 'Inactive');
      await restarted.setEnabled(true);
    });
    await race(() => restarted.pull(feed({ latest: 5 }), { resync: true, ...short }));
    const staging = await a.snapshot();
    check(staging.cursor === 4 && staging.stagingCursor === 1, 'premature swap');
    await rejects(() => a.pull(feed()), 'Inactive');
    await rejects(() => a.pull(feed(), { resync: true, failBeforeCommit: true }), 'Injected failure');
    check((await a.snapshot()).cursor === 4 && (await a.snapshot()).stagingCursor === 1, 'failed swap');
    const swapped = await a.pull(feed(), { resync: true });
    check(swapped.cursor === 5 && swapped.latestSeq === 6 && swapped.stagingCursor === null, 'staged cursor');
    await rejects(() => a.pull(feed({ latest: 4 }), { resync: true }), 'rollback');
    await a.cancelResync();
    await a.pull(feed(), { resync: true, ...short });
    await rejects(() => a.pull(feed({ floor: 2 }), { resync: true }), 'Retention advanced');
    check((await a.snapshot()).stagingCursor === null, 'staging not discarded');

    await a.pull(feed(), { resync: true, ...short });
    await rejects(() => a.pull(async () => {
      throw Object.assign(new Error('expired cursor'), { status: 410 });
    }, { resync: true }), 'expired cursor');
    check((await a.snapshot()).stagingCursor === null && (await a.snapshot()).cursor === 5, 'expired staging retained');

    const old = await a.pull(feed({ floor: 5, latest: 5, coverageVersion: 2 }));
    const fresh = await phone.pull(feed({ floor: 5, latest: 5 }));
    check(old.events.length === 1 && old.events[0].itemId === 'j' &&
      JSON.stringify(old.events) === JSON.stringify(fresh.events), 'retention mismatch');
    check(old.latestSeq === 6 && old.page.coverageVersion === 6, 'older health overwrote latest');
    check(fresh.page.historyGap.join() === '1,4', 'missing bootstrap gap');
    for (const reader of [a, phone]) {
      const caught = await reader.pull(feed({ floor: 5 }));
      check(caught.events.map((e) => e.seq).join() === '5,6', 'new transition after compaction');
    }
    check((await phone.snapshot()).page.historyGap.join() === '1,4', 'history gap lost');
    await rejects(() => a.pull(feed({ generation: 8 })), 'generation');
    const next = await a.pull(feed({ generation: 8, floor: 3, latest: 2 }), { resync: true });
    check(next.generation === 8 && next.cursor === 2 && !next.events.length &&
      next.page.historyGap.join() === '1,2', 'empty bootstrap or generation');
    await race(() => restarted.resetDemo());
    check((await a.snapshot()).cursor === 0 && (await phone.snapshot()).cursor === 6, 'reset scope');
    const bounded = await a.pull(feed(), { limit: 1 });
    check(bounded.cursor === 4 && bounded.through === 6, 'wake limit');
    await rejects(() => a.pull(feed(), { maxPages: 5 }), 'limits');
    await rejects(() => a.pull(feed(), { limit: 51 }), 'limits');
    check(!(await indexedDB.databases()).some((db) => db.name === 'chaptermind_kb'), 'Library access');
    await Promise.all([a.close(), restarted.close(), phone.close()]);
  }, fixture);

  const other = await y.evaluate(async (page) => {
    const reader = new pilot.DiscoveryInbox('pc', 'f1');
    const before = await reader.snapshot();
    const after = await reader.pull(async () => page);
    await reader.close();
    return [before.cursor, after.cursor];
  }, fixture);
  assert.deepEqual(other, [0, 6]);
  // A real second tab wins while the first tab is waiting for its page.
  const second = await y.context().newPage();
  await second.goto('https://inbox.invalid/');
  await second.addScriptTag({ content: bundle.outputFiles[0].text });
  await y.evaluate(async (source) => {
    const reader = new pilot.DiscoveryInbox('tabs', 'f1');
    const { promise, resolve } = Promise.withResolvers();
    await new Promise((started) => {
      window.release = () => resolve(source);
      window.pending = reader.pull(() => { started(); return promise; })
        .then(() => 'unexpected success', (err) => err.message)
        .finally(() => reader.close());
    });
  }, fixture);
  const winner = await second.evaluate(async (source) => {
    const reader = new pilot.DiscoveryInbox('tabs', 'f1');
    const snapshot = await reader.pull(async () => source);
    await reader.close();
    return snapshot.cursor;
  }, fixture);
  assert.equal(winner, 6);
  assert.equal(await y.evaluate(() => { window.release(); return window.pending; }), 'Stale discovery response');
  assert.deepEqual(unexpected, []);
  console.log('PASS C2: crash, resume, invalid pages, late replies, staging, retention, reset, two profiles, zero outbound.');
} finally {
  await browser.close();
}
