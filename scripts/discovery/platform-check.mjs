/** Real loopback requests and separate Chromium processes. No test bridge into Studio. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { platform } from './platform.mjs';

let app = await platform();
const { root, id, url } = app;
const port = Number(new URL(url).port);
const profile = mkdtempSync(join(tmpdir(), 'cm119-browser-'));
const errors = [], requests = [];
let context, page, interrupt = false;
const find = key => page.locator(`[data-local="${key}"]`);
const press = key => find(key).first().press('Enter');
const shows = async (key, text) => {
  await page.waitForFunction(([key, text]) => document.querySelector(`[data-local="${key}"]`)?.textContent.includes(text),
    [key, text]);
};
const titles = () => page.locator('[data-local=card] h3').allTextContents();

async function open() {
  context = await chromium.launchPersistentContext(profile, {
    serviceWorkers: 'block', args: ['--disable-background-networking', '--no-proxy-server'], viewport: { width: 390, height: 844 },
  });
  context.setDefaultTimeout(7500);
  await context.route('**/*', route => {
    const req = route.request();
    const target = new URL(req.url());
    if (target.origin !== new URL(url).origin || req.method() !== 'GET' || req.postData() !== null) {
      errors.push('Unexpected request');
      return route.abort();
    }
    if (target.pathname === '/v1/feeds/lab/events') {
      const cursor = Object.fromEntries(target.searchParams);
      requests.push(cursor);
      if (interrupt && cursor.after === '3') {
        interrupt = false;
        return route.fulfill({ status: 503 });
      }
    } else if (!['/', '/studio.css', '/morning.js'].includes(target.pathname)) errors.push('Unexpected route');
    return route.continue();
  });
  page = context.pages()[0];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url);
}

// The local route is read-only and never accepts a caller-selected feed or extra fields.
async function status(query, headers = {}, method = 'GET') {
  return new Promise((ok, fail) => {
    request({ hostname: '127.0.0.1', port, path: '/v1/feeds/lab/events?' + query, method,
      headers: { 'Sec-Fetch-Site': 'same-origin', 'X-CM-Run': id, ...headers } }, response => {
      response.resume();
      ok(response.statusCode);
    }).on('error', fail).end();
  });
}

try {
  const valid = 'bootstrap=true&limit=2';
  assert.equal(await status(valid, { 'Sec-Fetch-Site': 'cross-site' }), 403);
  assert.equal(await status(valid, { 'X-CM-Run': 'other' }), 403);
  assert.equal(await status(valid, {}, 'POST'), 404);
  assert.equal(await status(valid + '&feedId=other'), 400);
  assert.equal(await status(valid + '&limit=1'), 400);
  assert.equal(await status('generation=8&after=0&limit=1'), 409);
  await open();
  await shows('cutoff', 'Morning 1');
  assert.equal(app.state().lastSeq, 1);
  assert.deepEqual(requests, [{ limit: '50', bootstrap: 'true' }]);
  const [clip] = await titles();
  assert.match(clip, /^Short clip/);
  await press('review');
  await shows('saved', clip);
  await press('known');
  await shows('cutoff', '1 hidden');
  assert.deepEqual(await titles(), []);
  await context.close();
  await app.close();

  // Resume the same on-disk schedule and let the next morning run with no browser connected.
  app = await platform({ port, resume: id, intervalMs: 30 });
  for (let i = 0; i < 100 && app.state().checkpointVersion < 5; i++) await wait(20);
  assert.equal(app.state().checkpointVersion, 5);
  assert.equal(app.state().lastSeq, 4);
  await app.close();
  app = await platform({ port, resume: id });
  assert.equal(app.state().lastSeq, 4);

  interrupt = true;
  await open();
  await shows('status', 'Coverage unavailable');
  await shows('saved', clip);
  assert.equal(await find('known').count(), 0);
  assert.deepEqual(requests.slice(1), [
    { limit: '50', after: '1', generation: '7' },
    { limit: '50', after: '3', generation: '7', through: '4' },
  ]);
  await context.close();
  await open();
  await shows('cutoff', 'Morning 2');
  assert.deepEqual(requests[3], requests[2], 'Restart skipped the pinned continuation');
  await shows('cutoff', '1 hidden');
  await shows('saved', clip);
  const [lecture] = await titles();
  assert.match(lecture, /^Full lecture/);
  assert.deepEqual(await titles(), [lecture]);
  assert.ok(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));

  await page.selectOption('#space', 'finance');
  await shows('cutoff', 'Morning 2');
  assert.deepEqual(await titles(), [clip, lecture]);
  assert.equal(await find('saved').textContent(), '');
  assert.equal(await find('undo').isDisabled(), true);
  await page.selectOption('#space', 'dev');
  await shows('cutoff', '1 hidden');
  await press('undo');
  await shows('cutoff', '0 hidden');
  assert.deepEqual(await titles(), [clip, lecture]);
  await press('refresh');
  await shows('status', 'Imported 0 new events');
  assert.deepEqual(await titles(), [clip, lecture]);
  assert.equal(app.state().checkpointVersion, 5);
  for (const cursor of requests) {
    assert.ok(Object.keys(cursor).every(k => ['bootstrap', 'limit', 'after', 'generation', 'through'].includes(k)));
    assert.ok(Object.values(cursor).every(v => /^(true|[0-9]+)$/.test(v)));
  }
  assert.deepEqual(errors, []);
  console.log('PASS local schedule → SQLite → HTTP → Chromium IndexedDB → Studio. Two restarts, interrupted page, saved review, scoped feedback and undo. Zero external requests.');
} finally {
  await context?.close();
  await app.close();
  rmSync(profile, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
