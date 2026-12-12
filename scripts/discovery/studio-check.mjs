/** Rehearse a real SQLite → Chromium handoff and review the standalone Studio surface. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';
import { openCollector } from './collector.mjs';
import { checkComparison } from './comparison-check.mjs';
import { checkInvestigation } from './investigation-check.mjs';
import { checkExploration } from './exploration-check.mjs';
import { preview } from './preview.mjs';

const day = 86400000;
let now = Date.parse('2026-12-11T00:00:00Z');
const directory = mkdtempSync(join(tmpdir(), 'cm-studio-test-'));
const path = join(directory, 'simulation.sqlite');
const grant = installationId => ({ installationId, grantId: 'fixture-read' });
const app = await preview();
const browser = await chromium.launch({ args: ['--disable-background-networking'] });
let sql = openCollector(path, { now: () => now });
const external = [];
const errors = [];
try {
  const bundle = buildSync({
    stdin: {
      contents: "export { DiscoveryInbox } from './inbox'; export { buildBrief } from './brief';",
      resolveDir: new URL('../../src/shared/discovery/', import.meta.url).pathname,
    },
    bundle: true, write: false, format: 'iife', globalName: 'replay',
  }).outputFiles[0].text;
  async function profile() {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(app.url).origin) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', err => errors.push(err.message));
    return page;
  }
  async function reader(installation) {
    const page = await profile();
    sql.grant(grant(installation), now + 90 * day);
    await page.exposeFunction('readPage', req => sql.page(grant(installation), req));
    // Bundle runs on a private browser origin with no server dispatch for evidence.
    await page.route('**/reader', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await page.goto(app.url + 'reader');
    await page.addScriptTag({ content: bundle });
    await page.context().setOffline(true);
    await page.evaluate(id => { window.inbox = new replay.DiscoveryInbox(id, 'lab'); }, installation);
    return async (options = {}) => page.evaluate(async ({ options, now }) => {
      const state = await inbox.pull(readPage, options);
      const brief = replay.buildBrief({ ...state, spaceId: 'dev', watchId: 'lab', feedback: [],
        topicsCare: ['transcription'], topicsIgnore: [], now, requestedStart: 1 });
      return { next: state.cursor, through: state.through, seq: state.events.map(e => e.seq),
        coverage: brief.coverage, pending: brief.pending, leads: brief.ranked.map(s => s.lead.itemId) };
    }, { options, now });
  }
  const pc = await reader('first');
  const vps = await reader('second');
  const video = { itemId: 'cmPilot0001', publisherId: 'lab', kind: 'video', title: 'Clip transcription',
    canonicalUrl: 'https://example.org/short-clip' };
  const poll = row => sql.poll({ status: 200, body: JSON.stringify([row]) });
  poll(video);
  now += day / 4;
  poll(video);
  now += day / 4;
  poll({ ...video, title: 'Correction about transcription' });
  assert.equal((await pc({ limit: 1, maxPages: 1 })).through, 2);
  now += day / 4;
  poll(video);
  sql.close();
  sql = openCollector(path, { now: () => now });
  await assert.rejects(pc({ failBeforeCommit: true }), /Injected failure/);
  const oldBound = await pc();
  assert.deepEqual([oldBound.next, oldBound.pending, oldBound.coverage], [2, 1, 'Incomplete']);
  assert.deepEqual((await pc()).seq, [1, 2, 3]);
  now += day / 4;
  poll({ ...video, itemId: 'cmPilot0002', title: 'Lecture transcription', canonicalUrl: 'https://example.org/lecture' });
  assert.equal((await pc()).next, 4);
  now += 30 * day;
  assert.equal(sql.compact(), 4);
  const old = await pc(), fresh = await vps();
  assert.deepEqual(old.leads, ['cmPilot0002']);
  assert.deepEqual(fresh.leads, old.leads);
  assert.equal(fresh.coverage, 'Incomplete');
  assert.deepEqual(fresh.seq, [4]);
  poll({ ...video, title: 'New transcription benchmark' });
  assert.deepEqual((await pc()).leads, (await vps()).leads);
  assert.equal((await pc()).leads.length, 2);
  console.log('PASS SQLite → two offline browser profiles, restart, rollback, bound, compaction and reappearance');

  const page = await profile();
  const act = name => page.locator(`[data-morning="${name}"]`).first();
  const cards = page.locator('.morning-story');
  const ready = async count => {
    await page.locator('#morning-root [aria-busy="true"]').waitFor({ state: 'detached' });
    await page.waitForFunction(n => document.querySelectorAll('.morning-story').length === n, count);
  };
  await page.goto(app.url);
  await ready(2);
  assert.match(await cards.first().innerText(), /Short clip/);
  await act('sort').press('Enter');
  assert.match(await cards.first().innerText(), /Full lecture/);
  await act('known').click();
  await ready(1);
  await act('review').click();
  await page.getByText('Reviewed', { exact: true }).waitFor();
  await page.reload();
  await ready(1);
  assert.ok(await act('review').isDisabled());
  await page.selectOption('#space', 'finance');
  await ready(2);
  assert.ok(await act('undo').isDisabled());
  await page.selectOption('#space', 'dev');
  await ready(1);
  await act('undo').click();
  await ready(2);
  assert.ok(await act('review').isEnabled());
  assert.match(await page.locator('.morning-body').innerText(), /Decisions changed/);
  const observer = await page.context().newPage();
  await observer.goto(app.url);
  await observer.locator('.morning-story').nth(1).waitFor();
  const stale = await page.context().newPage();
  // Simulate a suspended tab that missed the invalidation.
  await stale.addInitScript(() => { window.BroadcastChannel = class { postMessage() {} close() {} }; });
  await stale.goto(app.url);
  await stale.locator('.morning-story').nth(1).waitFor();
  await act('mute').click();
  await act('confirm').click();
  await ready(0);
  await observer.getByText(/No visible leads. Undo/).waitFor({ timeout: 5000 });
  await observer.close();
  await stale.locator('[data-morning="known"]').first().click();
  await stale.locator('[data-morning="retry"]').waitFor({ timeout: 5000 });
  assert.ok(await stale.locator('[data-morning="undo"]').isDisabled());
  await stale.close();
  await page.reload();
  await ready(0);
  await act('undo').press('Enter');
  await ready(2);
  await act('review').click();
  await page.getByText('Reviewed', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 840 });
  await page.click('#theme');
  assert.ok(await page.locator('.page-scroll').evaluate(e => e.scrollWidth <= e.clientWidth));
  await act('step').click();
  await page.getByText('1 / 4', { exact: true }).waitFor();
  await act('crash').press('Enter');
  await page.locator('.morning-note').filter({ hasText: 'Rolled back' }).waitFor();
  await page.reload();
  await page.getByText('1 / 4', { exact: true }).waitFor();
  await act('catchup').click();
  await page.locator('[data-morning="step"]:disabled').waitFor();
  await act('reset').click();
  await page.getByText('0 / 4', { exact: true }).waitFor();
  assert.ok(await act('review').isDisabled());
  await checkComparison(await profile(), app.url);
  await checkInvestigation(await profile(), app.url, profile);
  await checkExploration(await profile(), app.url);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS review, two orders, stale tab, reload, undo, mute, Space switch, mobile, crash and reset. Zero external requests.');
} finally {
  await browser.close();
  app.close();
  sql.close();
  rmSync(directory, { recursive: true, force: true });
}
