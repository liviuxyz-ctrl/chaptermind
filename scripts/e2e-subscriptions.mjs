import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const space = { id: 'test-subscriptions', name: 'Engineering', color: '#10b981', mode: 'full' };
const key = 'chaptermind_subscriptions_v1:' + space.id;

// Synthetic Library material only. This exercises the built MV3 page, storage and background handlers.
function fixtures() {
  const now = Date.now();
  const items = [
    ['Signal Lab', 'How coding agents recover from failed builds'],
    ['Field Notes', 'Reviewing the pull request an agent wrote'],
    ['Studio Talks', 'Designing an API for a growing team'],
    ['Field Notes', 'Better feedback loops for coding agents'],
    ['Signal Lab', 'Small databases for offline apps'],
    ['The Build Log', 'How we test a release candidate'],
    ['Signal Lab', 'A different Space has coding agents too'],
  ];
  return items.map(([channelName, title], i) => {
    const videoId = 'subsVideo0' + i;
    const savedAt = now - (i + 1) * 86400000;
    return {
      videoId,
      url: 'https://www.youtube.com/watch?v=' + videoId,
      title,
      channelName,
      channelUrl: 'https://www.youtube.com/@' + channelName.replaceAll(' ', ''),
      spaceId: i === 6 ? 'finance' : space.id,
      durationSec: 840 + i * 57,
      savedAt,
      updatedAt: savedAt,
      aiProviderUsed: 'fixture',
      tldr: i
        ? 'A practical walkthrough with examples from the team’s latest release.'
        : 'When a build fails, reproduce the error before changing any code. Run the smallest failing test again after each change, then run the full suite before asking for review.',
      chapters: [
        { id: 'one', title: 'Reading the failure report', startTime: 0, endTime: 150, source: 'ai' },
        { id: 'two', title: 'Isolating the root cause', startTime: 150, endTime: 610, source: 'ai' },
        { id: 'three', title: 'Preparing the review', startTime: 610, endTime: 840, source: 'ai' },
      ],
      aiSponsors: [],
      sponsorBlockCount: 0,
      sponsorTimeStrippedSec: 0,
      keyTakeaways: [{ text: 'Keep one regression test for each failure.', timestampSec: 205 }],
      entities: [],
      tags: [],
      cleanedTranscript: [
        { startSec: 0, durationSec: 5, text: 'Let’s start with the build.' },
        {
          startSec: 240,
          durationSec: 10,
          text: i ? 'The next step.' : 'The canary test caught a missing fixture.',
        },
      ],
      ...(i === 0
        ? {
            watchedSec: 245,
            watchedPercent: 29,
            watchStatus: 'unwatched',
            knowledgeCards: [
              {
                id: 'rule',
                kind: 't1',
                title: 'Start small',
                body: 'Reproduce first.',
                code: 'npm test',
                ts: '02:05',
              },
            ],
            frameArtifacts: [
              {
                id: 'frame',
                kind: 'diagram',
                timeSec: 308,
                text: 'Build → Test → Review',
                summary: 'Delivery flow',
                createdAt: now,
              },
            ],
            myTake: 'Try this on our next release.',
          }
        : {}),
      ...(i === 1 ? { watchStatus: 'watched', watchedPercent: 100 } : {}),
      ...(i === 2 ? { watchStatus: 'want' } : {}),
    };
  });
}

export async function testStudioSubscriptions({ context, extensionId, panel, shot }) {
  const send = (msg) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const initial = await send({ type: 'SPACES_GET' });
  const entries = fixtures();
  const studio = await context.newPage();
  const errors = [];
  studio.on('pageerror', (e) => errors.push(e.message));
  studio.setDefaultTimeout(6000);
  const f = (sel) => studio.locator(sel);
  const action = (name, parent = '#view-subscriptions') =>
    f(`${parent} [data-act="${name}"]`).first().click();
  const tab = (name) => f(`[data-tab="${name}"]`).click();
  const modal = '#studio-sub-modal';
  const save = async () => {
    await f(modal + ' button[type=submit]').click();
    await f(modal).waitFor({ state: 'detached' });
  };
  const selectChannel = (name) => f('.sub-select').filter({ hasText: name }).first().click();
  const count = async (n) => assert.equal(await f('#s-videos article').count(), n);
  const first = '#s-videos article[data-id="subsVideo00"]';
  const stored = () => studio.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
  const waitForToast = () =>
    studio.waitForFunction(() => getComputedStyle(document.getElementById('toast')).opacity === '0');
  const fits = async () => {
    const overflow = await studio.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          '#view-subscriptions .reader, #view-subscriptions .reader-top, #s-videos, #s-channels, .s-controls'
        )
      )
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.id || el.className)
    );
    assert.deepEqual(overflow, [], 'Studio subscription columns should fit the viewport');
  };
  try {
    assert.ok(
      (await send({ type: 'SPACES_SAVE', spaces: [...initial.spaces, space], activeSpaceId: space.id })).ok
    );
    assert.ok((await send({ type: 'KB_IMPORT_BULK', entries })).ok);
    await studio.setViewportSize({ width: 1502, height: 943 });
    await studio.goto(`chrome-extension://${extensionId}/studio.html#subscriptions`);
    await f(first).waitFor();
    await count(6);
    assert.equal(await f('#nc-subscriptions').innerText(), '0');
    assert.equal(await stored(), undefined);
    await fits();
    assert.equal(
      await f('.sub-select')
        .first()
        .evaluate((el) => getComputedStyle(el).display),
      'flex'
    );
    await action('add-channel');
    assert.match(await f('#r-source').inputValue(), /@fieldnotes/);
    await studio.keyboard.press('Escape');
    await f(modal).waitFor({ state: 'detached' });
    await shot(studio, 'subscriptions-library.png');
    await selectChannel('Signal Lab');
    await count(2);
    await action('follow');
    await f('#r-topics').fill('builds, infrastructure');
    assert.match(await f('#r-results').innerText(), /1 saved video/);
    await shot(studio, 'subscriptions-editor.png');
    await save();
    await count(1);
    await action('new');
    await f('#r-topics').fill('agent');
    await save();
    await count(3);
    await action('new');
    await f('#r-topics').fill('AGENT');
    await f(modal + ' button[type=submit]').click();
    assert.match(await f('.s-error').innerText(), /already/);
    await studio.keyboard.press('Escape');
    await f(modal).waitFor({ state: 'detached' });
    await studio.reload();
    await f(first).waitFor();
    await count(3);
    assert.equal(await f('#nc-subscriptions').innerText(), '2');
    assert.match(await f(first + ' .s-open').getAttribute('href'), /subsVideo00&t=245s$/);
    const progress = await send({
      type: 'KB_UPDATE_WATCH_PROGRESS',
      videoId: 'subsVideo00',
      currentTimeSec: 285,
      durationSec: 840,
    });
    assert.ok(progress.changed);
    await studio.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await f(first + ' a[href$="t=285s"]').waitFor();
    await f(first + ' .sv-last').click();
    assert.match(await f(first + ' .sv-here').innerText(), /Isolating/);
    await f(first + ' [data-section=cards]').click();
    assert.equal(await f(first + ' .sv-line b').innerText(), 'Start small');
    await f(first + ' [data-section=visuals]').click();
    assert.match(await f(first + ' .sv-line').innerText(), /Delivery flow/);
    await f('#sv-query').fill('"canary test"');
    await count(1);
    assert.equal(await f('.sv-cue mark').innerText(), 'canary test');
    await action('brief', first);
    await f('#reader-follow').waitFor();
    assert.equal((await f('#reader-follow').innerText()).trim(), 'Following');
    await f('#reader-follow').click();
    assert.match(await f('#r-source').inputValue(), /@signallab/);
    await studio.keyboard.press('Escape');
    await f(modal).waitFor({ state: 'detached' });
    await action('brief', first);
    await f('#return-feed').click();
    assert.equal(await f('[data-transcript]').inputValue(), 'canary test');
    await action('clear-find');
    await f('#sv-kind').selectOption('myTake');
    await count(1);
    await f('#sv-kind').selectOption('all');
    await f('#sv-query').fill('https://youtu.be/subsVideo04');
    await count(1);
    await action('clear-find');

    await tab('lists');
    await action('newlist');
    await f('#s-list-name').fill('Weekend reading');
    await save();
    const bookmark = async (name) => {
      const row = f('.sub-item').filter({ hasText: name }).first();
      await row.locator('[data-act=save]').click();
      await row.locator('[aria-pressed=true].picked').waitFor();
    };
    await bookmark('Field Notes');
    await bookmark('Studio Talks');
    await tab('lists');
    await count(3);
    const download = studio.waitForEvent('download');
    await action('export');
    const links = await fs.readFile(await (await download).path(), 'utf8');
    assert.deepEqual(links.trim().split(/\r?\n/).sort(), [
      'https://www.youtube.com/@fieldnotes',
      'https://www.youtube.com/@studiotalks',
    ]);
    await action('follow-list');
    await save();
    await count(3);
    await tab('library');
    await bookmark('The Build Log');
    await tab('following');
    await count(5);
    await selectChannel('Weekend reading');
    await count(4);
    await action('choose');
    await count(5);
    await action('history');
    const historyFile = (rows) =>
      f('#s-history').setInputFiles({
        name: 'watch-history.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(rows)),
      });
    await historyFile([0, 1, 3, 6].map((i) => ({ titleUrl: entries[i].url, title: 'irrelevant' })));
    await f('#s-history-result').filter({ hasText: '3 saved videos matched' }).waitFor();
    await save();
    const value = await stored();
    assert.deepEqual(value.history.sort(), ['subsVideo00', 'subsVideo01', 'subsVideo03']);
    assert.doesNotMatch(JSON.stringify(value), /irrelevant|canary test/);
    assert.equal(await f('#s-videos .is-played').count(), 1);
    assert.equal(await f('#s-videos .is-progress').count(), 1);
    await waitForToast();
    await fits();
    await shot(studio, 'subscriptions-feed.png');
    await f('select[data-set="subsVideo03"]').selectOption('watched');
    await f('.is-watched[data-id="subsVideo03"]').waitFor();
    await action('history');
    await action('clear-import', modal);
    await f(modal).waitFor({ state: 'detached' });
    assert.deepEqual((await stored()).history, []);
    await f('[data-space-id=finance]').click();
    await f('#s-videos [data-id="subsVideo06"]').waitFor();
    assert.equal(await f('#nc-subscriptions').innerText(), '0');
    assert.equal(await f(first).count(), 0);
    await f('[data-space-id="test-subscriptions"]').click();
    await f(first).waitFor();
    await count(5);
    assert.equal(await f('.is-watched[data-id="subsVideo03"]').count(), 1);
    await f('#theme-toggle-btn').click();
    await waitForToast();
    await shot(studio, 'subscriptions-light.png');
    await f('#theme-toggle-btn').click();
    await studio.setViewportSize({ width: 390, height: 844 });
    await fits();
    await shot(studio, 'subscriptions-mobile.png');
    await action('mobile', '.s-actions');
    await fits();
    await selectChannel('Signal Lab');
    await count(1);
    await action('brief', first);
    await f('#return-feed').click();
    await action('edit', '.s-actions');
    await action('remove', modal);
    await f(modal).waitFor({ state: 'detached' });
    assert.equal((await stored()).rules.length, 2);
    await studio.setViewportSize({ width: 1366, height: 900 });
    await action('new');
    await f('#r-source').selectOption('__other');
    await f('#r-handle').fill('https://youtube.com.invalid/@channel');
    await f(modal + ' button[type=submit]').click();
    assert.match(await f('.s-error').innerText(), /@handle/);
    await f('#r-handle').fill('@AnotherChannel');

    // Another tab saves a follow while this dialog is still based on the old revision.
    const other = await context.newPage();
    try {
      await other.goto(`chrome-extension://${extensionId}/studio.html#subscriptions`);
      await other.locator('#view-subscriptions [data-act="new"]').click({ timeout: 6000 });
      await other.fill('#r-topics', 'offline apps');
      await other.click(modal + ' button[type=submit]');
      await other.locator(modal).waitFor({ state: 'detached', timeout: 6000 });
    } finally {
      await other.close();
    }
    await f(modal + ' button[type=submit]').click();
    await f('.s-error').filter({ hasText: 'another tab' }).waitFor();
    assert.equal((await stored()).rules.at(-1).terms, 'offline apps');
    await studio.keyboard.press('Escape');
    await f(modal).waitFor({ state: 'detached' });
    await selectChannel('offline apps');
    await count(1);
    assert.deepEqual(errors, []);
  } catch (e) {
    await shot(studio, 'subscriptions-failure.png').catch(() => {});
    if (errors.length) console.error(errors);
    throw e;
  } finally {
    await studio.close().catch(() => {});
    for (const e of entries) await send({ type: 'KB_DELETE', videoId: e.videoId });
    await panel.evaluate((k) => chrome.storage.local.remove(k), key);
    await send({ type: 'SPACES_SAVE', spaces: initial.spaces, activeSpaceId: initial.activeSpaceId });
  }
}
