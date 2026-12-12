/** Run after build:chrome. A disposable extension profile supplies a synthetic
 * origin-private file in place of the OS dialog. All other controls are real. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { revisionOf } from '../../src/shared/discovery/protocol.ts';

const channelId = 'UC' + 'a'.repeat(22), observedAt = '2026-12-10T00:00:00.000Z';
const row = { itemId: 'cmPilot0001', feedId: 'youtube:' + channelId, publisherId: channelId,
  title: 'Paper harbor', canonicalUrl: 'https://www.youtube.com/watch?v=cmPilot0001',
  seq: 1, generation: 1, kind: 'video', description: null, publishedAt: observedAt, observedAt };
const snapshot = JSON.stringify({ schema: 'chaptermind.channel.v1', channelId, observedAt,
  events: [{ ...row, revision: await revisionOf(row) }] });

const dist = resolve('dist');
const profile = mkdtempSync(join(tmpdir(), 'channel-focus-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: false, viewport: { width: 320, height: 480 },
  args: ['--headless=new', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--disable-extensions-except=' + dist, '--load-extension=' + dist],
});
try {
  const requests = [];
  await context.route('**/*', route => {
    if (route.request().url().startsWith('chrome-extension:')) return route.continue();
    requests.push(route.request().url());
    return route.abort();
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(worker.url().replace('background.js', 'studio.html#discovery'));
  const root = page.locator('#discovery-root');
  const press = name => root.getByRole('button', { name, exact: true }).press('Enter');
  const idle = async () => {
    await page.waitForFunction(() => document.querySelector('.channel-actions')?.inert === false);
  };
  async function focused(label) {
    await idle();
    const actual = await page.evaluate(() => {
      const node = document.activeElement;
      const rect = node.getBoundingClientRect();
      return [node.tagName === 'BUTTON' ? node.textContent : node.tagName,
        node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none',
        rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === node];
    });
    assert.deepEqual(actual, [label, true, true]);
  }
  await idle();
  await page.evaluate(async data => {
    const file = await (await navigator.storage.getDirectory()).getFileHandle('fixture.json', { create: true });
    const output = await file.createWritable();
    await output.write(data);
    await output.close();
    window.showOpenFilePicker = async () => [file];
  }, snapshot);
  await press('Follow file');
  await root.getByRole('article').waitFor();
  await focused('Follow file');
  await press('Check now');
  await focused('Check now');
  await press('Useful');
  await focused('Undo last decision');
  await press('Already known');
  await focused('Undo last decision');
  await press('Undo last decision');
  await focused('Undo last decision');
  await press('Undo last decision');
  await focused('Useful');
  const radar = page.locator('[data-view="radar"]');
  const peer = await context.newPage();
  await peer.goto(page.url());
  const disconnect = peer.getByRole('button', { name: 'Disconnect', exact: true });
  await disconnect.waitFor();
  await page.bringToFront();
  for (const name of ['Check now', 'Disconnect', 'Radar']) {
    await disconnect.waitFor();
    const target = name === 'Radar' ? radar : root.getByRole('button', { name, exact: true });
    await target.focus();
    await disconnect.evaluate(node => node.click());
    await root.getByRole('button', { name: 'Check now' }).waitFor({ state: 'hidden' });
    await idle();
    if (name === 'Radar') assert(await radar.evaluate(node => node === document.activeElement));
    else await focused('Follow file');
    await press('Follow file');
    await focused('Follow file');
  }
  await peer.close();
  await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('fixture.json'));
  await press('Check now');
  await root.locator('.channel-link-status').filter({ hasText: 'paused' }).waitFor();
  await focused('Check now');

  // A peer refresh replaces the cards. Retain the same action when it had
  // focus, and leave the navigation alone if the user moved there.
  for (const target of [root.getByRole('button', { name: 'Already known' }), radar]) {
    await target.focus();
    await root.getByRole('article').evaluate(card => new Promise(done => {
      const observer = new MutationObserver(() => {
        if (card.isConnected) return;
        observer.disconnect();
        done();
      });
      observer.observe(card.parentNode, { childList: true });
      const peer = new BroadcastChannel('chaptermind:discovery');
      peer.postMessage('refresh');
      peer.close();
    }));
    assert(await target.evaluate(node => node === document.activeElement));
  }

  // Hold a real file check, then move focus or leave the view before it finishes.
  for (const leave of [false, true]) {
    await page.evaluate(() => new Promise(ready => {
      void navigator.locks.request('cm.discovery.check-file.v1', () =>
        new Promise(release => { window.release = release; ready(); }));
    }));
    await press('Check now');
    await page.waitForFunction(() => document.querySelector('.channel-actions').inert);
    await radar.focus();
    if (leave) await radar.press('Enter');
    await page.evaluate(async () => {
      window.release();
      await navigator.locks.request('cm.discovery.check-file.v1', () => {});
    });
    if (!leave) await idle();
    else await page.locator('#radar-live [role=status]').first().waitFor();
    assert(await radar.evaluate(node => node === document.activeElement));
    if (leave) assert.equal(await root.locator('button').count(), 0);
  }
  await page.locator('[data-view="discovery"]').press('Enter');
  await root.getByRole('article').waitFor();
  await press('Disconnect');
  await focused('Follow file');
  assert.deepEqual(requests, []);
  console.log('PASS Discovery focus at 320 × 480, file recovery, decisions, interruption and navigation');
} finally {
  await context.close();
  rmSync(profile, { recursive: true, force: true });
}
