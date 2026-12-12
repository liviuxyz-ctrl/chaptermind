/** Exercise the shared wake budget against real IndexedDB, including reopened tabs. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../../src/shared/discovery/', import.meta.url)),
    contents: `export { comparisonSample } from './comparison';
      export { DiscoveryInbox } from './inbox';
      export { runSweep } from './sweep';`,
  },
  bundle: true, write: false, format: 'iife', globalName: 'pilot',
});
const browser = await chromium.launch({ args: ['--disable-background-networking'] });
try {
  const unexpected = [];
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const origin = 'https://sweep.invalid/';
  await context.route('**/*', route => {
    if (route.request().isNavigationRequest() && route.request().url() === origin) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline sweep</title>' });
    }
    unexpected.push(route.request().url());
    return route.abort();
  });
  await context.setOffline(true);
  const tab = await context.newPage();
  async function reopen() {
    await tab.goto(origin);
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });
  }

  // The host carries only the next turn. Every cursor and event comes back from IndexedDB.
  async function wake(installation, nextFeedId, pages, failLab) {
    await reopen();
    const result = await tab.evaluate(async ({ installation, nextFeedId, pages, failLab }) => {
      const sample = await pilot.comparisonSample(2, 'dev');
      const attempts = [];
      const feeds = [sample, ...sample.additionalSources].map(({ feedId, page }) => ({
        feedId, inbox: new pilot.DiscoveryInbox(installation, feedId),
        async read(request) {
          attempts.push(feedId);
          if (failLab && feedId === 'lab') throw Object.assign(new Error('Unavailable'), { status: 503 });
          const after = request.after ?? 0;
          const next = Math.min(after + 1, page.highWater);
          const body = { ...page, after, next, hasMore: next < page.highWater, items: page.items.slice(after, next) };
          return new TextEncoder().encode(JSON.stringify(body));
        },
      }));
      try {
        const sweep = await pilot.runSweep(feeds, { nextFeedId, limits: { pages } });
        return { ...sweep, attempts };
      } finally {
        await Promise.all(feeds.map(feed => feed.inbox.close()));
      }
    }, { installation, nextFeedId, pages, failLab });
    assert.equal(result.used.pages, result.attempts.length);
    assert.ok(result.used.pages <= pages && result.used.items <= 200 && result.used.bytes <= 1_048_576);
    return result;
  }

  async function persisted(installation) {
    await reopen();
    const snapshots = await tab.evaluate(async id => {
      const sample = await pilot.comparisonSample(2, 'dev');
      return Promise.all([sample, ...sample.additionalSources].map(async source => {
        const inbox = new pilot.DiscoveryInbox(id, source.feedId);
        try {
          const { cursor, events, through } = await inbox.snapshot();
          const keys = rows => rows.map(({ seq, itemId, revision }) => [seq, itemId, revision]);
          return { cursor, through, bound: source.page.highWater,
            actual: keys(events), expected: keys(source.events.slice(0, cursor)) };
        } finally { await inbox.close(); }
      }));
    }, installation);
    for (const {cursor, through, bound, actual, expected} of snapshots) {
      assert.deepEqual(actual, expected);
      assert.equal(actual.length, cursor);
      assert.equal(through, cursor && cursor < bound ? bound : null);
    }
    return snapshots.map(s => s.cursor);
  }

  let turn;
  for (const [i, expected] of [[2, 0, 1], [3, 2, 2], [4, 3, 4], [4, 4, 6]].entries()) {
    const result = await wake('normal', turn, 4, i === 0);
    if (!i) assert.equal(result.progress[1].state, 'delayed');
    assert.deepEqual(await persisted('normal'), expected);
    turn = result.nextFeedId;
  }

  turn = undefined;
  for (let i = 0; i < 18; i++) {
    const result = await wake('limited', turn, 1, i < 6);
    assert.deepEqual(result.attempts, [['bench', 'lab', 'rel'][i % 3]]);
    if (i === 5) assert.deepEqual(await persisted('limited'), [2, 0, 2]);
    turn = result.nextFeedId;
  }
  assert.deepEqual(await persisted('limited'), [4, 4, 6]);

  // Force the timer path without relying on elapsed time between JS tasks.
  await reopen();
  const aborted = await tab.evaluate(async () => {
    const { feedId, page } = await pilot.comparisonSample(2, 'dev');
    const inbox = new pilot.DiscoveryInbox('cancelled', feedId);
    let fired = false;
    try {
      const result = await pilot.runSweep([{
        feedId, inbox,
        read(request, maxBytes, signal) {
          return new Promise(resolve => signal.addEventListener('abort', () => {
            fired = true;
            resolve(new TextEncoder().encode(JSON.stringify(page)));
          }, { once: true }));
        },
      }], { now: () => 0, limits: { ms: 8 } });
      return { fired, state: result.progress[0].state, stop: result.stop, used: result.used };
    } finally { await inbox.close(); }
  });
  assert.ok(aborted.fired);
  assert.equal(aborted.state, 'timeout');
  assert.equal(aborted.stop, 'ms');
  assert.equal(aborted.used.bytes, 0);
  assert.equal(aborted.used.items, 0);
  assert.deepEqual(await persisted('cancelled'), [0, 0, 0]);
  assert.deepEqual(unexpected, []);
  console.log('PASS three IndexedDB feeds, four wakes, 18 single turns, abort and reload, zero external requests.');
} finally {
  await browser.close();
}
