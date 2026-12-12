/** CM-112 AC8. Node 24, local Chromium, private synthetic profiles only. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { openOwner, openPhone } from './capture.mjs';
import { openCollector } from './collector.mjs';
import { installationVault, origin } from './inventory-installation.mjs';

const bundle = await build({
  stdin: {
    contents: `export { DiscoveryInbox } from './inbox';
      export { openJournal, updateJournal } from './journal';
      export { buildBrief } from './brief';`,
    resolveDir: new URL('../../src/shared/discovery/', import.meta.url).pathname,
  },
  bundle: true, write: false, format: 'iife', globalName: 'pilot',
});
const day = 86400_000;
let clock = Date.parse('2026-10-01T08:00:00Z');
const now = () => clock;
const feed = openCollector(':memory:', { now });
const vault = installationVault();
const browser = await chromium.launch({ args: ['--disable-background-networking'] });
const unexpected = [];
const root = mkdtempSync(join(tmpdir(), 'cm109-'));
const devices = [];
const clip = 'https://example.org/short-clip';
const lecture = 'https://example.org/full-lecture';

function poll(suffix) {
  feed.poll({ status: 200, body: JSON.stringify([
    { itemId: 'cmPilot0001', canonicalUrl: clip, title: 'Robotics clip ' + suffix },
    { itemId: 'cmPilot0002', canonicalUrl: lecture, title: 'Robotics lecture ' + suffix },
  ].map(row => ({ ...row, publisherId: 'lab', kind: 'video' }))) });
}

async function profile(label, restoreState) {
  const device = openPhone(root, label, now);
  devices.push(device);
  const grant = { installationId: device.id, grantId: randomUUID() };
  const requests = [];
  const context = await browser.newContext({ serviceWorkers: 'block', storageState: restoreState?.(device.id) });
  await context.route('**/*', route => {
    const req = route.request();
    if (req.url() === origin + '/' && req.isNavigationRequest()) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline restore</title>' });
    }
    unexpected.push(req.url());
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(origin);
  await context.setOffline(true);
  await page.clock.setFixedTime(new Date(clock));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.exposeFunction('readFeed', request => {
    requests.push(request);
    return feed.page(grant, request);
  });
  const initial = await page.evaluate(async installation => {
    window.inbox = new pilot.DiscoveryInbox(installation, 'lab');
    return inbox.snapshot();
  }, device.id);
  assert.equal(initial.cursor, 0);
  assert.equal(initial.events.length, 0);
  return { page, context, grant, device, requests, importId: initial.importId };
}

async function review(source, undo) {
  feed.grant(source.grant, clock + 60 * day);
  return source.page.evaluate(async ({ now, undo }) => {
    const { events, page, floor, cursor } = await inbox.pull(readFeed);
    const input = {
      spaceId: 'lab', watchId: 'morning', topicsCare: ['robotics'], topicsIgnore: [],
      now, events, page, floor, cursor, feedback: [],
    };
    let journal = await pilot.openJournal(input);
    const { feedId, itemId, revision } = events.findLast(event => event.itemId === 'cmPilot0001');
    const subject = { spaceId: input.spaceId, watchId: input.watchId, feedId, itemId, revision };
    const ids = pilot.buildBrief(input).ranked.map(story => story.id);
    journal = await pilot.updateJournal(journal, { action: 'seen', order: 'priority', ids });
    journal = await pilot.updateJournal(journal, { ...subject, action: 'mute', id: 'action-1' });
    if (undo) journal = await pilot.updateJournal(journal, {
      ...subject, action: 'undo', id: 'action-2', targetId: 'action-1',
    });
    return journal;
  }, { now: clock, undo });
}

async function backup(source, pending) {
  const snapshot = vault.seal(source.device.id, await source.context.storageState({ indexedDB: true }), pending);
  feed.revoke(source.grant);
  await source.context.close();
  return snapshot;
}

async function restore(source, snapshot, label, journal) {
  const restored = await profile(label, id => vault.restore(source.device.id, snapshot, id));
  assert.notEqual(restored.device.id, source.device.id);
  assert.notEqual(restored.importId, source.importId);
  const bootstrap = { feedId: 'lab', bootstrap: true, limit: 50 };
  assert.throws(() => feed.page(source.grant, bootstrap), /invalid_session/);
  await assert.rejects(restored.page.evaluate(() => inbox.pull(readFeed)), /invalid_session/);
  feed.grant(restored.grant, clock + day);
  assert.throws(() => feed.page(restored.grant, {
    feedId: 'lab', generation: journal.input.page.generation, after: journal.input.cursor,
  }), /expired_cursor/);
  // A crash cannot convert the bootstrap into an incremental read.
  await assert.rejects(restored.page.evaluate(() => inbox.pull(readFeed, { failBeforeCommit: true })), /Injected failure/);
  assert.equal(await restored.page.evaluate(async () => (await inbox.snapshot()).cursor), 0);
  const result = await restored.page.evaluate(async ({ input, now }) => {
    const fresh = await inbox.pull(readFeed);
    const prior = await pilot.openJournal(input);
    const brief = pilot.buildBrief({ ...input, ...fresh, now, feedback: prior.feedback });
    return { prior, gap: fresh.page.historyGap, cursor: fresh.cursor,
      seq: fresh.events.map(event => event.seq), coverage: brief.coverage, muted: brief.exclusions.muted };
  }, { input: journal.input, now: clock });
  assert.deepEqual(restored.requests, [bootstrap, bootstrap, bootstrap]);
  assert.deepEqual(result.prior, journal);
  assert.deepEqual(result.gap, [1, 6]);
  assert.deepEqual(result.seq, [7, 8]);
  assert.equal(result.cursor, 8);
  assert.equal(result.coverage, 'Incomplete');
  return { ...restored, muted: result.muted };
}

try {
  const owner = openOwner(root, now);
  devices.push(owner);
  const enroll = device => owner.redeem(owner.invite(device.id, 'phone'), device.id, owner.space);
  poll('A');
  const a = await profile('a');
  const first = await review(a, false);
  const channel = enroll(a.device);
  const capture = a.device.draft(clip);
  a.device.confirm(capture, channel.scope);
  assert.throws(() => a.device.deliver(capture, {
    ...channel, submit(op) { channel.submit(op); throw new Error('Lost receipt'); },
  }), /Lost receipt/);
  const pending = a.device.queued(capture).op;
  // A validly sealed but misidentified operation must not authorize any receipt.
  const mistaken = installationVault();
  const wrong = mistaken.seal(a.device.id, await a.context.storageState({ indexedDB: true }),
    { ...pending, operation: randomUUID() });
  const left = await backup(a, pending);
  owner.revoke(channel.scope.ref);

  clock += 6 * 3600_000;
  poll('B');
  const b = await profile('b');
  const second = await review(b, true);
  const right = await backup(b);
  assert.deepEqual([first.input.cursor, second.input.cursor], [2, 4]);
  assert.notEqual(first.reviewed.reviewedAt, second.reviewed.reviewedAt);
  assert.throws(() => vault.restore(a.device.id, right), /Unverified/);

  clock += 6 * 3600_000;
  poll('C');
  clock += 31 * day;
  poll('D');
  assert.equal(feed.compact(), 7);
  const x = await restore(a, left, 'x', first);
  const y = await restore(b, right, 'y', second);
  assert.notEqual(x.importId, y.importId);
  assert.deepEqual([x.muted, y.muted], [2, 0]);

  const replacement = enroll(x.device);
  assert.throws(() => channel.receipt(pending.operation), /Denied/);
  assert.equal(replacement.receipt(pending.operation), null);
  assert.equal(x.device.pending(), 0);
  assert.throws(() => replacement.submit(pending), /Review required/);
  assert.throws(() => owner.reconcile(replacement.scope, capture, lecture), /Quarantined/);
  const other = enroll(y.device);
  assert.throws(() => vault.reconcile(a.device.id, left, owner, other), /Wrong installation/);
  mistaken.restore(a.device.id, wrong, x.device.id);
  assert.throws(() => mistaken.reconcile(a.device.id, wrong, owner, replacement), /Quarantined/);
  assert.equal(replacement.receipt(pending.operation), null, 'Rejected operation granted receipt access');
  const receipt = vault.reconcile(a.device.id, left, owner, replacement);
  assert.equal(receipt.seq, 1);
  assert.deepEqual(vault.reconcile(a.device.id, left, owner, replacement), receipt);
  assert.deepEqual(replacement.receipt(pending.operation), receipt);
  assert.equal(other.receipt(pending.operation), null);
  assert.deepEqual(owner.counts(), [1, 1, 1]);
  assert.deepEqual(unexpected, []);
  console.log('CM-112 AC8 passed · reviewed 2/4 · muted 2/0 · fresh imports 7–8 · gap 1–6 · one capture/change/receipt');
} finally {
  await browser.close();
  feed.close();
  for (const device of devices) device.close();
  rmSync(root, { force: true, recursive: true });
}
