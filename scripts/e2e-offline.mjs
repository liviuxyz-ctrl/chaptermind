// Offline end-to-end test: loads the built extension into Chromium, serves a
// route-mocked YouTube watch page (no real network), and drives the in-page
// strip and the side panel. Runs on Windows, macOS and Linux (CI uses xvfb).
//
//   npm run build && npm run test:e2e:offline
//
// Screenshots are written to E2E_OUT_DIR (default: <tmp>/chaptermind-e2e-offline).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { enableWebTabFixture, disableWebTabFixture } from './e2e-web-tabs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const outDir = path.resolve(
  process.env.E2E_OUT_DIR || path.join(os.tmpdir(), 'chaptermind-e2e-offline')
);

const VIDEO_ID = 'cmFixture01';
const DURATION_SEC = 600;
const WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;

// ---------------------------------------------------------------- fixtures

/** A silent PCM WAV of DURATION_SEC seconds so <video> has a real, seekable timeline. */
function buildSilentWav() {
  const sampleRate = 8000;
  const dataLen = sampleRate * DURATION_SEC;
  const buf = Buffer.alloc(44 + dataLen, 128); // 8-bit unsigned silence = 128
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28); // byte rate
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  return buf;
}

const TOPICS = [
  'frontier model release notes and benchmark results',
  'coding agents that open pull requests on their own',
  'crypto token prices and blockchain airdrops',
  'reasoning models and how they plan long tasks',
  'developer tools for evaluating language models',
];

/** 120 cues, 5 s each, covering the whole fixture video. */
function buildJson3Transcript() {
  const events = [];
  for (let i = 0; i < DURATION_SEC / 5; i++) {
    const topic = TOPICS[Math.floor((i * 5) / 120) % TOPICS.length];
    events.push({
      tStartMs: i * 5000,
      dDurationMs: 5000,
      segs: [{ utf8: `Segment ${i + 1}: we talk about ${topic} in some detail here.` }],
    });
  }
  return JSON.stringify({ events });
}

function buildWatchHtml() {
  const playerResponse = {
    videoDetails: {
      videoId: VIDEO_ID,
      title: 'Frontier models, coding agents and crypto: weekly roundup',
      author: 'Fixture Channel',
      lengthSeconds: String(DURATION_SEC),
      shortDescription: 'Offline fixture video used by the ChapterMind end-to-end test.',
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=en`,
            languageCode: 'en',
            name: { simpleText: 'English' },
            vssId: '.en',
          },
        ],
      },
    },
  };
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>ChapterMind fixture - YouTube</title>
<style>
  body{margin:0;background:#fff;font-family:Roboto,Arial,sans-serif}
  #player{width:960px;margin:16px auto 0}
  #movie_player{position:relative;width:960px;height:360px;background:#000}
  video{width:100%;height:100%}
  .ytp-progress-bar{position:absolute;left:12px;right:12px;bottom:40px;height:5px;background:#555}
  #below{width:960px;margin:0 auto}
  h1{font-size:20px;margin:12px 0}
</style>
<script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script>
</head>
<body>
<ytd-app>
  <ytd-watch-flexy video-id="${VIDEO_ID}">
    <div id="player">
      <div id="movie_player" class="html5-video-player">
        <video class="html5-main-video" src="https://www.youtube.com/fixture-media.wav" preload="auto" muted></video>
        <div class="ytp-progress-bar"></div>
      </div>
    </div>
    <div id="below">
      <ytd-watch-metadata>
        <h1 class="ytd-watch-metadata"><yt-formatted-string>Frontier models, coding agents and crypto: weekly roundup</yt-formatted-string></h1>
        <div id="owner"><div id="channel-name"><a href="https://www.youtube.com/@fixture">Fixture Channel</a></div></div>
      </ytd-watch-metadata>
    </div>
  </ytd-watch-flexy>
</ytd-app>
<script>
  (function () {
    var player = document.getElementById('movie_player');
    var video = document.querySelector('video');
    player.getPlayerResponse = function () { return ytInitialPlayerResponse; };
    player.getVideoData = function () {
      return { video_id: '${VIDEO_ID}', title: ytInitialPlayerResponse.videoDetails.title, author: 'Fixture Channel' };
    };
    player.getDuration = function () { return ${DURATION_SEC}; };
    player.getCurrentTime = function () { return video.currentTime; };
    player.seekTo = function (sec) { video.currentTime = sec; };
    player.getPlaybackRate = function () { return video.playbackRate; };
    player.setPlaybackRate = function (r) { video.playbackRate = r; };
    player.playVideo = function () { return video.play(); };
    player.pauseVideo = function () { video.pause(); };
  })();
</script>
</body></html>`;
}

async function installRoutes(context) {
  const wav = buildSilentWav();
  const transcript = buildJson3Transcript();
  const html = buildWatchHtml();
  const blocked = [];
  const served = [];

  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.protocol === 'chrome-extension:') return route.continue();
    if (url.hostname === 'www.youtube.com') served.push(url.pathname);

    if (url.hostname === 'www.youtube.com' && url.pathname === '/watch') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/api/timedtext') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: transcript });
    }
    if (url.hostname === 'www.youtube.com' && url.pathname === '/fixture-media.wav') {
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers()['range'] || '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
        return route.fulfill({
          status: 206,
          headers: {
            'content-type': 'audio/wav',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${wav.length}`,
          },
          body: wav.subarray(start, end + 1),
        });
      }
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'audio/wav', 'accept-ranges': 'bytes' },
        body: wav,
      });
    }
    if (url.hostname === 'i.ytimg.com' && url.pathname.startsWith('/vi/')) {
      const svgThumb = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#18202c"/><rect x="24" y="24" width="272" height="132" rx="10" fill="#223047"/><polygon points="146,72 146,108 182,90" fill="#10b981"/></svg>`;
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svgThumb });
    }
    blocked.push(req.url());
    return route.abort('blockedbyclient');
  });
  return { blocked, served };
}

// ---------------------------------------------------------------- browser

function findExecutable() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }
  try {
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch {
    // fall through to manual discovery
  }
  const bases = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean);
  const subs = [
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    const dirs = fs.readdirSync(base).filter((d) => /^chromium-\d+/.test(d)).sort().reverse();
    for (const d of dirs) {
      for (const sub of subs) {
        const candidate = path.join(base, d, sub);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error('No Chromium found. Run: npx playwright-core install chromium');
}

async function launch(headlessNew) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chaptermind-e2e-'));
  const args = [
    `--disable-extensions-except=${distDir}`,
    `--load-extension=${distDir}`,
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    // Nothing may reach the real network: service-worker fetches (SponsorBlock,
    // AI providers) fail fast instead of depending on live services.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
  ];
  if (headlessNew) args.push('--headless=new');
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: findExecutable(),
    headless: false, // --headless=new is passed explicitly so MV3 extensions load
    args,
    viewport: { width: 1366, height: 900 },
  });
  return { context, userDataDir };
}

async function getServiceWorker(context, timeoutMs) {
  const existing = context.serviceWorkers();
  if (existing.length > 0) return existing[0];
  try {
    return await context.waitForEvent('serviceworker', { timeout: timeoutMs });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- helpers

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: String(err?.message || err) });
    console.error(`  FAIL ${name}\n       ${String(err?.stack || err).split('\n').join('\n       ')}`);
  }
}

async function shot(page, name) {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file });
  console.log(`       screenshot: ${file}`);
}

/**
 * Visible interactive controls on the Now tab (buttons, inputs, selects, textareas, links,
 * summaries, role=button / tabindex=0 elements). `aboveChapters` counts those above the first
 * chapter row; `total` includes the per-row chapter controls.
 */
const countNowControls = (page) =>
  page.evaluate(() => {
    const root = document.getElementById('tab-watching');
    const sel =
      'button, input:not([type=hidden]), select, textarea, a[href], summary, [role="button"], [tabindex="0"]';
    const seen = new Set();
    const visible = [];
    for (const el of root.querySelectorAll(sel)) {
      if (seen.has(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden' || el.closest('.hidden')) continue;
      if (el.closest('[hidden]')) continue;
      visible.push({ el, top: r.top + window.scrollY });
    }
    const firstRow = root.querySelector('#chapters-list [data-chapter-id]');
    const rowTop = firstRow ? firstRow.getBoundingClientRect().top + window.scrollY : Infinity;
    return {
      total: visible.length,
      aboveChapters: visible.filter((v) => v.top < rowTop - 1 && !v.el.closest('#chapters-list')).length,
    };
  });

/** Screenshot in a given theme (not persisted), with `selector` scrolled to the middle of the view. */
async function themedShot(page, name, theme, selector) {
  await page.evaluate(
    ({ t, sel }) => {
      document.documentElement.dataset.theme = t;
      if (sel) document.querySelector(sel)?.scrollIntoView({ block: 'center' });
    },
    { t: theme, sel: selector }
  );
  await page.waitForTimeout(400); // let colour transitions finish
  await shot(page, name);
}

const videoTime = (page) => page.evaluate(() => document.querySelector('video')?.currentTime ?? -1);

// ---------------------------------------------------------------- test

async function run() {
  assert.ok(fs.existsSync(path.join(distDir, 'manifest.json')), 'dist/ missing — run npm run build first');
  fs.mkdirSync(outDir, { recursive: true });

  let { context, userDataDir } = await launch(process.env.E2E_HEADED !== '1');
  let sw = await getServiceWorker(context, 8000);
  if (!sw) {
    console.log('Service worker not visible in --headless=new; retrying headed...');
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    ({ context, userDataDir } = await launch(false));
    sw = await getServiceWorker(context, 15000);
  }
  assert.ok(sw, 'MV3 service worker must start');
  const extensionId = new URL(sw.url()).host;
  console.log(`Extension loaded: ${extensionId}`);

  const { served } = await installRoutes(context);
  // Hosts that actually answered (attempts the resolver rule kills never finish).
  const requestedHosts = new Set();
  context.on('requestfinished', (r) => {
    const u = new URL(r.url());
    if (u.protocol === 'http:' || u.protocol === 'https:') requestedHosts.add(u.hostname);
  });
  const pageErrors = { yt: [], panel: [] };
  let yt;
  let panel;
  let ytTabId;

  try {
    // Offline SponsorBlock response for this fixture only. Restore fetch before the network isolation check.
    await sw.evaluate((videoID) => {
      const original = self.fetch;
      self.fetch = async (input, init) => {
        if (String(input).startsWith('https://sponsor.ajay.app/api/skipSegments/')) {
          self.fetch = original;
          return Response.json([{ videoID, segments: [{
            UUID: 'fixture-sponsor', category: 'sponsor', actionType: 'skip', segment: [51, 71],
            description: 'A sponsor break between the release notes and the walkthrough.',
          }] }]);
        }
        return original.call(self, input, init);
      };
    }, VIDEO_ID);
    // ------------------------------------------------------------ YouTube page
    yt = await context.newPage();
    yt.on('pageerror', (e) => pageErrors.yt.push(e.message));
    await yt.goto(WATCH_URL, { waitUntil: 'domcontentloaded' });

    await step('in-page strip and timeline overlay mount on the watch page', async () => {
      await yt.waitForSelector('#chaptermind-inpage-host', { timeout: 20000 });
      await yt.waitForSelector('#chaptermind-timeline-overlay', { state: 'attached', timeout: 20000 });
      const hasShadow = await yt.evaluate(
        () => Boolean(document.getElementById('chaptermind-inpage-host')?.shadowRoot)
      );
      assert.ok(hasShadow, 'strip must render inside a shadow root');
    });

    await step('reload restores the last seek in an unsaved video', async () => {
      await yt.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
      await yt.evaluate(() => { document.querySelector('video').currentTime = 42; });
      await sw.evaluate(async () => {
        for (let i = 0; i < 80; i++) {
          const rows = await chrome.storage.session.get(null);
          if (Object.entries(rows).some(([key, row]) =>
            key.startsWith('cm.playback.') && Math.abs(row.seconds - 42) < 0.5)) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('Missing playback checkpoint');
      });
      await yt.reload({ waitUntil: 'domcontentloaded' });
      await yt.waitForFunction(() => Math.abs(document.querySelector('video')?.currentTime - 42) < 0.5);
      await yt.evaluate(() => { document.querySelector('video').currentTime = 0; });
    });

    // ------------------------------------------------------------ side panel
    panel = await context.newPage();
    await panel.setViewportSize({ width: 400, height: 900 });
    panel.on('pageerror', (e) => pageErrors.panel.push(e.message));
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);

    await step('video toolbar appears on mouse movement and follows the player setting', async () => {
      await panel.click('#tabbtn-settings');
      const mode = panel.locator('#set-player-toolbar');
      assert.ok(await mode.isVisible());
      assert.equal(await mode.inputValue(), 'all');
      assert.equal(await panel.inputValue('#set-toolbar-visibility'), 'movement');
      const host = yt.locator('#chaptermind-fullscreen-rail-host');
      await yt.locator('#movie_player').hover();
      await yt.waitForSelector('#chaptermind-fullscreen-rail-host[data-autohide="false"]', { timeout: 5000 });
      await host.locator('[data-cm-rail-id="speed"]').click({ timeout: 3000 });
      assert.ok(await host.locator('[data-rail-popover="speed"]').isVisible());
      await yt.keyboard.press('Escape');
      await yt.waitForSelector('#chaptermind-fullscreen-rail-host[data-autohide="true"]', { state: 'attached', timeout: 6000 });
      await mode.selectOption('fullscreen');
      await host.waitFor({ state: 'detached', timeout: 5000 });
      await mode.selectOption('all');
      await host.waitFor({ state: 'attached', timeout: 5000 });
      await panel.click('.tab[data-tab="watching"]');
    });

    let state = null;
    await step('transcript is captured from the mocked caption track', async () => {
      for (let i = 0; i < 40; i++) {
        const res = await panel.evaluate(async () => {
          const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
          const tab = tabs[0];
          if (!tab?.id) return null;
          const r = await chrome.tabs.sendMessage(tab.id, { type: 'GET_ACTIVE_VIDEO_STATE' });
          return { tabId: tab.id, state: r?.state ?? null };
        });
        if (res?.state?.meta && res.state.transcriptStatus === 'ready') {
          ytTabId = res.tabId;
          state = res.state;
          break;
        }
        await panel.waitForTimeout(500);
      }
      assert.ok(state, 'video state with a ready transcript was never reported');
      assert.equal(state.meta.videoId, VIDEO_ID);
      assert.equal(state.meta.durationSec, DURATION_SEC);
      assert.equal(state.transcript.length, DURATION_SEC / 5);
      // Fetched from this video's own caption track: accepted, never a mismatch.
      assert.equal(state.transcriptVerification?.ok, true, JSON.stringify(state.transcriptVerification));
      assert.notEqual(state.transcriptVerification?.confidence, 'mismatch');
    });

    await runPanelAndPlaybackChecks({ yt, panel, sw, requestedHosts, context, extensionId });

    await step('no uncaught page errors on the watch page or in the panel', async () => {
      assert.deepEqual(pageErrors.yt, [], 'watch page errors');
      assert.deepEqual(pageErrors.panel, [], 'panel errors');
    });

    await step('pages only talked to the mocked youtube.com; the service worker cannot reach the network', async () => {
      assert.ok(served.includes('/watch') && served.includes('/api/timedtext'), 'fixture routes were used');
      assert.deepEqual(
        [...requestedHosts].filter((h) => h !== 'www.youtube.com' && h !== 'i.ytimg.com'),
        [],
        'a host other than the mocked youtube.com / i.ytimg.com answered'
      );
      // context.route does not see service-worker fetches; the resolver rule must stop them.
      const swFetch = await sw.evaluate(async () => {
        try {
          await fetch('https://sponsor.ajay.app/api/skipSegments?videoID=x', { cache: 'no-store' });
          return 'reached';
        } catch (e) {
          return 'failed';
        }
      });
      assert.equal(swFetch, 'failed', 'service worker reached a real host');
    });

    await step('a worker restart closes capture tabs the previous worker left open', async () => {
      // A silent capture tab that an earlier worker opened and never closed.
      const leftover = await context.newPage();
      await leftover.goto(`${WATCH_URL}&cm_headless=1`, { waitUntil: 'domcontentloaded' });
      // Stop the worker (as Chrome does when idle, or kills it mid-capture), then wake it the way
      // a user would: the side panel asks it for settings.
      const cdp = await context.newCDPSession(yt);
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      await cdp.detach().catch(() => {});
      const reopened = await context.newPage();
      await reopened.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
      for (let i = 0; i < 40 && !leftover.isClosed(); i++) await yt.waitForTimeout(250);
      await reopened.close().catch(() => {});
      assert.ok(leftover.isClosed(), 'the restarted worker left a cm_headless=1 capture tab open');
    });

    // Last: reloading the extension closes the side panel page and the worker.
    await step('an extension reload stops the old content script in an open tab', async () => {
      // While the extension is alive, the page script puts its timeline overlay back when it goes.
      await yt.evaluate(() => document.getElementById('chaptermind-timeline-overlay')?.remove());
      await yt.waitForSelector('#chaptermind-timeline-overlay', { state: 'attached', timeout: 5000 });

      const live = await context.serviceWorkers()[0];
      await (live ?? sw).evaluate(() => chrome.runtime.reload()).catch(() => {});

      // The orphaned script notices within its 1.5 s poll, then no longer reacts to page changes...
      await yt.waitForTimeout(3000);
      await yt.evaluate(() => {
        document.getElementById('chaptermind-timeline-overlay')?.remove();
        document.body.appendChild(document.createElement('div'));
      });
      await yt.waitForTimeout(2500);
      const overlayBack = await yt.evaluate(() => Boolean(document.getElementById('chaptermind-timeline-overlay')));
      assert.equal(overlayBack, false, 'the orphaned content script is still working after the reload');
      // ...and has taken its strip off the page.
      await yt.waitForSelector('#chaptermind-inpage-host', { state: 'detached', timeout: 5000 });
    });
  } finally {
    await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} steps passed. Screenshots: ${outDir}`);
  if (failed.length > 0) process.exit(1);
}

// Scenario checks; kept separate so the launch/fixture plumbing stays readable.
async function runPanelAndPlaybackChecks({ yt, panel, sw, requestedHosts, context, extensionId }) {
  /** The entry the pasted-analysis step saved; reused to seed an unsaved (session) analysis. */
  let pastedEntry = null;
  const selectedTab = () =>
    panel.$eval('.tab[aria-selected="true"]', (el) => el.getAttribute('data-tab'));
  const seekFromPanel = (seconds) =>
    panel.evaluate(async (sec) => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      await chrome.tabs.sendMessage(tab.id, { type: 'SEEK_TO', seconds: sec });
    }, seconds);
  const tick = () =>
    yt.evaluate(() => document.querySelector('video')?.dispatchEvent(new Event('timeupdate')));
  const trashCount = async () =>
    Number(/\((\d+)\)/.exec((await panel.textContent('#kb-trash-tab-btn')) ?? '')?.[1] ?? -1);
  /** Console errors and uncaught errors of the panel page (it keeps its listeners across reloads). */
  const panelProblems = [];
  panel.on('console', (m) => {
    if (m.type() === 'error') panelProblems.push(`console: ${m.text()}`);
  });
  panel.on('pageerror', (e) => panelProblems.push(`pageerror: ${e.message}`));
  /** Returns a check that fails when the panel logged an error since this call. */
  const noNewPanelProblems = () => {
    const from = panelProblems.length;
    return () => assert.deepEqual(panelProblems.slice(from), [], 'panel console errors / uncaught errors');
  };
  /** Opens the Library tab with its cards loaded. */
  const openLibrary = async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="kb"]');
    await panel.waitForSelector('#kb-list .item-card', { timeout: 5000 });
  };
  /** Picks an item in the Library's Organize menu. */
  const organize = async (itemId) => {
    await panel.click('#lib-organize-btn');
    await panel.waitForSelector('#lib-organize-menu:not([hidden])', { timeout: 3000 });
    await panel.click(`#${itemId}`);
  };
  /**
   * Expands every Library card (so the list is longer than the view) and scrolls to its end; the
   * sticky toolbar keeps Organize in reach from there.
   */
  const scrollToEnd = async () => {
    const toggles = panel.locator('#kb-list .lib-card-toggle[aria-expanded="false"]');
    while ((await toggles.count()) > 0) await toggles.first().click();
    await panel.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    assert.ok(await panel.evaluate(() => window.scrollY > 100), 'the Library list scrolls');
  };
  /** Fails when the top of `selector` is outside the view or under the sticky tabs / toolbar. */
  const assertTopVisible = async (selector) => {
    const r = await panel.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, why: 'missing' };
      const box = el.getBoundingClientRect();
      const x = box.left + 12;
      const y = box.top + 8;
      if (y < 0 || y > window.innerHeight) return { ok: false, why: `top at ${Math.round(box.top)}px is off screen` };
      const hit = document.elementFromPoint(x, y);
      return { ok: Boolean(hit && el.contains(hit)), why: `covered by ${hit?.className || hit?.tagName}` };
    }, selector);
    assert.ok(r.ok, `${selector}: ${r.why}`);
  };
  /** Stores Library entries the way an import does (savedAt kept as given). */
  const seedEntries = async (entries) => {
    const res = await panel.evaluate((list) => chrome.runtime.sendMessage({ type: 'KB_IMPORT_BULK', entries: list }), entries);
    assert.ok(res?.ok, `KB_IMPORT_BULK failed: ${JSON.stringify(res)}`);
  };
  const fixtureEntry = (videoId, title, savedAt) => ({
    ...pastedEntry,
    videoId,
    title,
    savedAt,
    updatedAt: savedAt,
    ephemeral: undefined,
  });

  await step('tabs expose tab roles and move with the arrow keys (U-4)', async () => {
    const tabs = await panel.$$eval('.tab', (els) =>
      els.map((t) => ({ role: t.getAttribute('role'), tabindex: t.getAttribute('tabindex') }))
    );
    assert.equal(tabs.length, 5);
    assert.ok(tabs.every((t) => t.role === 'tab'), 'every tab needs role="tab"');
    assert.equal(tabs.filter((t) => t.tabindex === '0').length, 1, 'exactly one tab in the Tab order');
    assert.equal(await selectedTab(), 'watching');
    await panel.focus('.tab[aria-selected="true"]');
    await panel.keyboard.press('ArrowRight');
    assert.equal(await selectedTab(), 'transcript');
    await panel.keyboard.press('End');
    assert.equal(await selectedTab(), 'limits');
    await panel.keyboard.press('ArrowLeft');
    assert.equal(await selectedTab(), 'settings');
    await panel.keyboard.press('Home');
    assert.equal(await selectedTab(), 'watching');
  });

  await step('without an AI key, Analyze reads "Set up AI" and opens Settings (U-2)', async () => {
    const label = (await panel.textContent('#analyze-api-btn'))?.trim() ?? '';
    assert.match(label, /Set up AI/);
    await shot(panel, '01-now-no-key.png');
    await panel.click('#analyze-api-btn');
    await panel.waitForTimeout(300);
    assert.equal(await selectedTab(), 'settings');
    await shot(panel, '02-settings-ai-engine.png');
    await panel.click('.tab[data-tab="watching"]');
  });

  await step('optional account is usable in guest mode on a narrow panel', async () => {
    await panel.click('.tab[data-tab="settings"]');
    const card = panel.locator('[data-section="account"]');
    const original = panel.viewportSize();
    try {
      await panel.setViewportSize({ width: 360, height: 800 });
      await card.locator('summary').click();
      await card.locator('#account-action').waitFor({ state: 'visible' });
      assert.equal((await card.locator('#account-status').innerText()).trim(), 'Guest');
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await card.screenshot({ path: path.join(outDir, '02-account-guest.png') });
    } finally {
      await card.evaluate(el => { el.open = false; });
      await panel.setViewportSize(original);
      await panel.click('.tab[data-tab="watching"]');
    }
  });

  await step('transcript tab lists the cues instead of "unavailable" (U-11)', async () => {
    await panel.click('.tab[data-tab="transcript"]');
    await panel.waitForTimeout(300);
    const text = (await panel.textContent('#tab-transcript')) ?? '';
    assert.ok(text.includes('Segment 1:'), 'first cue rendered');
    assert.ok(!/Transcript unavailable/i.test(text), 'must not claim the transcript is unavailable');
    await shot(panel, '03-transcript.png');
    await panel.click('.tab[data-tab="watching"]');
  });

  await step('Transcript exports review separate omissions and keep the original cue times', async () => {
    const clean = noNewPanelProblems();
    await panel.click('.tab[data-tab="transcript"]');
    const toggle = panel.locator('#hide-sponsors-toggle');
    const rows = panel.locator('#transcript-list .cue-row');
    const search = panel.locator('#transcript-search');
    const trigger = panel.locator('#transcript-actions-btn');
    assert.equal(await panel.locator('#watch-caption-tracks').isVisible(), false);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(await rows.count(), 116);
    const menu = panel.locator('#transcript-actions-menu');
    const community = panel.locator('#export-omit-community');
    const count = panel.locator('#transcript-export-count');
    await trigger.focus();
    await trigger.press('ArrowDown');
    assert.equal(await community.evaluate(el => document.activeElement === el), true);
    await shot(panel, '03b-transcript-export.png');
    await community.press('Space');
    assert.equal(await community.getAttribute('aria-checked'), 'false');
    assert.match(await count.innerText(), /120 of 120 lines/);
    await community.press('Escape');
    assert.equal(await menu.isVisible(), false);
    assert.equal(await trigger.evaluate(el => document.activeElement === el), true);
    const beforeSize = panel.viewportSize();
    try {
      for (const width of [320, 555]) {
        await panel.setViewportSize({ width, height: 565 });
        await trigger.click();
        const bounds = await menu.boundingBox();
        assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 &&
          bounds.x + bounds.width <= width && bounds.y + bounds.height <= 565);
        assert.equal(await menu.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
        await community.press('Escape');
      }
    } finally {
      await panel.setViewportSize(beforeSize);
    }
    const downloadText = async (ext, include = false) => {
      await trigger.click();
      assert.equal(await panel.locator('#export-omit-ai').isVisible(), false);
      assert.equal(await menu.getByRole('menuitemradio').count(), 0);
      assert.equal(await community.getAttribute('aria-checked'), 'true');
      assert.match(await count.innerText(), /116 of 120 lines · Original/);
      if (include) {
        await community.click();
        assert.equal(await menu.isVisible(), true);
        assert.equal(await community.getAttribute('aria-checked'), 'false');
        assert.match(await count.innerText(), /120 of 120 lines · Original/);
      }
      const bounds = await menu.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= await panel.evaluate(() => innerWidth));
      const [download] = await Promise.all([
        panel.waitForEvent('download', { timeout: 5000 }),
        panel.click('#export-transcript-' + ext + '-btn'),
      ]);
      try {
        assert.ok(download.suggestedFilename().endsWith('.' + ext));
        return fs.readFileSync(await download.path(), 'utf8');
      } finally {
        await download.delete();
      }
    };
    const filtered = await downloadText('srt');
    assert.equal(filtered.trim().split(/\r?\n\r?\n/).length,116);
    assert.doesNotMatch(filtered, /Segment (?:11|12|13|14):/);
    assert.match(filtered, /00:01:10,000 --> 00:01:15,000/);
    await toggle.click();
    assert.equal(await rows.count(),120);
    assert.equal(await rows.locator('.cue-tag').count(),4);
    assert.equal(await rows.locator('.cue-tag').first().textContent(),'SponsorBlock');
    await search.fill('Segment 12:');
    assert.equal(await rows.count(),1);
    assert.match(await panel.locator('#transcript-status').innerText(),/Search only filters this list/);
    const all = await downloadText('txt', true);
    assert.match(all,/Segment 11:/);
    assert.match(all,/Segment 120:/);
    assert.equal((await downloadText('srt', true)).trim().split(/\r?\n\r?\n/).length,120);
    assert.equal(await rows.count(), 1);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await search.fill('');
    await toggle.click();
    assert.equal(await rows.count(),116);
    await panel.click('.tab[data-tab="watching"]');
    clean();
  });

  await step('web tabs start off and only appear after opting in and allowing site access', async () => {
    const config = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' }));
    assert.equal(config.settings.webTabsEnabled, false);
    assert.equal(await panel.locator('[data-web-tab]:not([hidden])').count(), 0);
    assert.doesNotMatch(await panel.locator('#tab-watching').innerText(), /web tab|subscription|chatgpt|paste ai reply/i);
    const denied = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'PARSE_MANUAL_ANALYSIS' }));
    assert.equal(denied.ok, false);
    await enableWebTabFixture(panel, sw);
  });

  await step('an opted-in pasted analysis is saved and its chapters reach the page', async () => {
    const chapter = (title, startSec, relevance, tag) => ({
      title,
      startSec,
      endSec: startSec + 120,
      summary: `About ${tag}`,
      relevance,
      topicTags: [tag],
    });
    const analysis = {
      tldr: 'Weekly roundup: frontier models, coding agents, a crypto detour, reasoning models and developer tools.',
      chapters: [
        chapter('Frontier model releases', 0, 'must_watch', 'frontier LLMs'),
        chapter('Coding agents', 120, 'must_watch', 'coding agents'),
        chapter('Crypto airdrops', 240, 'skip', 'crypto'),
        chapter('Reasoning models', 360, 'normal', 'reasoning models'),
        chapter('Developer tools', 480, 'normal', 'developer tools'),
      ],
      detectedSponsors: [],
      keyTakeaways: [{ text: 'Coding agents now open pull requests on their own', timestampSec: 130 }],
      entities: [{ name: 'Fixture Model 5', type: 'model', note: 'Made up', timestampSec: 10 }],
      tags: ['ai-news'],
    };
    const res = await panel.evaluate(async (rawText) => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      const { state } = await chrome.tabs.sendMessage(tab.id, { type: 'GET_ACTIVE_VIDEO_STATE' });
      return chrome.runtime.sendMessage({
        type: 'PARSE_MANUAL_ANALYSIS',
        rawText,
        meta: state.meta,
        transcript: state.transcript,
        sponsorSegments: state.sponsorSegments,
        providerLabel: 'subscription:e2e',
      });
    }, '```json\n' + JSON.stringify(analysis) + '\n```');
    await disableWebTabFixture(panel, sw);
    assert.ok(res?.ok && res.entry, 'PARSE_MANUAL_ANALYSIS failed');
    assert.equal(res.entry.chapters.length, 5);
    pastedEntry = res.entry;
    await yt.waitForFunction(
      () =>
        Array.from(
          document.getElementById('chaptermind-inpage-host')?.shadowRoot?.querySelectorAll('.cm-pill') ?? []
        ).some((p) => p.textContent?.includes('Coding agents')),
      null,
      { timeout: 8000 }
    );
    await panel.waitForTimeout(500);
    await shot(panel, '04-now-with-chapters.png');
    const counts = await countNowControls(panel);
    console.log(`       Now tab visible controls: ${JSON.stringify(counts)}`);
    fs.writeFileSync(path.join(outDir, 'now-control-count.json'), JSON.stringify(counts, null, 2));
  });

  const callPlayer = (msg) => panel.evaluate(async (message) => {
    const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    return chrome.tabs.sendMessage(tab.id, message);
  }, msg);
  const position = (t) => yt.waitForFunction(
    (time) => Math.abs(document.querySelector('video').currentTime - time) < 0.6, t, { timeout: 5000 }
  );
  const settings = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })).settings);

  await step('Now follows the current chapter, filters the full list and undoes a one-time skip', async () => {
    const before = await settings();
    assert.equal(before.autoSkipIgnoredChapters, false);
    assert.equal(before.categoryRules.sponsor, 'show');
    assert.equal(before.categoryRules.filler, 'show');
    await seekFromPanel(123);
    await panel.waitForSelector('#chapters-list .active .ch-skip-now');
    await panel.waitForFunction(() => document.querySelector('.ch-row.active .ch-current')?.textContent.includes('2 of 5'), null, { timeout: 5000 });
    const visible = panel.locator('#chapters-list .ch-row:visible');
    assert.equal(await visible.count(), 3);
    assert.equal(await visible.first().locator('.item-title').textContent(), 'Coding agents');
    await panel.click('#chapters-expand');
    assert.equal(await visible.count(), 5);
    await panel.click('#chapters-expand');
    await panel.click('#chapter-search-toggle');
    await panel.fill('#chapter-search', 'developer tools');
    assert.equal(await visible.count(), 1);
    assert.equal(await visible.first().locator('.item-title').textContent(), 'Developer tools');
    await panel.click('#chapter-search-toggle');
    await panel.click('#chapters-view-btn');
    await panel.click('#chapters-view-menu [data-mode="ai"]');
    await panel.waitForFunction(() => document.querySelector('#chapter-source-label').textContent === 'AI chapters');
    await panel.click('#chapters-view-btn');
    await shot(panel, '04-chapter-sources.png');
    await panel.click('#chapters-view-menu [data-mode="best"]');
    await panel.waitForFunction(() => document.querySelector('#chapter-source-label').textContent === 'Best available');
    await panel.click('#chapter-next');
    await position(240);
    await tick();
    await position(240);
    await panel.click('#chapter-prev');
    await position(120);
    await panel.click('.ch-row.active .ch-skip-now');
    await position(240);
    await panel.click('#undo-last-skip-btn');
    await position(120);
    assert.deepEqual((await settings()).topicsIgnore, before.topicsIgnore);
    assert.equal((await settings()).autoSkipIgnoredChapters, false);
  });

  await step('Sponsor review separates drafts from playback, Dismiss, Keep, consent, Preview, Undo and Restore', async () => {
    const segments = [
      { uuid: 'ai-deep-1-280', category: 'selfpromo', startTime: 280, endTime: 295, description: 'The host promotes a course.' },
      { uuid: 'ai-deep-2-350', category: 'interaction', startTime: 350, endTime: 366, description: 'A reminder to comment and subscribe.' },
      { uuid: 'ai-deep-3-579', category: 'outro', startTime: 579, endTime: 600, description: 'Closing credits and links to more videos.' },
    ].map(seg => ({ ...seg, source: 'ai', actionType: 'skip' }));
    const propose = (draftId, ranges = segments) =>
      callPlayer({ type: 'REVIEW_DEEP_SCAN', videoId: VIDEO_ID, segments: ranges, draftId });
    const playerState = async () => (await callPlayer({ type: 'GET_ACTIVE_VIDEO_STATE' })).state;
    const ready = () => callPlayer({ type: 'DEEP_SCAN_READY', videoId: VIDEO_ID });
    assert.equal((await ready()).ok, true);
    assert.equal((await propose('first')).ok, true);
    assert.equal((await ready()).ok, false);
    assert.deepEqual((await playerState()).aiSponsors, []);
    await panel.waitForFunction(() => document.querySelector('#sb-summary-text')?.textContent === '4');
    const original = panel.viewportSize();
    const fit = () => panel.evaluate(() => {
      const root = document.documentElement;
      const limit = root.clientWidth + 1;
      const controls = Array.from(document.querySelectorAll('.tabs .tab, .action-row .btn, #now-skips button'))
        .filter(el => el.getBoundingClientRect().right > limit)
        .map(el => el.id || el.className);
      return { overflow: Math.max(0, root.scrollWidth - limit), controls };
    });
    const top = () => panel.evaluate(() => window.scrollTo(0, 0));
    const show = selector => panel.waitForSelector(selector, { timeout: 5000 });
    const aiRows = panel.locator('.seg-row:has(.seg-ai)');
    const ai = aiRows.first();
    const savedTheme = await panel.evaluate(() => document.documentElement.dataset.theme);
    await panel.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await panel.setViewportSize({ width: 400, height: 1000 });
    await panel.waitForSelector('#banner:not(.hidden)', { state: 'hidden', timeout: 9000 });
    await top();
    await shot(panel, '04-chapter-window.png');
    await panel.focus('#now-chapters-tab');
    await panel.keyboard.press('ArrowRight');
    await show('#now-skips');
    assert.equal(await panel.locator('#now-chapters').isVisible(), false);
    assert.equal(await panel.textContent('#skips-breakdown'), '1 SponsorBlock · 3 AI proposed · 1:12');
    assert.equal(await aiRows.count(), 3);
    assert.equal(await panel.locator('.seg-sponsorblock').count(), 1);
    assert.equal(await ai.locator('.seg-policy').textContent(), 'In review');
    const keep = panel.getByRole('button', { name: 'Keep scan', exact: true });
    const dismiss = panel.getByRole('button', { name: 'Dismiss', exact: true });
    const restore = panel.getByRole('button', { name: 'Restore original', exact: true });
    await panel.click('#deep-scan-inline-btn');
    assert.equal(await keep.evaluate(el => el === document.activeElement), true, 'another click reviews without another paid scan');
    await dismiss.click();
    await panel.waitForFunction(() => document.querySelector('#sb-summary-text')?.textContent === '1');
    assert.equal((await ready()).ok, true);
    await shot(panel, '04-review-dismissed.png');
    assert.equal((await playerState()).deepScanDraft, undefined);
    assert.equal((await playerState()).deepScanSaved, false);
    assert.equal((await propose('second')).ok, true);
    await show('#scan-review .is-draft');
    await ai.locator('.seg-include').click();
    await show('.seg-row.is-disabled .seg-ai');
    assert.equal((await playerState()).deepScanDraft.segments[0].disabled, true);
    assert.deepEqual((await playerState()).aiSponsors, []);
    for (const width of [320, 400, 560]) {
      await panel.setViewportSize({ width, height: 1260 });
      await top();
      await shot(panel, '04-review-draft-' + width + '.png');
      assert.deepEqual(await fit(), { overflow: 0, controls: [] }, 'scan decision fits ' + width);
    }
    await keep.click();
    await show('#scan-review .is-saved');
    assert.match(await panel.textContent('.deep-scan-persist-text'), /2\/3/);
    const saved = () => panel.evaluate(videoId => chrome.runtime.sendMessage({ type: 'DEEP_SCAN_GET', videoId }), VIDEO_ID);
    assert.equal((await saved()).segments[0].disabled, true);
    assert.equal((await playerState()).deepScanDraft, undefined);
    const previous = await saved();
    assert.equal((await propose('replacement', segments.slice(1))).ok, true);
    await show('#scan-review .is-draft');
    assert.deepEqual((await playerState()).aiSponsors, previous.segments);
    assert.equal((await callPlayer({ type: 'EDIT_DEEP_SCAN', videoId: VIDEO_ID, draftId: 'second', action: 'dismiss' })).ok, false);
    assert.equal((await callPlayer({ type: 'EDIT_DEEP_SCAN', videoId: 'stale', draftId: 'replacement', action: 'dismiss' })).ok, false);
    assert.equal((await propose('duplicate')).ok, false);
    await dismiss.click();
    await show('#scan-review .is-saved');
    await panel.waitForSelector('#banner:not(.hidden)', { state: 'hidden', timeout: 9000 });
    assert.deepEqual(await saved(), previous, 'dismissing a rescan leaves the kept scan and exclusions intact');
    assert.deepEqual((await playerState()).aiSponsors, previous.segments);
    assert.equal((await settings()).categoryRules.filler, 'show');
    await ai.locator('.seg-include').click();
    await panel.waitForFunction(() => document.querySelector('.deep-scan-persist-text')?.textContent.includes('3/3'));
    assert.equal(Boolean((await saved()).segments[0].disabled), false);
    assert.equal(await panel.locator('.seg-row:has(.seg-sponsorblock) .seg-skip').isVisible(), false, 'a previous segment cannot skip backwards');
    await seekFromPanel(17);
    await show('.seg-row:has(.seg-sponsorblock) .seg-skip');
    for (const width of [320, 400, 500]) {
      await panel.setViewportSize({ width, height: 1350 });
      await panel.evaluate(t => { document.documentElement.dataset.theme = t; }, width === 500 ? 'light' : 'dark');
      await top();
      await panel.waitForTimeout(250); // finish theme transitions before capturing
      await shot(panel, '04-review-' + width + '.png');
      assert.deepEqual(await fit(), { overflow: 0, controls: [] }, 'segment review fits ' + width);
    }
    await panel.evaluate(t => {
      if (t) document.documentElement.dataset.theme = t;
      else delete document.documentElement.dataset.theme;
    }, savedTheme);
    await panel.setViewportSize(original);
    await panel.click('#now-settings-btn');
    await show('#playback-card[open]');
    assert.equal(await panel.isChecked('#set-ai-skip'), false);
    assert.equal(await panel.inputValue('#rule-filler'), 'show');
    assert.deepEqual(await panel.locator('#rule-poi_highlight option').allTextContents(), ['Show', 'Off']);
    await panel.selectOption('#rule-poi_highlight', 'ignore');
    await panel.waitForFunction(async () => (await chrome.runtime.sendMessage({type:'SETTINGS_GET'})).settings.categoryRules.poi_highlight === 'ignore');
    await panel.selectOption('#rule-filler', 'skip');
    await panel.waitForFunction(() => document.querySelector('#sum-playback').textContent.includes('Community skips'));
    assert.equal((await settings()).categoryRules.poi_highlight, 'ignore');
    await panel.selectOption('#rule-poi_highlight', 'show');
    await panel.waitForFunction(async () => (await chrome.runtime.sendMessage({type:'SETTINGS_GET'})).settings.categoryRules.poi_highlight === 'show');
    assert.equal((await settings()).categoryRules.filler, 'skip');
    assert.equal(await panel.isChecked('#set-ai-skip'), false);
    assert.equal(await panel.isChecked('#quick-autoskip-fluff-toggle'), false);
    await panel.selectOption('#rule-filler', 'mute');
    await panel.waitForFunction(() => document.querySelector('#sum-playback').textContent.includes('Auto-skip off'));
    await panel.locator('#set-ai-skip').check();
    await panel.waitForSelector('#quick-autoskip-fluff-toggle:checked:enabled', {state:'attached'});
    assert.equal(await panel.inputValue('#rule-filler'), 'mute');
    assert.equal((await settings()).categoryRules.filler, 'mute');
    assert.equal((await settings()).autoSkipAiSegments, true);
    await panel.locator('#set-sb-enabled').uncheck();
    await panel.waitForFunction(() => document.querySelector('#set-ai-skip').disabled);
    assert.ok((await panel.textContent('#sum-playback')).includes('Auto-skip off'));
    await panel.locator('#set-sb-enabled').check();
    await panel.waitForFunction(() => !document.querySelector('#set-ai-skip').disabled);
    assert.ok((await panel.textContent('#sum-playback')).includes('AI skips'));
    await panel.locator('.now-settings').screenshot({ path: path.join(outDir, '04-now-settings.png') });
    await panel.click('#settings-skips-btn');
    await show('#now-skips');
    await panel.waitForFunction(() => Array.from(document.querySelectorAll('.seg-policy')).some(el => el.textContent === 'Auto-skip'));
    await ai.locator('.seg-preview').click();
    await position(280);
    await tick();
    await position(280);
    await ai.locator('.seg-skip').click();
    await position(295);
    await panel.click('#undo-last-skip-btn');
    await position(280);
    await tick();
    await position(280);
    await seekFromPanel(330);
    await position(330);
    await seekFromPanel(352);
    await tick();
    await position(366);
    await panel.click('#quick-autoskip-fluff-toggle');
    await panel.waitForSelector('#set-ai-skip:not(:checked):enabled', {state:'attached'});
    assert.equal((await settings()).categoryRules.filler, 'mute');
    assert.equal((await settings()).autoSkipAiSegments, false);
    // Reset the independent community choice for the next review scenario.
    await panel.click('#now-settings-btn');
    await show('#playback-card[open]');
    await panel.selectOption('#rule-filler', 'show');
    await panel.waitForFunction(async () => (await chrome.runtime.sendMessage({type:'SETTINGS_GET'})).settings.categoryRules.filler === 'show');
    assert.equal(await panel.isChecked('#set-ai-skip'), false);
    await panel.click('#settings-skips-btn');
    await show('#now-skips');
    await restore.click();
    await panel.waitForFunction(() => document.querySelector('#sb-summary-text').textContent === '1');
    await top();
    await shot(panel, '04-review-restored.png');
    assert.equal((await saved()).saved, false);
    assert.equal((await callPlayer({ type: 'SEEK_TO', seconds: 1, videoId: 'stale' })).ok, false);
    await position(366);
    await panel.click('#now-chapters-tab');
  });

  await step('Library reviews keep exclusions, stay editable and offer Restore only with a local snapshot', async () => {
    const read = async () => (await panel.evaluate(videoId =>
      chrome.runtime.sendMessage({ type: 'KB_GET', videoId }), VIDEO_ID)).entry;
    const original = await read();
    const size = panel.viewportSize();
    // Wire format of a kept review. This offline scenario has no account connection.
    const ranges = [
      { uuid:'ai-deep-0-400', category:'filler', startTime:400, endTime:415, description:'A short aside.', disabled:true },
      { uuid:'ai-deep-1-450', category:'selfpromo', startTime:450, endTime:465, description:'Course promotion.' },
    ].map(seg => ({...seg, source:'ai', actionType:'skip'}));
    const shotAt = async (name) => {
      await panel.setViewportSize({width:400,height:1140});
      await panel.evaluate(() => window.scrollTo(0,0));
      await shot(panel, name);
    };
    const review = panel.locator('#scan-review');
    const restore = review.getByRole('button', {name:'Restore original',exact:true});
    const show = text => panel.waitForFunction(value =>
      document.querySelector('#scan-review .deep-scan-persist-text')?.textContent.includes(value), text);
    const apply = entry => callPlayer({type:'APPLY_ANALYSIS',entry});
    try {
      const imported = {...original, aiSponsors:ranges, updatedAt:Date.now()};
      await seedEntries([imported]);
      await apply(imported);
      await panel.click('#now-skips-tab');
      await show('Kept in Library');
      assert.equal(await restore.count(),0);
      assert.match(await review.innerText(), /1\/2/);
      await panel.waitForSelector('#banner:not(.hidden)',{state:'hidden',timeout:9000});
      await shotAt('04-library-kept.png');
      const first=panel.locator('.seg-row:has(.seg-ai)').first();
      await first.locator('.seg-include').click();
      await show('2/2');
      await restore.waitFor({state:'visible'});
      const changed = await read();
      assert.equal(Boolean(changed.aiSponsors[0].disabled),false);
      const refreshed = {...changed, tldr:'Refreshed summary with the same review.',updatedAt:changed.updatedAt+1};
      await seedEntries([refreshed]);
      await apply(refreshed);
      assert.equal((await callPlayer({type:'GET_ACTIVE_VIDEO_STATE'})).state.deepScanSaved,true);
      await shotAt('04-library-after-edit.png');
      await restore.click();
      await show('Kept in Library');
      assert.equal(await restore.count(),0);
      assert.deepEqual((await read()).aiSponsors,ranges);
      assert.equal((await read()).tldr,refreshed.tldr);
      assert.equal((await settings()).categoryRules.filler,'show');
      assert.equal((await settings()).autoSkipAiSegments,false);
    } finally {
      await seedEntries([original]);
      await apply(original);
      await panel.setViewportSize(size);
      await panel.click('#now-chapters-tab');
    }
  });

  await step('an opted-in "crypto" chapter is auto-skipped and Alt+Z on the page undoes it (G-2)', async () => {
    await panel.setViewportSize({ width: 400, height: 900 });
    await panel.click('#now-chapters-tab');
    await seekFromPanel(10);
    await position(10);
    await panel.click('#skip-topics-edit-btn');
    await panel.check('#quick-autoskip-toggle');
    await panel.waitForFunction(async () => (await chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })).settings.autoSkipIgnoredChapters);
    await panel.click('#skip-topics-close-btn');
    await panel.evaluate(() => window.scrollTo(0, 0));
    await yt.bringToFront();
    await seekFromPanel(245);
    await yt.waitForTimeout(500);
    await tick();
    await yt.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 358, null, {
      timeout: 8000,
    });
    await yt.waitForSelector('#chaptermind-toast-stack #chaptermind-skip-toast', { timeout: 5000 });
    await shot(yt, '05-youtube-skip-toast.png');
    await yt.keyboard.press('Alt+z');
    await yt.waitForFunction(
      () => {
        const t = document.querySelector('video')?.currentTime ?? 0;
        return t >= 240 && t < 262;
      },
      null,
      { timeout: 5000 }
    );
  });

  await step('a panel "Jump past" is undoable, and Alt+Z works inside the side panel (U-21)', async () => {
    // An undone chapter is deliberately not auto-skipped again, so use the panel's own skip path.
    await seekFromPanel(20);
    await yt.waitForTimeout(400);
    await panel.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      await chrome.tabs.sendMessage(tab.id, { type: 'SEEK_TO', seconds: 90, skipReason: 'Jumped past segment' });
    });
    await yt.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 89, null, {
      timeout: 5000,
    });
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    await panel.locator('body').press('Alt+z');
    await yt.waitForFunction(
      () => {
        const t = document.querySelector('video')?.currentTime ?? 0;
        return t >= 19 && t < 40;
      },
      null,
      { timeout: 5000 }
    );
  });

  const enablePlanning = async (enable) => {
    await panel.click('.tab[data-tab="settings"]');
    const playback = panel.locator('#playback-card');
    await playback.evaluate(el => { el.open = true; });
    await panel.locator('#set-watch-plan').setChecked(enable);
    await panel.waitForFunction(async value => {
      const { settings } = await chrome.runtime.sendMessage({ type: 'SETTINGS_GET' });
      return settings.watchPlanEnabled === value;
    }, enable, { timeout: 5000 });
    if (enable) await panel.locator('label:has(#set-watch-plan)').screenshot({ path: path.join(outDir, '10-plan-preference.png') });
    await playback.evaluate(el => { el.open = false; });
    await panel.click('.tab[data-tab="watching"]');
    await panel.locator('#hero-cut-box').waitFor({ state: enable ? 'visible' : 'hidden', timeout: 5000 });
  };
  const sendPlan = p => panel.evaluate(async plan => {
    const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    return chrome.tabs.sendMessage(tab.id, { type: 'SET_WATCH_PLAN', plan });
  }, p);

  await step('Plan starts hidden, rejects stale requests and can be enabled in Playback', async () => {
    assert.equal(await panel.locator('#hero-cut-box').isVisible(), false);
    assert.equal(await panel.locator('#set-watch-plan').isChecked(), false);
    assert.equal(await panel.locator('#chapters-list').isVisible(), true);
    assert.equal((await sendPlan({ videoId: VIDEO_ID, segments: [] })).ok, false);
    const refused = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'PLAN_WATCH_CUT' }));
    assert.match(refused.error, /Show Plan/);
    await shot(panel, '09-plan-off.png');
    await enablePlanning(true);
    await shot(panel, '10-plan-on.png');
  });

  await step('plan: Focus slows 1.5x to 1.0x and restores it; Skip? only suggests; Skip is undone by Alt+Z (#20)', async () => {
    const rate = () => yt.evaluate(() => document.querySelector('video')?.playbackRate ?? -1);
    const waitRate = (r) =>
      yt.waitForFunction((want) => Math.abs((document.querySelector('video')?.playbackRate ?? 0) - want) < 0.01, r, {
        timeout: 5000,
      });
    const seg = (id, startSec, endSec, action, title) => ({
      id, title, startSec, endSec, relevanceScore: action === 'focus' ? 90 : 50, reason: '', protected: false, action,
    });
    // Built without an AI key: the panel normally gets this from PLAN_WATCH_CUT, applied the same way.
    const plan = {
      videoId: VIDEO_ID,
      goalPrompt: 'e2e',
      budgetSec: 360,
      originalDurationSec: DURATION_SEC,
      baseRate: 1.5,
      focusRate: 1,
      estimatedWatchSec: 0,
      savedSec: 0,
      focusExceedsBudget: false,
      segments: [
        seg('p-n1', 0, 360, 'normal', 'Opening'),
        seg('p-f1', 360, 440, 'focus', 'Reasoning deep dive'),
        seg('p-s1', 440, 500, 'suggest_skip', 'Tooling recap'),
        seg('p-n2', 500, 600, 'normal', 'Wrap-up'),
      ],
    };
    await yt.bringToFront();
    // Let the earlier chapter-skip toast time out so only plan toasts are on screen.
    await yt.waitForSelector('#chaptermind-skip-toast', { state: 'detached', timeout: 8000 });
    await seekFromPanel(130);
    // The viewer picks 1.5x themselves (as YouTube's speed menu does).
    await yt.evaluate(() => {
      document.querySelector('video').playbackRate = 1.5;
    });
    await yt.waitForTimeout(200);
    assert.equal((await sendPlan(plan)).ok, true);
    await tick();
    assert.equal(await rate(), 1.5, 'Normal leaves the viewer speed alone');

    await seekFromPanel(370);
    await tick();
    await waitRate(1);
    await seekFromPanel(130);
    await tick();
    await waitRate(1.5);

    await seekFromPanel(445);
    await tick();
    await yt.waitForSelector('#chaptermind-toast-stack #chaptermind-suggest-toast-plan[data-kind="plan"]', { timeout: 5000 });
    const label = await yt.textContent('#chaptermind-suggest-toast-plan .cm-suggest-label');
    assert.match(label ?? '', /^Skip\? /);
    assert.ok(await yt.$('#chaptermind-suggest-toast-plan .cm-suggest-keep'), 'Keep watching is offered');
    await yt.waitForTimeout(700);
    await tick();
    const stayed = await videoTime(yt);
    assert.ok(stayed >= 444 && stayed < 450, `a Skip? span must not move the playhead (at ${stayed})`);
    assert.equal(await yt.$('#chaptermind-skip-toast'), null, 'nothing was auto-skipped on the way');
    await shot(yt, '10-youtube-plan-suggestion.png');

    await yt.click('#chaptermind-suggest-toast-plan .cm-suggest-skip');
    await yt.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) >= 499, null, { timeout: 5000 });
    await yt.keyboard.press('Alt+z');
    await yt.waitForFunction(
      () => {
        const t = document.querySelector('video')?.currentTime ?? 0;
        return t >= 444 && t < 450;
      },
      null,
      { timeout: 5000 }
    );
    await tick();
    await yt.waitForTimeout(300);
    assert.equal(await yt.$('#chaptermind-suggest-toast-plan[data-kind="plan"]'), null, 'an undone suggestion is not asked again');

    // The panel shows the new summary; "Clear plan" inside Focus gives the viewer speed back.
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    await panel.waitForSelector('#plan-summary-text', { timeout: 5000 });
    const summary = (await panel.textContent('#plan-summary-text')) ?? '';
    assert.match(summary, /^Focus 1m · Normal 8m · Skip\? 1m — about \d+m at your speed/);
    await shot(panel, '11-panel-plan.png');
    await seekFromPanel(380);
    await tick();
    await waitRate(1);
    await panel.click('#plan-clear-btn');
    await waitRate(1.5);
    await panel.waitForSelector('#plan-summary-text', { state: 'detached', timeout: 5000 });

    // Disabling in Settings exits an active Focus span even without another playback tick.
    assert.equal((await sendPlan(plan)).ok, true);
    await waitRate(1);
    await enablePlanning(false);
    await waitRate(1.5);
    assert.equal((await sendPlan(plan)).ok, false);
    assert.equal(await panel.locator('#plan-clear-btn').isVisible(), false);
    assert.equal(await panel.locator('.plan-action-pill').count(), 0);
    assert.equal(await panel.locator('#chapters-list').isVisible(), true);
    await enablePlanning(true);
    assert.equal(await panel.locator('#plan-summary-text').count(), 0, 'old plans do not restart');
    await enablePlanning(false);
  });

  await step('a chapter row can be pinned and the pin is stored and reaches the page (#21)', async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    const showAll = panel.locator('#chapters-expand[aria-expanded="false"]');
    if (await showAll.isVisible()) await showAll.click();
    const pinSel = '#chapters-list .item-card[data-chapter-id] .ch-pin-btn';
    // The button is optimistic. Wait for storage and the watch tab to agree,
    // including after unpinning, before the next test can change the video.
    const synced = (count) => panel.waitForFunction(async ({ videoId, count }) => {
      const { spans } = await chrome.runtime.sendMessage({ type: 'PROTECTED_SPANS_GET', videoId });
      if (spans?.length !== count) return false;
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      const { state } = await chrome.tabs.sendMessage(tab.id, { type: 'GET_ACTIVE_VIDEO_STATE' });
      return state?.meta?.videoId === videoId && state.protectedSpans?.length === count;
    }, { videoId: VIDEO_ID, count }, { timeout: 5000, polling: 100 });
    await panel.waitForSelector(pinSel, { timeout: 5000 });
    const lastPin = panel.locator(pinSel).last();
    assert.equal(await lastPin.getAttribute('aria-pressed'), 'false');
    await lastPin.click();
    await panel.waitForFunction(
      (sel) => {
        const all = document.querySelectorAll(sel);
        return all[all.length - 1]?.getAttribute('aria-pressed') === 'true';
      },
      pinSel,
      { timeout: 5000 }
    );
    await synced(1);
    const stored = await panel.evaluate((vid) => chrome.runtime.sendMessage({ type: 'PROTECTED_SPANS_GET', videoId: vid }), VIDEO_ID);
    assert.equal(stored?.spans?.length, 1, 'one pinned span stored');
    assert.equal(stored.spans[0].startSec, 480);
    const pageSpans = await panel.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      const { state } = await chrome.tabs.sendMessage(tab.id, { type: 'GET_ACTIVE_VIDEO_STATE' });
      return state.protectedSpans ?? [];
    });
    assert.equal(pageSpans.length, 1, 'the YouTube page knows the pin');
    await shot(panel, '12-panel-chapter-pinned.png');
    // Unpin again so later steps see the original state.
    await panel.locator(pinSel).last().click();
    await panel.waitForFunction(
      (sel) => {
        const all = document.querySelectorAll(sel);
        return all[all.length - 1]?.getAttribute('aria-pressed') === 'false';
      },
      pinSel,
      { timeout: 5000 }
    );
    await synced(0);
  });

  await step('skip topics editor opens from "edit" and an added topic persists', async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    const editBtn = panel.locator('#skip-topics-edit-btn');
    assert.equal(await editBtn.getAttribute('aria-expanded'), 'false');
    await editBtn.click();
    await panel.waitForSelector('#skip-topics-editor:not(.hidden)', { timeout: 3000 });
    assert.equal(await editBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await panel.evaluate(() => document.activeElement?.id), 'quick-ignore-input', 'focus moves into the editor');
    await panel.keyboard.type('image models');
    await panel.keyboard.press('Enter');
    await panel.waitForFunction(
      () => document.getElementById('quick-ignore-chips')?.textContent?.includes('image models'),
      null,
      { timeout: 5000 }
    );
    const saved = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' }));
    assert.ok(saved?.settings?.topicsIgnore?.includes('image models'), 'topic stored in settings');
    // A fresh panel load shows it too (persisted, not just rendered).
    await panel.reload({ waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);
    await panel.click('#skip-topics-edit-btn');
    await panel.waitForFunction(
      () => document.getElementById('quick-ignore-chips')?.textContent?.includes('image models'),
      null,
      { timeout: 5000 }
    );
    await shot(panel, '13-skip-topics-editor.png');
    // Esc closes the editor and returns focus to "edit".
    await panel.focus('#quick-ignore-input');
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#skip-topics-editor.hidden', { state: 'attached', timeout: 3000 });
    assert.equal(await panel.evaluate(() => document.activeElement?.id), 'skip-topics-edit-btn');
  });

  await step('a menu opens with the keyboard and Esc closes it and returns focus', async () => {
    await panel.click('.tab[data-tab="watching"]');
    await panel.waitForSelector('#chapters-list [data-chapter-id]:not([hidden])', { timeout: 5000 });
    await panel.focus('#now-more-btn');
    await panel.keyboard.press('ArrowDown');
    await panel.waitForSelector('#now-more-menu:not([hidden])', { timeout: 3000 });
    assert.equal(await panel.getAttribute('#now-more-btn', 'aria-expanded'), 'true');
    const first = await panel.evaluate(() => ({
      role: document.activeElement?.getAttribute('role'),
      inMenu: Boolean(document.activeElement?.closest('#now-more-menu')),
    }));
    assert.deepEqual(first, { role: 'menuitem', inMenu: true }, 'focus is on the first menu item');
    await panel.keyboard.press('ArrowDown');
    const second = await panel.evaluate(() => document.activeElement?.textContent?.trim());
    assert.match(second ?? '', /New to me/);
    assert.equal(await panel.locator('[data-web-tab]:visible').count(), 0);
    await shot(panel, '14-now-more-menu.png');
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#now-more-menu[hidden]', { state: 'attached', timeout: 3000 });
    assert.equal(await panel.evaluate(() => document.activeElement?.id), 'now-more-btn', 'focus returns to the trigger');
    assert.equal(await panel.getAttribute('#now-more-btn', 'aria-expanded'), 'false');
    // Enter opens the same menu (button activation); Esc again closes it.
    await panel.keyboard.press('Enter');
    await panel.waitForSelector('#now-more-menu:not([hidden])', { timeout: 3000 });
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#now-more-menu[hidden]', { state: 'attached', timeout: 3000 });
  });

  await step('Ask this video without an AI engine shows the set-up guidance and sends nothing (F1)', async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    // Count every fetch the service worker makes from here on.
    await sw.evaluate(() => {
      self.__cmFetches = [];
      if (!self.__cmFetchWrapped) {
        const orig = self.fetch.bind(self);
        self.fetch = (input, init) => {
          self.__cmFetches.push(String(input?.url ?? input));
          return orig(input, init);
        };
        self.__cmFetchWrapped = true;
      }
    });
    const hostsBefore = new Set(requestedHosts);
    await panel.click('#now-more-btn');
    await panel.click('#ask-video-menu-item');
    await panel.waitForSelector('#ask-video-box:not(.hidden) .ask-video', { timeout: 3000 });
    const inputId = await panel.evaluate(() => document.activeElement?.id ?? '');
    assert.match(inputId, /^ask-video-\d+-input$/, 'focus moves into the question field');
    await panel.keyboard.type('Which coding agents are covered?');
    await panel.keyboard.press('Enter');
    await panel.waitForSelector('#ask-video-box .ask-video-setup:not([hidden])', { timeout: 5000 });
    const guidance = (await panel.textContent('#ask-video-box .ask-video-setup')) ?? '';
    assert.match(guidance, /needs an AI engine/);
    assert.match(guidance, /Set up AI/);
    assert.equal(await panel.evaluate(() => document.activeElement?.id ?? ''), inputId, 'focus stays in the question field');
    assert.equal(
      await panel.$eval('#banner', (b) => b.classList.contains('error') && !b.classList.contains('hidden')),
      false,
      'no error banner'
    );
    const fetches = await sw.evaluate(() => self.__cmFetches);
    assert.deepEqual(fetches, [], 'the service worker made no request');
    assert.deepEqual([...requestedHosts].filter((h) => !hostsBefore.has(h)), [], 'no new host answered');
    const themeBefore = await panel.evaluate(() => document.documentElement.dataset.theme);
    await themedShot(panel, '19-now-ask-no-engine.png', 'dark', '#ask-video-box');
    await themedShot(panel, '19b-now-ask-no-engine-light.png', 'light', '#ask-video-box');
    await panel.evaluate((t) => (document.documentElement.dataset.theme = t), themeBefore);
    // "Set up AI" is the same path as the Analyze button without a key.
    await panel.click('#ask-video-box .ask-video-setup-btn');
    assert.equal(await selectedTab(), 'settings');
    await panel.click('.tab[data-tab="watching"]');
    await panel.focus('#ask-video-box input');
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#ask-video-box.hidden', { state: 'attached', timeout: 3000 });
    assert.equal(await panel.evaluate(() => document.activeElement?.id), 'now-more-btn', 'Esc returns focus to More');
  });

  await step('the playback port keeps the panel time moving while the video plays (#26)', async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    await seekFromPanel(30);
    await yt.evaluate(() => document.querySelector('video')?.play());
    // "open" is set on the first tick that arrives over the port (ticks follow playback).
    await panel.waitForFunction(() => document.body.dataset.playbackPort === 'open', null, { timeout: 8000 });
    const panelSec = async () => {
      const t = ((await panel.textContent('#timeline-current')) ?? '0:00').trim().split(':').map(Number);
      return t.reduce((acc, n) => acc * 60 + n, 0);
    };
    await panel.waitForFunction(() => /^0:3\d$/.test(document.getElementById('timeline-current')?.textContent ?? ''), null, {
      timeout: 5000,
    });
    const t0 = await panelSec();
    const seen = new Set([t0]);
    for (let i = 0; i < 6; i++) {
      await panel.waitForTimeout(500);
      seen.add(await panelSec());
    }
    const t1 = await panelSec();
    assert.ok(t1 - t0 >= 2, `panel time moved from ${t0}s to ${t1}s`);
    assert.ok(seen.size >= 3, `the panel showed several times while playing (${[...seen].join(', ')})`);
    assert.equal(await panel.evaluate(() => document.body.dataset.playbackPort), 'open');
    await shot(panel, '21-now-playing.png');
    await yt.evaluate(() => document.querySelector('video')?.pause());
  });

  await step('light theme renders (system preference and manual choice) with readable tokens', async () => {
    const theme = () => panel.evaluate(() => document.documentElement.dataset.theme);
    // System preference: "System" follows prefers-color-scheme.
    await panel.click('.tab[data-tab="settings"]');
    await panel.selectOption('#theme-select', 'system');
    await panel.emulateMedia({ colorScheme: 'light' });
    await panel.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 });
    await panel.emulateMedia({ colorScheme: 'dark' });
    await panel.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 });
    // Manual override wins over the system setting and survives a reload.
    await panel.selectOption('#theme-select', 'light');
    assert.equal(await theme(), 'light');
    await panel.reload({ waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);
    assert.equal(await theme(), 'light', 'manual choice persists');
    const colors = await panel.evaluate(() => {
      const cs = getComputedStyle(document.body);
      return { bg: cs.backgroundColor, fg: cs.color };
    });
    assert.notEqual(colors.bg, colors.fg);
    assert.equal(colors.bg, 'rgb(244, 244, 245)', 'light background applied');
    await panel.click('.tab[data-tab="watching"]');
    await panel.waitForSelector('#chapters-list [data-chapter-id]:not([hidden])', { timeout: 5000 });
    await panel.waitForTimeout(300);
    await shot(panel, '15-now-light.png');
    await panel.click('.tab[data-tab="settings"]');
    await panel.evaluate(() => {
      document.getElementById('ai-config-card').open = true;
    });
    await panel.waitForTimeout(200);
    await shot(panel, '16-settings-light.png');
    await panel.click('.tab[data-tab="transcript"]');
    // Follow playback: the line being spoken is highlighted and scrolled into view on open.
    await panel.waitForFunction(() => {
      const row = document.querySelector('#transcript-list .cue-row.is-current');
      if (!row || row.getAttribute('aria-current') !== 'true') return false;
      const r = row.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    }, null, { timeout: 5000 });
    await panel.waitForTimeout(600);
    await shot(panel, '15c-transcript-light.png');
    await panel.click('.tab[data-tab="settings"]');
    await panel.selectOption('#theme-select', 'dark');
    assert.equal(await theme(), 'dark');
    await shot(panel, '17-settings-dark.png');
    await panel.click('.tab[data-tab="watching"]');
    await panel.waitForTimeout(200);
    await shot(panel, '15b-now-dark.png');
    await panel.click('.tab[data-tab="settings"]');
    await panel.evaluate(() => {
      document.getElementById('ai-config-card').open = false;
      document.getElementById('playback-card').open = true;
    });
    await panel.waitForTimeout(200);
    await shot(panel, '18-settings-playback-dark.png');
    await panel.evaluate(() => {
      document.getElementById('playback-card').open = false;
    });
    await panel.click('.tab[data-tab="watching"]');
  });

  await step('Library sync settings keep manual GitHub controls separate and private', async () => {
    await panel.click('.tab[data-tab="kb"]');
    await panel.click('#lib-sync-btn');
    await panel.click('#lib-sync-menu [data-preferences="library-sync-card"]');
    assert.equal(await selectedTab(), 'settings');
    const advanced = panel.locator('#managed-gh-advanced');
    const token = panel.locator('#set-gh-token');
    assert.equal(await advanced.getAttribute('aria-expanded'), 'false');
    assert.equal(await token.isVisible(), false);
    assert.equal(await panel.locator('#managed-gh-receipt').isVisible(), false);
    assert.match(await panel.locator('#managed-gh-description').innerText(), /videos, notes and topic rules/);
    assert.match(await panel.locator('#managed-gh-description').innerText(), /Photos and API keys stay out/);
    assert.match(await panel.locator('#managed-gh-connect').getAttribute('aria-describedby'), /managed-gh-description/);
    assert.match(await panel.locator('#managed-gh-connect').getAttribute('aria-describedby'), /managed-gh-owner/);
    assert.equal(await panel.locator('#managed-gh-owner').isVisible(), false);
    assert.equal(await panel.locator('#managed-gh-email').textContent(), '');
    assert.equal(await panel.locator('#managed-gh-disconnect').isVisible(), false);
    assert.equal(await panel.locator('#managed-gh-open').getAttribute('href'), null);
    const github = panel.locator('#managed-github');
    const original = panel.viewportSize();
    try {
      for (const width of [320, 400]) {
        await panel.setViewportSize({width, height:800});
        assert.ok(await github.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await github.screenshot({path: path.join(outDir, `19-guest-github-${width}.png`)});
      }
    } finally {
      await panel.setViewportSize(original);
    }
    assert.equal(await panel.locator('#account-repository').isVisible(), false);
    await advanced.click();
    assert.equal(await token.isVisible(), true);
    await panel.click('#toggle-gh-token-btn');
    assert.equal(await token.getAttribute('type'), 'text');
    await advanced.click();
    assert.equal(await token.getAttribute('type'), 'password');
    assert.equal(await panel.locator('#set-analyze-saves').isVisible(), true);
    await panel.click('#library-sync-card > summary');
  });

  await step('Backup import requires a destination and never exposes a file or manual token to a guest', async () => {
    await panel.click('#library-sync-card > summary');
    await panel.click('#legacy-import-toggle');
    assert.match(await panel.locator('#legacy-import-destination').innerText(), /Sign in/);
    assert.equal(await panel.locator('#legacy-import-zip').isVisible(), false);
    assert.equal(await panel.locator('#legacy-import-github').isVisible(), false);
    assert.equal(await panel.locator('#legacy-import-confirm').isVisible(), false);
    assert.equal(await panel.locator('#set-gh-token').isVisible(), false);
    await panel.locator('#legacy-import').scrollIntoViewIfNeeded();
    await shot(panel, '19-backup-import-guest.png');
    await panel.click('#legacy-import-login');
    assert.equal(await panel.locator('#account-card').evaluate(el => el.open), true);
    assert.equal(await panel.locator('#account-enable-sync, #welcome-enable-sync').count(), 0);
    await panel.click('#account-card > summary');
  });

  await step('Library: trash shows Undo, permanent delete asks first (U-3, R-1)', async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="kb"]');
    await panel.waitForSelector('#kb-list .item-card', { timeout: 5000 });
    await shot(panel, '06-library.png');

    // "Move to Trash" lives in the card's "More actions" menu.
    await panel.locator('#kb-list .lib-card-menu-btn').first().click();
    await panel.locator('#kb-list .kb-trash-btn').first().waitFor({ state: 'visible', timeout: 3000 });
    await shot(panel, '06b-library-card-menu.png');
    await panel.locator('#kb-list .kb-trash-btn').first().click();
    const undo = panel.locator('.banner-action', { hasText: /undo/i });
    await undo.waitFor({ timeout: 3000 });
    await shot(panel, '07-library-trash-undo.png');
    await undo.click();
    await panel.waitForSelector('#kb-list .item-card', { timeout: 5000 });
    assert.equal(await trashCount(), 0, 'Undo restored the entry');

    await panel.locator('#kb-list .lib-card-menu-btn').first().click();
    await panel.locator('#kb-list .kb-trash-btn').first().click();
    await panel.waitForFunction(
      () => /\(1\)/.test(document.getElementById('kb-trash-tab-btn')?.textContent ?? ''),
      null,
      { timeout: 5000 }
    );
    await panel.click('#kb-trash-tab-btn');
    const deleteBtn = panel.locator('#kb-list button', { hasText: /^Delete$/ }).first();
    await deleteBtn.click();
    const dialog = panel.locator('.confirm-dialog');
    await dialog.waitFor({ timeout: 3000 });
    await shot(panel, '08-confirm-permanent-delete.png');

    await panel.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 3000 });
    assert.equal(await trashCount(), 1, 'Esc must not delete');

    await deleteBtn.click();
    await dialog.waitFor({ timeout: 3000 });
    await dialog.locator('button', { hasText: /^Delete$/ }).click();
    await panel.waitForFunction(
      () => /\(0\)/.test(document.getElementById('kb-trash-tab-btn')?.textContent ?? ''),
      null,
      { timeout: 5000 }
    );
    const kb = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'KB_IDS_GET' }));
    assert.ok(!JSON.stringify(kb).includes('cmFixture01'), 'entry is gone from the Library');
  });

  await step('with saving off, an unsaved analysis stays out of the Library until Keep; Discard clears it (F4)', async () => {
    assert.ok(pastedEntry, 'the pasted-analysis step must have produced an entry');
    const kbHas = async () =>
      JSON.stringify(await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'KB_IDS_GET' }))).includes(VIDEO_ID);
    const getEphemeral = () =>
      panel.evaluate((vid) => chrome.runtime.sendMessage({ type: 'GET_EPHEMERAL', videoId: vid }), VIDEO_ID);
    /**
     * What ANALYZE_EPHEMERAL does after its AI call (which needs a key): hold the entry in session
     * storage and push it to the YouTube tab. Then reopen the panel (GET_EPHEMERAL on open).
     */
    const seedUnsaved = async () => {
      const entry = { ...pastedEntry, ephemeral: true, updatedAt: Date.now() };
      await sw.evaluate(async (e) => {
        await chrome.storage.session.set({
          chaptermind_ephemeral_v1: { records: [{ videoId: e.videoId, storedAt: Date.now(), entry: e }] },
        });
      }, entry);
      await panel.evaluate(async (e) => {
        const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
        await chrome.tabs.sendMessage(tab.id, { type: 'APPLY_ANALYSIS', entry: e });
      }, entry);
      await panel.reload({ waitUntil: 'domcontentloaded' });
      await panel.waitForSelector('.ephemeral-bar:not([hidden])', { timeout: 8000 });
      await panel.waitForSelector('#chapters-list [data-chapter-id]:not([hidden])', { timeout: 5000 });
    };

    await panel.bringToFront();
    const saved = await panel.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SETTINGS_SAVE', settings: { analyzeSavesByDefault: false } })
    );
    assert.equal(saved?.settings?.analyzeSavesByDefault, false, 'setting stored');
    assert.equal(await kbHas(), false, 'the Library starts without the video (the Library step deleted it)');

    // Discard: the bar goes away, the chapters go away, nothing reaches the Library.
    await seedUnsaved();
    assert.match((await panel.textContent('.ephemeral-bar')) ?? '', /Not saved/);
    assert.equal(await panel.$eval('#kb-saved-badge', (b) => b.classList.contains('hidden')), true, 'no "In Library" badge');
    assert.equal(await kbHas(), false, 'an unsaved analysis is not in the Library');
    await themedShot(panel, '20-now-not-saved.png', 'dark', '.ephemeral-bar');
    await themedShot(panel, '20b-now-not-saved-light.png', 'light', '.ephemeral-bar');
    await panel.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
    await panel.click('.ephemeral-bar .ephemeral-discard');
    await panel.waitForSelector('.ephemeral-bar[hidden]', { state: 'attached', timeout: 5000 });
    await panel.waitForFunction(() => !document.querySelector('#chapters-list [data-chapter-id]'), null, { timeout: 5000 });
    // The tab reloads its context; the discarded chapters must not come back with its broadcasts.
    await panel.waitForTimeout(1500);
    assert.equal(await panel.$('#chapters-list [data-chapter-id]'), null, 'discarded chapters stay gone');
    assert.equal((await getEphemeral())?.entry ?? null, null, 'session store is empty after Discard');
    assert.equal(await kbHas(), false, 'Discard saves nothing');
    await themedShot(panel, '20c-now-discarded.png', 'dark', '#analyze-api-btn');

    // Keep in Library: saved, "In Library" shows, the session copy is gone.
    await seedUnsaved();
    assert.equal(await kbHas(), false, 'still not in the Library before Keep');
    await panel.click('.ephemeral-bar .ephemeral-keep');
    await panel.waitForSelector('.ephemeral-bar[hidden]', { state: 'attached', timeout: 5000 });
    await panel.waitForSelector('#kb-saved-badge:not(.hidden)', { timeout: 5000 });
    assert.equal(await kbHas(), true, 'Keep in Library saved the entry');
    assert.equal((await getEphemeral())?.entry ?? null, null, 'session copy removed after Keep');
    assert.ok(await panel.$('#chapters-list [data-chapter-id]'), 'chapters stay after Keep');
    await themedShot(panel, '20d-now-kept.png', 'dark', '#analyze-api-btn');
    await panel.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SETTINGS_SAVE', settings: { analyzeSavesByDefault: true } })
    );
  });

  await step('Library: saved browser captions remain readable without a second analysis', async () => {
    const clean = noNewPanelProblems();
    const cues = pastedEntry.cleanedTranscript;
    assert.ok(cues.length > 40 && !pastedEntry.phoneAnalysis);
    await openLibrary();
    const card = panel.locator(`#kb-list .lib-card[data-video-id="${VIDEO_ID}"]`);
    const toggle = card.locator('.lib-card-toggle');
    await toggle.waitFor({ timeout: 5000 });
    const wasOpen = await toggle.getAttribute('aria-expanded') === 'true';
    if (!wasOpen) await toggle.click();
    const reader = card.locator('details.phone-analysis');
    const show = reader.locator('summary');
    await show.waitFor({ timeout: 3000 });
    assert.match(await show.innerText(), /^Saved transcript/);
    await show.click();
    const rows = reader.getByRole('group', { name: 'Saved transcript' }).locator('button');
    await rows.first().waitFor({ timeout: 3000 });
    assert.equal(await rows.count(), 40);
    assert.ok((await rows.first().textContent()).includes(cues[0].text));
    await reader.getByRole('button', { name: 'Next caption page' }).click();
    assert.ok((await rows.first().textContent()).includes(cues[40].text));
    const search = reader.getByRole('searchbox');
    await search.fill('a phrase absent from this saved talk');
    assert.equal(await rows.count(), 0);
    assert.ok(await reader.getByRole('button', { name: 'Download all captions as TXT' }).isEnabled());
    await search.fill(cues.at(-1).text);
    assert.ok((await rows.allTextContents()).some(t => t.includes(cues.at(-1).text)));
    await search.fill('');
    assert.ok(await reader.getByRole('button', { name: 'Download all captions as SRT' }).isEnabled());
    await show.click();
    if (!wasOpen) await toggle.click();
    clean();
  });

  const DAY_MS = 24 * 3600 * 1000;

  await step('Library: the weekly digest counts saved videos, follows the period and exports Markdown (F3)', async () => {
    const clean = noNewPanelProblems();
    assert.ok(pastedEntry, 'the pasted-analysis step must have produced an entry');
    // One older save (outside "This week", inside "Last 30 days") and three outside both periods,
    // which also make the Library longer than the view (and give the bulk job step its items).
    const now = Date.now();
    await seedEntries([
      fixtureEntry('cmFixture02', 'Older fixture roundup', now - 20 * DAY_MS),
      fixtureEntry('cmFixture03', 'Seeded video three', now - 40 * DAY_MS),
      fixtureEntry('cmFixture04', 'Seeded video four', now - 41 * DAY_MS),
      fixtureEntry('cmFixture05', 'Seeded video five', now - 42 * DAY_MS),
    ]);
    await openLibrary();
    // Opened from the end of the list: the panel scrolls into view clear of the sticky toolbar.
    await scrollToEnd();
    await organize('digest-open-btn');
    await panel.waitForSelector('#digest-panel:not(.hidden)', { timeout: 3000 });
    const summary = '#digest-mount .cm-digest__summary';
    await panel.waitForSelector(summary, { timeout: 5000 });
    await panel.waitForTimeout(200);
    await assertTopVisible('#digest-panel');
    // "<period>: 1 video · ..." (this week holds only the video kept by the step before).
    const weekSummary = (await panel.textContent(summary)) ?? '';
    assert.match(weekSummary, /^[^:]+: 1 video · /);
    assert.equal(await panel.inputValue('#digest-mount select'), 'this_week');
    await panel.selectOption('#digest-mount select', 'last_30_days');
    await panel.waitForFunction(
      (sel) => /^[^:]+: 2 videos · /.test(document.querySelector(sel)?.textContent ?? ''),
      summary,
      { timeout: 5000 }
    );
    const monthSummary = (await panel.textContent(summary)) ?? '';
    assert.notEqual(monthSummary.split(':')[0], weekSummary.split(':')[0], 'the period follows the select');
    const listed = (await panel.textContent('#digest-mount .cm-digest__body')) ?? '';
    assert.ok(listed.includes(pastedEntry.title) && listed.includes('Older fixture roundup'), 'both videos are listed');

    const [download] = await Promise.all([
      panel.waitForEvent('download', { timeout: 5000 }),
      panel.click('#digest-mount .cm-digest__export'),
    ]);
    const filename = download.suggestedFilename();
    assert.match(filename, /\.md$/, `digest filename ${filename}`);
    const file = await download.path();
    assert.ok(file, `the download did not complete: ${await download.failure()}`);
    const markdown = fs.readFileSync(file, 'utf8');
    assert.ok(markdown.includes(pastedEntry.title), 'the Markdown names the saved video');
    fs.writeFileSync(path.join(outDir, `22-digest-${filename}`), markdown);

    await panel.evaluate(() => document.getElementById('digest-panel')?.scrollIntoView({ block: 'start' }));
    await panel.waitForTimeout(300);
    await shot(panel, '22-library-digest.png');

    await panel.focus('#digest-mount select');
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#digest-panel.hidden', { state: 'attached', timeout: 3000 });
    assert.equal(await panel.evaluate(() => document.activeElement?.id), 'lib-organize-btn', 'Esc returns focus to Organize');
    clean();
  });

  await step('Library: clip collections collect a takeaway, keep a rename through updates, and delete (F5)', async () => {
    const clean = noNewPanelProblems();
    await openLibrary();
    await scrollToEnd();
    await organize('collections-open-btn');
    await panel.waitForSelector('#collections-panel:not(.hidden)', { timeout: 3000 });
    await panel.waitForTimeout(200);
    await assertTopVisible('#collections-panel');
    await panel.waitForSelector('#collections-mount .empty-state', { timeout: 5000 });
    assert.equal(
      await panel.evaluate(() => Boolean(document.activeElement?.closest('#collections-mount form'))),
      true,
      'focus is in the new-collection field'
    );
    await panel.fill('#collections-mount input', 'Study');
    await panel.press('#collections-mount input', 'Enter');
    const coll = panel.locator('#collections-mount .cm-clips__collection');
    await coll.locator('.cm-clips__name', { hasText: /^Study$/ }).waitFor({ timeout: 5000 });
    assert.equal(await coll.count(), 1);
    assert.equal((await coll.locator('.cm-clips__count').textContent())?.trim(), '0 clips');

    // Collect the saved video's key takeaway from its Library card.
    const card = panel.locator(`#kb-list .lib-card[data-video-id="${VIDEO_ID}"]`);
    if ((await card.locator('.lib-card-toggle').getAttribute('aria-expanded')) !== 'true') {
      await card.locator('.lib-card-toggle').click();
    }
    const collectBtn = card.locator('.takeaway-collect-btn').first();
    await collectBtn.waitFor({ state: 'visible', timeout: 3000 });
    const openMenu = panel.locator('[role="menu"]:not([hidden])');
    await collectBtn.click();
    await openMenu.locator('[role="menuitem"]', { hasText: 'Study' }).click();
    await panel.waitForFunction(
      () => document.querySelector('#collections-mount .cm-clips__count')?.textContent?.trim() === '1 clip',
      null,
      { timeout: 5000 }
    );
    const stored = await panel.evaluate(async () => (await chrome.storage.local.get('chaptermind_clip_collections')).chaptermind_clip_collections);
    assert.equal(stored?.collections?.length, 1, 'one collection stored');
    assert.equal(stored.collections[0].name, 'Study');
    assert.equal(stored.collections[0].items.length, 1, 'the clip is stored');
    assert.equal(stored.collections[0].items[0].videoId, VIDEO_ID);
    assert.equal(stored.collections[0].items[0].startSec, 130, 'the takeaway timestamp');
    const collectionId = stored.collections[0].id;

    // The same takeaway again: "Study" is offered disabled as "Added".
    await collectBtn.click();
    const studyItem = openMenu.locator('[role="menuitem"]', { hasText: 'Study' });
    await studyItem.waitFor({ timeout: 3000 });
    assert.equal(await studyItem.isDisabled(), true, 'a collection holding the clip is disabled');
    assert.match((await studyItem.locator('.menu-hint').textContent()) ?? '', /^Added$/);
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('[role="menu"]:not([hidden])', { state: 'detached', timeout: 3000 }).catch(() => {});
    assert.equal(await openMenu.count(), 0, 'Esc closed the menu');

    // Rename, and while the editor is open another extension page adds a clip.
    await coll.locator('.menu-trigger').click();
    await openMenu.locator('[role="menuitem"]', { hasText: /^Rename$/ }).click();
    const renameInput = panel.locator('#collections-mount .cm-clips__rename input');
    await renameInput.waitFor({ timeout: 3000 });
    await panel.keyboard.type('Study notes');
    const other = await panel.context().newPage();
    const otherProblems = [];
    other.on('pageerror', (e) => otherProblems.push(e.message));
    try {
      await other.goto(panel.url(), { waitUntil: 'domcontentloaded' });
      const added = await other.evaluate(
        ({ id, vid }) =>
          chrome.runtime.sendMessage({
            type: 'CLIP_COLLECTION_ITEM_ADD',
            collectionId: id,
            item: { videoId: vid, startSec: 300, clipId: 'e2e-300', note: 'Added from another page' },
          }),
        { id: collectionId, vid: VIDEO_ID }
      );
      assert.ok(added?.ok, `CLIP_COLLECTION_ITEM_ADD failed: ${JSON.stringify(added)}`);
    } finally {
      await other.close();
    }
    assert.deepEqual(otherProblems, [], 'second extension page errors');
    await panel.bringToFront();
    await panel.waitForTimeout(500); // the CLIP_COLLECTIONS_UPDATED broadcast has arrived
    assert.equal(await renameInput.inputValue(), 'Study notes', 'the typed name survives the update');
    assert.equal(await panel.evaluate(() => document.activeElement?.closest('.cm-clips__rename') !== null), true, 'focus stays in the editor');
    await panel.keyboard.press('Enter');
    await coll.locator('.cm-clips__name', { hasText: /^Study notes$/ }).waitFor({ timeout: 5000 });
    assert.equal((await coll.locator('.cm-clips__count').textContent())?.trim(), '2 clips', 'the held update shows after saving');
    assert.equal(await coll.locator('.cm-clips__item').count(), 2);

    await panel.evaluate(() => document.getElementById('collections-panel')?.scrollIntoView({ block: 'start' }));
    await panel.waitForTimeout(300);
    await shot(panel, '23-library-collections.png');

    await coll.locator('.menu-trigger').click();
    await openMenu.locator('[role="menuitem"]', { hasText: /^Delete collection$/ }).click();
    const dialog = panel.locator('.confirm-dialog');
    await dialog.waitFor({ timeout: 3000 });
    assert.match((await dialog.textContent()) ?? '', /Study notes/);
    await dialog.locator('button', { hasText: /^Delete$/ }).click();
    await panel.waitForSelector('#collections-mount .empty-state', { timeout: 5000 });
    assert.equal(await coll.count(), 0, 'the collection is gone');
    const after = await panel.evaluate(async () => (await chrome.storage.local.get('chaptermind_clip_collections')).chaptermind_clip_collections);
    assert.equal(after?.collections?.length ?? 0, 0, 'deleted from storage');
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#collections-panel.hidden', { state: 'attached', timeout: 3000 });
    clean();
  });

  await step('Library: a bulk auto-tag job over seeded entries without an AI key ends readably, survives a reload, and is dismissed (#23)', async () => {
    const clean = noNewPanelProblems();
    // The digest step seeded four entries next to the kept video: five active videos in all.
    await panel.reload({ waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);
    await openLibrary();
    await panel.waitForFunction(() => document.querySelectorAll('#kb-list .lib-card').length >= 5, null, { timeout: 5000 });

    await scrollToEnd();
    await organize('kb-autotag-btn');
    const dialog = panel.locator('.confirm-dialog');
    await dialog.waitFor({ timeout: 3000 });
    assert.match((await dialog.textContent()) ?? '', /5 videos/);
    await dialog.locator('button', { hasText: /^Auto-tag$/ }).click();
    const row = panel.locator('#bulk-jobs .bulk-job');
    await row.first().waitFor({ timeout: 5000 });
    assert.equal(await row.count(), 1, 'one job row');
    await panel.waitForSelector('#bulk-jobs .bulk-job:is(.is-done, .is-failed)', { timeout: 15000 });
    await assertTopVisible('#bulk-jobs');
    const jobId = await row.getAttribute('data-job-id');
    const finished = await row.evaluate((el) => ({
      state: el.dataset.jobState,
      pill: el.querySelector('.pill')?.textContent?.trim() ?? '',
      summary: el.querySelector('.bulk-job-summary')?.textContent?.trim() ?? '',
      spinners: el.querySelectorAll('.job-spinner').length,
      cancel: el.querySelectorAll('.bulk-job-cancel').length,
    }));
    console.log(`       bulk job: ${JSON.stringify(finished)}`);
    assert.equal(finished.spinners, 0, 'no spinner on a finished row');
    assert.equal(finished.cancel, 0, 'no Cancel on a finished row');
    assert.ok(finished.summary.length > 0 && !/undefined|\[object|NaN/.test(finished.summary), `readable summary: ${finished.summary}`);
    // Without an AI engine the job stops with one clear reason instead of "done" with every item failed.
    assert.equal(finished.state, 'failed');
    assert.equal(finished.pill, 'Failed');
    assert.match(finished.summary, /^Stopped: .*AI engine/);
    const banner = await panel.$eval('#banner', (b) => ({ text: b.textContent?.trim() ?? '', cls: b.className }));
    console.log(`       banner: ${JSON.stringify(banner)}`);
    assert.ok(banner.cls.split(' ').includes('error') && !banner.cls.split(' ').includes('hidden'), 'an error banner tells what happened');

    const jobs = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'JOBS_GET' }));
    const stored = jobs?.jobs?.find((j) => j.id === jobId);
    assert.ok(stored, 'JOBS_GET lists the job');
    assert.equal(stored.state, finished.state, 'JOBS_GET has the same final state');
    assert.equal(stored.kind, 'kb-auto-tag-all');
    assert.equal(stored.total, 5);
    assert.match(stored.error ?? '', /AI engine/);

    await panel.evaluate(() => document.getElementById('bulk-jobs')?.scrollIntoView({ block: 'start' }));
    await panel.waitForTimeout(300);
    await shot(panel, '24-library-bulk-job.png');

    // A reopened panel still shows how the job ended.
    await panel.reload({ waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);
    await openLibrary();
    const again = panel.locator(`#bulk-jobs .bulk-job[data-job-id="${jobId}"]`);
    await again.waitFor({ timeout: 5000 });
    assert.equal((await again.locator('.bulk-job-summary').textContent())?.trim(), finished.summary, 'same summary after reload');

    await again.locator('[data-focus-key$=":dismiss"]').click();
    await again.waitFor({ state: 'detached', timeout: 3000 });
    assert.equal(await panel.$eval('#bulk-jobs', (b) => b.classList.contains('hidden')), true, 'the empty job area hides');
    assert.equal(await panel.evaluate(() => document.activeElement?.id), 'lib-organize-btn', 'focus goes back to Organize');
    // Dismissed stays dismissed when the panel opens again.
    await panel.reload({ waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);
    await openLibrary();
    await panel.waitForTimeout(500);
    assert.equal(await panel.$(`#bulk-jobs .bulk-job[data-job-id="${jobId}"]`), null, 'a dismissed row does not come back');
    clean();
  });

  await step('Library: Cancel stops a running bulk job and the worker reports it cancelled (#23)', async () => {
    const clean = noNewPanelProblems();
    const before = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.ok(before, 'settings readable');
    // A made-up key so the job gets past its AI-engine check. The service worker's AI request is
    // held open (never answered, never sent) until the job's abort signal fires.
    await sw.evaluate(() => {
      self.__cmHeldAi = [];
      if (!self.__cmHoldWrapped) {
        const prev = self.fetch;
        self.fetch = (input, init) => {
          const url = String(input?.url ?? input);
          if (self.__cmHoldAi && url.startsWith('https://api.openai.com/') && String(init?.body ?? '').includes('standardize tags')) {
            self.__cmHeldAi.push(url);
            return new Promise((_, reject) => {
              const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
              if (init?.signal?.aborted) abort();
              init?.signal?.addEventListener('abort', abort, { once: true });
            });
          }
          return prev(input, init);
        };
        self.__cmHoldWrapped = true;
      }
      self.__cmHoldAi = true;
    });
    const saved = await panel.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SETTINGS_SAVE', settings: { apiProvider: 'openai', apiKey: 'e2e-placeholder-key' } })
    );
    assert.equal(saved?.settings?.apiProvider, 'openai', 'provider stored');
    try {
      await openLibrary();
      await organize('kb-autotag-btn');
      const dialog = panel.locator('.confirm-dialog');
      await dialog.waitFor({ timeout: 3000 });
      await dialog.locator('button', { hasText: /^Auto-tag$/ }).click();
      const row = panel.locator('#bulk-jobs .bulk-job.is-running');
      await row.waitFor({ timeout: 5000 });
      for (let i = 0; i < 20 && (await sw.evaluate(() => self.__cmHeldAi.length)) === 0; i++) await panel.waitForTimeout(150);
      assert.equal(await sw.evaluate(() => self.__cmHeldAi.length), 1, 'the AI request is in flight');
      const jobId = await row.getAttribute('data-job-id');
      assert.ok(await row.locator('.job-spinner').count(), 'a running row shows its spinner');
      const running = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'JOBS_GET' }));
      assert.equal(running.jobs.find((j) => j.id === jobId)?.state, 'running');
      await panel.waitForTimeout(300);
      await shot(panel, '24b-library-bulk-job-running.png');

      await row.locator('.bulk-job-cancel').click();
      const cancelled = panel.locator(`#bulk-jobs .bulk-job.is-cancelled[data-job-id="${jobId}"]`);
      await cancelled.waitFor({ timeout: 5000 });
      assert.equal(await cancelled.locator('.job-spinner').count(), 0, 'no spinner after Cancel');
      assert.equal((await cancelled.locator('.pill').textContent())?.trim(), 'Cancelled');
      const summary = ((await cancelled.locator('.bulk-job-summary').textContent()) ?? '').trim();
      assert.ok(summary && !/undefined|NaN/.test(summary), `readable summary: ${summary}`);
      const jobs = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'JOBS_GET' }));
      const stored = jobs.jobs.find((j) => j.id === jobId);
      assert.equal(stored?.state, 'cancelled', 'JOBS_GET reports cancelled');
      await panel.waitForTimeout(500);
      assert.equal((await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'JOBS_GET' }))).jobs.find((j) => j.id === jobId)?.state, 'cancelled', 'stays cancelled');
      assert.equal(await sw.evaluate(() => self.__cmHeldAi.length), 1, 'no further AI request after Cancel');
      await shot(panel, '24c-library-bulk-job-cancelled.png');
      await cancelled.locator('[data-focus-key$=":dismiss"]').click();
      await cancelled.waitFor({ state: 'detached', timeout: 3000 });
    } finally {
      await sw.evaluate(() => {
        self.__cmHoldAi = false;
      });
      await panel.evaluate(
        (s) =>
          chrome.runtime.sendMessage({
            type: 'SETTINGS_SAVE',
            settings: { apiProvider: s.apiProvider, apiKey: s.apiKey ?? '', providerKeys: { openai: s.providerKeys?.openai ?? '' } },
          }),
        before
      );
    }
    const restored = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.equal(restored?.apiProvider, before.apiProvider, 'provider restored');
    assert.equal(restored?.apiKey ?? '', before.apiKey ?? '', 'no key left behind');
    assert.equal(restored?.providerKeys?.openai ?? '', before.providerKeys?.openai ?? '', 'no OpenAI key left behind');
    clean();
  });

  await step('Snap frame (preview): hidden by default; without a picture or permission it explains and sends nothing; a failed capture offers a screenshot and a pasted image; a stubbed Worker reply is stored, listed and removed (#31)', async () => {
    const clean = noNewPanelProblems();
    const frameVideoId = 'cmFrameFix01';
    const before = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.ok(before, 'settings readable');
    assert.equal(before.frameArtifactsEnabled, false, 'the preview is off by default');
    await seedEntries([fixtureEntry(frameVideoId, 'Frame fixture video', Date.now())]);
    // The service worker cannot be route-mocked: wrap its fetch (same seam as the Cancel step).
    // Only POST /frame-artifact on the made-up e2e endpoint is answered; it is counted either way.
    await sw.evaluate(() => {
      self.__cmFrameCalls = [];
      if (!self.__cmFrameWrapped) {
        const prev = self.fetch;
        self.fetch = (input, init) => {
          const url = String(input?.url ?? input);
          if (url.startsWith('https://rag.e2e.test/')) {
            self.__cmFrameCalls.push({ url, body: String(init?.body ?? '') });
            if (url === 'https://rag.e2e.test/frame-artifact') {
              const reply = { ok: true, kind: 'code', text: 'fn main() {\n  println!("hi");\n}', summary: 'A Rust main function', model: 'stub' };
              return Promise.resolve(new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } }));
            }
          }
          return prev(input, init);
        };
        self.__cmFrameWrapped = true;
      }
    });
    const frameCalls = () => sw.evaluate(() => self.__cmFrameCalls.length);
    const bannerText = async () => (await panel.textContent('#banner .banner-text'))?.trim() ?? '';
    const saveSettings = (s) => panel.evaluate((x) => chrome.runtime.sendMessage({ type: 'SETTINGS_SAVE', settings: x }), s);
    const openMore = async () => {
      await panel.click('#now-more-btn');
      await panel.waitForSelector('#now-more-menu:not([hidden])', { timeout: 3000 });
    };
    const webp = 'data:image/webp;base64,' + Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0, 0, 0, 0]).toString('base64');
    const failureText = () => panel.evaluate(() => document.querySelector('#frame-artifact-box.frame-failure .frame-failure-text')?.textContent ?? '');
    const failureActions = () =>
      panel.$$eval('#frame-artifact-box.frame-failure .frame-failure-action', (els) => els.map((e) => e.textContent?.trim() ?? ''));
    const waitFailure = (re) =>
      panel.waitForFunction(
        (src) => new RegExp(src).test(document.querySelector('#frame-artifact-box.frame-failure .frame-failure-text')?.textContent ?? ''),
        re.source,
        { timeout: 5000 }
      );
    const ytTab = () => panel.evaluate(async () => (await chrome.tabs.query({ url: 'https://www.youtube.com/watch*' }))[0]?.id);
    /** Decoded size and top-left colour of a data URL image (in the panel). */
    const imageInfo = (dataUrl) =>
      panel.evaluate(async (d) => {
        const bm = await createImageBitmap(await (await fetch(d)).blob());
        const c = new OffscreenCanvas(bm.width, bm.height);
        const ctx = c.getContext('2d');
        ctx.drawImage(bm, 0, 0);
        const px = [...ctx.getImageData(4, 4, 1, 1).data].slice(0, 3);
        return { width: bm.width, height: bm.height, px };
      }, dataUrl);
    const fixtureBefore = (await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_GET', videoId: id }), VIDEO_ID))?.entry ?? null;
    const create = () =>
      panel.evaluate(
        ({ id, img }) => chrome.runtime.sendMessage({ type: 'FRAME_ARTIFACT_CREATE', videoId: id, timeSec: 75.2, dataUrl: img, title: 'Frame fixture video' }),
        { id: frameVideoId, img: webp }
      );
    try {
      await panel.bringToFront();
      await panel.click('.tab[data-tab="watching"]');
      await openMore();
      assert.equal(await panel.$eval('#snap-frame-menu-item', (el) => el.hidden), true, 'no Snap frame item while the setting is off');
      await panel.keyboard.press('Escape');
      assert.equal((await create())?.code, 'disabled', 'the service worker refuses while the setting is off');

      // On, but no search index: guidance with a way to the settings; nothing captured or sent.
      assert.equal((await saveSettings({ frameArtifactsEnabled: true }))?.settings?.frameArtifactsEnabled, true);
      await panel.waitForFunction(() => document.getElementById('snap-frame-menu-item')?.hidden === false, null, { timeout: 3000 });
      await openMore();
      await panel.click('#snap-frame-menu-item');
      await panel.waitForSelector('#banner.error', { timeout: 3000 });
      assert.match(await bannerText(), /needs the search index/);
      assert.equal((await panel.textContent('#banner .banner-action'))?.trim(), 'Search index settings');

      // Search index on: the fixture <video> plays a silent WAV, so there is no picture to capture.
      await saveSettings({ ragEnabled: true, ragEndpointUrl: 'https://rag.e2e.test', ragAutoIndex: false });
      await panel.waitForTimeout(300); // let SETTINGS_UPDATED reach the panel store
      await panel.evaluate(() => document.getElementById('banner')?.classList.add('hidden'));
      await openMore();
      await panel.click('#snap-frame-menu-item');
      // not-ready: the failure card says what happened, and "Try again" is the next step.
      await waitFailure(/no picture to capture/);
      assert.deepEqual(await failureActions(), ['Try again'], 'not-ready offers Try again');
      assert.equal(await panel.$eval('#frame-artifact-box', (b) => Boolean(b.querySelector('.frame-text'))), false, 'no result card');
      assert.equal(await panel.$eval('#paste-frame-menu-item', (el) => el.hidden), false, 'Paste frame image is in More while the preview is on');

      // A protected video (black frame), simulated in the panel: the YouTube tab is asked for
      // CAPTURE_FRAME and answers "blank". The card explains it and offers both alternatives.
      await panel.evaluate(() => {
        self.__cmOrigTabSend = chrome.tabs.sendMessage;
        chrome.tabs.sendMessage = function (tabId, msg, ...rest) {
          if (msg?.type === 'CAPTURE_FRAME') {
            const reply = { ok: false, code: 'blank', error: 'stub' };
            const cb = rest.find((a) => typeof a === 'function');
            if (cb) return void cb(reply);
            return Promise.resolve(reply);
          }
          return self.__cmOrigTabSend.call(chrome.tabs, tabId, msg, ...rest);
        };
      });
      await openMore();
      await panel.click('#snap-frame-menu-item');
      await waitFailure(/protected \(DRM\)/);
      assert.deepEqual(await failureActions(), ['Screenshot the player', 'Paste image'], 'a black frame offers both alternatives');
      assert.equal(await panel.evaluate(() => document.activeElement?.textContent?.trim()), 'Screenshot the player', 'focus moves to the first action');
      await panel.locator('#frame-artifact-box').scrollIntoViewIfNeeded();
      await shot(panel, '25a-snap-frame-failure.png');
      assert.equal(await frameCalls(), 0, 'nothing sent for a failed capture');

      // The e2e endpoint has no granted host permission: refused before any request.
      const denied = await create();
      assert.equal(denied?.code, 'permission', JSON.stringify(denied));
      assert.equal(await frameCalls(), 0, 'no request without permission or picture');

      // Grant it inside the service worker only (a real grant needs a user gesture), then the
      // stubbed Worker reply is stored on the entry as text only.
      const granted = await sw.evaluate(async () => {
        self.__cmOrigContains = chrome.permissions.contains;
        try {
          chrome.permissions.contains = async () => true;
        } catch {}
        return chrome.permissions.contains({ origins: ['https://rag.e2e.test/*'] });
      });
      assert.equal(granted, true, 'permission check stubbed in the service worker');
      const ok = await create();
      assert.equal(ok?.ok, true, JSON.stringify(ok));
      assert.equal(ok.artifact.kind, 'code');
      const sent = await sw.evaluate(() => self.__cmFrameCalls);
      assert.equal(sent.length, 1, 'one POST /frame-artifact');
      assert.deepEqual(JSON.parse(sent[0].body), { videoId: frameVideoId, timeSec: 75.2, dataUrl: webp, title: 'Frame fixture video' });
      const stored = (await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_GET', videoId: id }), frameVideoId))?.entry;
      assert.equal(stored?.frameArtifacts?.length, 1);
      assert.ok(!JSON.stringify(stored).includes('data:image'), 'the image is not stored');

      // Library: the expanded card lists the frame with a seek link; Remove deletes it.
      await openLibrary();
      const card = panel.locator(`#kb-list .lib-card[data-video-id="${frameVideoId}"]`);
      await card.waitFor({ timeout: 5000 });
      const toggle = card.locator('.lib-card-toggle');
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      const row = card.locator('.frame-row');
      await row.waitFor({ timeout: 3000 });
      assert.equal((await row.locator('.frame-seek').textContent())?.trim(), '1:15');
      assert.match((await row.locator('.frame-text').textContent()) ?? '', /println!/);
      await row.scrollIntoViewIfNeeded();
      await shot(panel, '25-library-frame-artifact.png');
      await row.locator('.frame-remove-btn').click();
      await card.locator('.frame-row').waitFor({ state: 'detached', timeout: 3000 });
      const after = (await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_GET', videoId: id }), frameVideoId))?.entry;
      assert.equal(after?.frameArtifacts?.length ?? 0, 0, 'removed from the entry');

      // ---- Screenshot of the tab, cropped to the player (service worker, real OffscreenCanvas).
      await panel.click('.tab[data-tab="watching"]');
      const tabId = await ytTab();
      assert.ok(tabId, 'YouTube tab found');
      await yt.bringToFront();
      // Real chrome.tabs.captureVisibleTab with no right-click (no activeTab grant): recorded, not
      // asserted; Chrome documents that it needs activeTab or <all_urls>.
      const real = await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'FRAME_SCREENSHOT_CREATE', tabId: id }), tabId);
      console.log(`       real captureVisibleTab without a context-menu grant: ${real?.ok ? 'captured' : real?.code}`);
      const geo = await yt.evaluate(() => {
        const r = document.querySelector('video').getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, t: document.querySelector('video').currentTime };
      });
      // captureVisibleTab itself is stubbed with a synthetic PNG of the viewport: a white page with
      // a dark-blue "player" (or a black one), at devicePixelRatio. Everything after it is real.
      const stubShot = (black) =>
        sw.evaluate(
          ({ g, black }) => {
            self.__cmOrigCapture ??= chrome.tabs.captureVisibleTab;
            chrome.tabs.captureVisibleTab = async () => {
              const w = Math.round(g.vw * g.dpr);
              const h = Math.round(g.vh * g.dpr);
              const c = new OffscreenCanvas(w, h);
              const ctx = c.getContext('2d');
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, w, h);
              ctx.fillStyle = black ? '#000000' : '#123456';
              ctx.fillRect(g.x * g.dpr, g.y * g.dpr, g.w * g.dpr, g.h * g.dpr);
              if (!black) {
                ctx.fillStyle = '#ffffff';
                ctx.font = `${Math.round(40 * g.dpr)}px monospace`;
                ctx.fillText('fn main() {}', (g.x + 40) * g.dpr, (g.y + 120) * g.dpr);
              }
              const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
              let bin = '';
              for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              return `data:image/png;base64,${btoa(bin)}`;
            };
          },
          { g: geo, black }
        );
      await stubShot(true);
      const blackShot = await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'FRAME_SCREENSHOT_CREATE', tabId: id }), tabId);
      assert.equal(blackShot?.code, 'screenshot-blank', `a black player is reported, not sent: ${JSON.stringify(blackShot)}`);
      const callsBeforeShot = await frameCalls();
      await stubShot(false);
      const goodShot = await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'FRAME_SCREENSHOT_CREATE', tabId: id }), tabId);
      assert.equal(goodShot?.ok, true, `screenshot path stores the artifact: ${JSON.stringify(goodShot)?.slice(0, 300)}`);
      const shotCall = (await sw.evaluate(() => self.__cmFrameCalls)).at(-1);
      assert.equal(await frameCalls(), callsBeforeShot + 1, 'one POST for the screenshot');
      const shotBody = JSON.parse(shotCall.body);
      assert.equal(shotBody.videoId, VIDEO_ID);
      assert.match(shotBody.dataUrl, /^data:image\/webp;base64,/);
      assert.ok(Math.abs(shotBody.timeSec - geo.t) < 2, `screenshot time ${shotBody.timeSec} ~ video time ${geo.t}`);
      const shotImg = await imageInfo(shotBody.dataUrl);
      assert.equal(shotImg.width, Math.min(1280, Math.round(geo.w * geo.dpr)), `cropped to the player width: ${JSON.stringify(shotImg)}`);
      assert.ok(shotImg.px.every((v, i) => Math.abs(v - [0x12, 0x34, 0x56][i]) < 24), `crop starts inside the player, not on the white page: ${shotImg.px}`);
      console.log(`       screenshot crop: ${shotImg.width}x${shotImg.height} WebP from a ${Math.round(geo.vw * geo.dpr)}x${Math.round(geo.vh * geo.dpr)} screenshot (dpr ${geo.dpr})`);

      // ---- Paste image: from the failure card, a text-only paste explains, an image paste is read.
      await panel.bringToFront();
      await openMore();
      await panel.click('#snap-frame-menu-item');
      await waitFailure(/protected \(DRM\)/);
      await panel.click('#frame-artifact-box .frame-failure-action:has-text("Paste image")');
      await panel.waitForSelector('#frame-paste-zone', { timeout: 3000 });
      assert.equal(await panel.evaluate(() => document.activeElement?.id), 'frame-paste-zone', 'the paste box has focus');
      await panel.locator('#frame-artifact-box').scrollIntoViewIfNeeded();
      await shot(panel, '25b-snap-frame-paste.png');
      await panel.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'not a picture');
        document.getElementById('frame-paste-zone').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await waitFailure(/no picture to paste/);
      assert.deepEqual(await failureActions(), ['Paste image']);
      await panel.click('#frame-artifact-box .frame-failure-action');
      await panel.waitForSelector('#frame-paste-zone', { timeout: 3000 });
      const callsBeforePaste = await frameCalls();
      await panel.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 1600;
        c.height = 900;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#123456';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = '#ffffff';
        ctx.font = '64px monospace';
        ctx.fillText('println!("hi");', 80, 200);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'screenshot.png', { type: 'image/png' }));
        document.getElementById('frame-paste-zone').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await panel.waitForFunction(() => /println!/.test(document.querySelector('#frame-artifact-box .frame-text')?.textContent ?? ''), null, { timeout: 8000 });
      assert.match(await bannerText(), /Saved the code at/);
      assert.equal(await frameCalls(), callsBeforePaste + 1, 'one POST for the pasted image');
      const pasteBody = JSON.parse((await sw.evaluate(() => self.__cmFrameCalls)).at(-1).body);
      assert.equal(pasteBody.videoId, VIDEO_ID, 'the current video');
      const ytTime = await videoTime(yt);
      assert.ok(Math.abs(pasteBody.timeSec - ytTime) < 3, `pasted at the current time: ${pasteBody.timeSec} vs ${ytTime}`);
      const pasteImg = await imageInfo(pasteBody.dataUrl);
      assert.deepEqual([pasteImg.width, pasteImg.height], [1280, 720], 'downsized to FRAME_MAX_WIDTH, WebP');
      assert.match(pasteBody.dataUrl, /^data:image\/webp;base64,/);
      const fixtureAfter = (await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_GET', videoId: id }), VIDEO_ID))?.entry;
      const ids = (fixtureAfter?.frameArtifacts ?? []).map((a) => a.id);
      assert.ok(ids.includes(goodShot.artifact.id), 'screenshot artifact stored');
      assert.ok(ids.length >= 2, 'pasted artifact stored');
      assert.ok(!JSON.stringify(fixtureAfter).includes('data:image'), 'no image stored');
      await shot(panel, '25c-snap-frame-pasted.png');
    } finally {
      await panel.evaluate(() => {
        if (self.__cmOrigTabSend) chrome.tabs.sendMessage = self.__cmOrigTabSend;
        document.querySelector('#frame-artifact-box .frame-close-btn')?.click();
      });
      await sw.evaluate(() => {
        if (self.__cmOrigCapture) chrome.tabs.captureVisibleTab = self.__cmOrigCapture;
      });
      // Leave the fixture video as it was: drop it if Snap frame created it, else drop the new frames.
      const fixtureNow = (await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_GET', videoId: id }), VIDEO_ID))?.entry;
      if (fixtureNow && !fixtureBefore) {
        await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_DELETE', videoId: id }), VIDEO_ID);
      } else if (fixtureNow) {
        const keep = new Set((fixtureBefore.frameArtifacts ?? []).map((a) => a.id));
        for (const a of fixtureNow.frameArtifacts ?? []) {
          if (!keep.has(a.id)) await panel.evaluate(({ id, aid }) => chrome.runtime.sendMessage({ type: 'FRAME_ARTIFACT_DELETE', videoId: id, artifactId: aid }), { id: VIDEO_ID, aid: a.id });
        }
      }
      await sw.evaluate(() => {
        if (self.__cmOrigContains) {
          try {
            chrome.permissions.contains = self.__cmOrigContains;
          } catch {}
        }
      });
      await saveSettings({
        frameArtifactsEnabled: false,
        ragEnabled: before.ragEnabled,
        ragEndpointUrl: before.ragEndpointUrl,
        ragAutoIndex: before.ragAutoIndex,
      });
      await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_DELETE', videoId: id }), frameVideoId);
      await panel.click('.tab[data-tab="watching"]');
    }
    const restored = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.equal(restored?.frameArtifactsEnabled, false, 'preview off again');
    assert.equal(restored?.ragEndpointUrl ?? '', before.ragEndpointUrl ?? '', 'endpoint restored');
    clean();
  });

  await step('Limits tab: rows render from a stubbed Worker reply; an old Worker asks for a redeploy', async () => {
    const clean = noNewPanelProblems();
    const WORKER = 'https://cm-limits.example.workers.dev';
    const before = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.ok(before, 'settings readable');
    // The service worker's GET /limits is answered here (never sent); the optional host permission
    // for the made-up Worker origin is reported as granted only while this step runs.
    await sw.evaluate((worker) => {
      self.__cmLimitsCalls = [];
      self.__cmLimitsStatus = 200;
      self.__cmLimitsUsage = null;
      self.__cmLimitsOn = true;
      if (!self.__cmLimitsWrapped) {
        const prevFetch = self.fetch;
        self.fetch = (input, init) => {
          const url = String(input?.url ?? input);
          if (self.__cmLimitsOn && url.startsWith(`${worker}/`)) {
            self.__cmLimitsCalls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
            const body =
              self.__cmLimitsStatus === 404
                ? { ok: false, error: 'Not found' }
                : {
                    ok: true,
                    version: 1,
                    serverTime: Date.now(),
                    d1: { sizeBytes: 460 * 1024 * 1024, videoCount: 12, chunkCount: 340, kbEntryCount: 12 },
                    workersAi: { day: new Date().toISOString().slice(0, 10), calls: 37, counterAvailable: true, neuronsReported: false },
                    github: { configured: false },
                    // A Worker with CF_ANALYTICS_TOKEN + CF_ACCOUNT_ID adds this; an older one sends nothing.
                    ...(self.__cmLimitsUsage ? { cloudflareUsage: self.__cmLimitsUsage } : {}),
                  };
            return Promise.resolve(
              new Response(JSON.stringify(body), { status: self.__cmLimitsStatus, headers: { 'content-type': 'application/json' } })
            );
          }
          return prevFetch(input, init);
        };
        const prevContains = chrome.permissions.contains.bind(chrome.permissions);
        chrome.permissions.contains = (perm, cb) => {
          const ours = self.__cmLimitsOn && (perm?.origins ?? []).every((o) => o.startsWith(worker));
          const p = ours ? Promise.resolve(true) : prevContains(perm);
          if (typeof cb === 'function') p.then(cb);
          return p;
        };
        self.__cmLimitsWrapped = true;
      }
    }, WORKER);
    const saved = await panel.evaluate(
      (w) => chrome.runtime.sendMessage({ type: 'SETTINGS_SAVE', settings: { ragEndpointUrl: w, ragApiKey: 'e2e-placeholder-rag-key' } }),
      WORKER
    );
    assert.equal(saved?.settings?.ragEndpointUrl, WORKER, 'Worker URL stored');
    try {
      await panel.bringToFront();
      await panel.click('.tab[data-tab="limits"]');
      assert.equal(await selectedTab(), 'limits');
      await panel.waitForSelector('#limits-list .limit-row[data-limit-id="cf-d1-size"]', { timeout: 8000 });
      const rows = await panel.$$eval('#limits-list .limit-row', (els) =>
        els.map((e) => ({
          id: e.dataset.limitId,
          state: e.dataset.state,
          usage: e.querySelector('.limit-usage')?.textContent?.trim() ?? '',
          label: e.querySelector('.limit-state')?.textContent?.trim() ?? '',
          note: e.querySelector('.limit-note')?.textContent ?? '',
        }))
      );
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      console.log(`       limits rows: ${rows.map((r) => `${r.id}=${r.state}${r.usage ? ` (${r.usage})` : ''}`).join(', ')}`);
      assert.deepEqual(
        byId['cf-d1-size'] && { state: byId['cf-d1-size'].state, usage: byId['cf-d1-size'].usage, label: byId['cf-d1-size'].label },
        { state: 'nearly-out', usage: '460 MB / 500 MB', label: 'Nearly out' }
      );
      assert.equal(byId['cf-ai-calls']?.usage, '37');
      assert.match(byId['cf-ai-calls']?.note ?? '', /does not report neurons/);
      assert.equal(byId['cf-requests']?.state, 'not-measured');
      assert.match(byId['cf-requests']?.note ?? '', /Cloudflare does not report this to the Worker/);
      for (const id of ['browser-local', 'browser-session', 'browser-unsaved', 'browser-library', 'gh-ext']) {
        assert.ok(byId[id], `row ${id} rendered`);
      }
      assert.equal(byId['gh-ext'].state, 'off', 'GitHub is not set up in the test profile');
      assert.match(byId['browser-local'].usage, /B \/ 10 MB$/);
      assert.match((await panel.textContent('#limits-checked')) ?? '', /^Last checked/);
      assert.match((await panel.textContent('#limits-summary')) ?? '', /1 nearly out/);
      const meter = await panel.$eval('.limit-row[data-limit-id="cf-d1-size"] [role="meter"]', (m) => m.getAttribute('aria-valuenow'));
      assert.equal(meter, '92');
      const calls = await sw.evaluate(() => self.__cmLimitsCalls);
      assert.deepEqual(calls, [{ url: `${WORKER}/limits`, auth: 'Bearer e2e-placeholder-rag-key' }]);
      assert.equal(JSON.stringify(rows).includes('e2e-placeholder-rag-key'), false, 'the key never reaches the panel');
      await panel.evaluate(() => window.scrollTo(0, 0));
      await shot(panel, '25-limits.png');

      // A Worker with an analytics token: the daily Cloudflare quotas become meters.
      await sw.evaluate(() => {
        self.__cmLimitsUsage = {
          configured: true,
          available: true,
          day: new Date().toISOString().slice(0, 10),
          scope: 'account',
          plan: 'unknown',
          measuredAt: Date.now(),
          workerRequests: 1234,
          d1RowsRead: 812345,
          d1RowsWritten: 4321,
          neuronsAvailable: true,
          neurons: 8340,
        };
      });
      await panel.click('#limits-refresh-btn');
      await panel.waitForSelector('#limits-list .limit-row[data-limit-id="cf-ai-neurons"][data-state="close"]', { timeout: 8000 });
      const measured = await panel.$$eval('#limits-list .limit-row', (els) =>
        Object.fromEntries(
          els.map((e) => [
            e.dataset.limitId,
            {
              state: e.dataset.state,
              usage: e.querySelector('.limit-usage')?.textContent?.trim() ?? '',
              label: e.querySelector('.limit-state')?.textContent?.trim() ?? '',
              note: e.querySelector('.limit-note')?.textContent ?? '',
              meter: e.querySelector('[role="meter"]')?.getAttribute('aria-valuenow') ?? null,
            },
          ])
        )
      );
      console.log(
        `       measured: ${['cf-ai-neurons', 'cf-requests', 'cf-d1-rows-read', 'cf-d1-rows-written'].map((id) => `${id}=${measured[id]?.state} (${measured[id]?.usage})`).join(', ')}`
      );
      assert.deepEqual(
        { state: measured['cf-ai-neurons']?.state, usage: measured['cf-ai-neurons']?.usage, label: measured['cf-ai-neurons']?.label, meter: measured['cf-ai-neurons']?.meter },
        { state: 'close', usage: '8,340 / 10,000', label: 'Getting close', meter: '83' }
      );
      assert.match(measured['cf-ai-neurons'].note, /compared with the Free allowance/);
      assert.deepEqual(
        { state: measured['cf-requests']?.state, usage: measured['cf-requests']?.usage },
        { state: 'ok', usage: '1,234 / 100,000' }
      );
      assert.equal(measured['cf-d1-rows-read']?.usage, '812,345 / 5,000,000');
      assert.equal(measured['cf-d1-rows-written']?.usage, '4,321 / 100,000');
      assert.equal(measured['cf-d1-rows'], undefined, 'the combined not-reported D1 row is replaced');
      assert.equal(measured['cf-ai-calls']?.usage, '37', 'the call counter row stays');
      assert.match((await panel.textContent('#limits-summary')) ?? '', /1 nearly out/);
      await panel.$eval('.limit-row[data-limit-id="cf-ai-neurons"]', (e) => e.scrollIntoView({ block: 'center' }));
      await shot(panel, '25c-limits-cloudflare-usage.png');

      // The requests / D1 query failed upstream: those rows say so; the neurons meter and the rest still render.
      await sw.evaluate(() => {
        self.__cmLimitsUsage = {
          configured: true,
          day: new Date().toISOString().slice(0, 10),
          measuredAt: Date.now(),
          available: false,
          error: 'Cloudflare analytics answered HTTP 429',
          workerRequests: null,
          d1RowsRead: null,
          d1RowsWritten: null,
          neuronsAvailable: true,
          neurons: 8340,
        };
      });
      await panel.click('#limits-refresh-btn');
      await panel.waitForSelector('#limits-list .limit-row[data-limit-id="cf-requests"][data-state="error"]', { timeout: 8000 });
      const down = await panel.$eval('#limits-list .limit-row[data-limit-id="cf-requests"]', (e) => ({
        label: e.querySelector('.limit-state')?.textContent?.trim() ?? '',
        note: e.querySelector('.limit-note')?.textContent ?? '',
      }));
      assert.equal(down.label, 'Analytics unavailable');
      assert.match(down.note, /Cloudflare analytics unavailable \(Cloudflare analytics answered HTTP 429\)/);
      assert.ok(await panel.$('#limits-list .limit-row[data-limit-id="cf-d1-size"]'), 'other Worker rows still shown');
      assert.equal(
        await panel.$eval('#limits-list .limit-row[data-limit-id="cf-ai-neurons"]', (e) => e.dataset.state),
        'close',
        'the neurons meter does not depend on the other query'
      );
      await sw.evaluate(() => {
        self.__cmLimitsUsage = null;
      });

      // A Worker deployed before /limits answers 404: one clear row, no error banner.
      await sw.evaluate(() => {
        self.__cmLimitsStatus = 404;
      });
      await panel.click('#limits-refresh-btn');
      await panel.waitForSelector('#limits-list .limit-row[data-limit-id="cf-worker"]', { timeout: 8000 });
      const old = await panel.$eval('#limits-list .limit-row[data-limit-id="cf-worker"]', (e) => ({
        state: e.dataset.state,
        label: e.querySelector('.limit-state')?.textContent?.trim() ?? '',
        note: e.querySelector('.limit-note')?.textContent ?? '',
      }));
      assert.equal(old.state, 'error');
      assert.equal(old.label, 'Needs redeploy');
      assert.match(old.note, /Worker needs redeploy/);
      assert.equal(await panel.$('#limits-list .limit-row[data-limit-id="cf-d1-size"]'), null, 'no stale Worker rows');
      assert.equal(await panel.$eval('#banner', (b) => b.classList.contains('hidden')), true, 'no banner');
      await shot(panel, '25b-limits-old-worker.png');
    } finally {
      await sw.evaluate(() => {
        self.__cmLimitsOn = false;
      });
      await panel.evaluate(
        (s) => chrome.runtime.sendMessage({ type: 'SETTINGS_SAVE', settings: { ragEndpointUrl: s.ragEndpointUrl ?? '', ragApiKey: s.ragApiKey ?? '' } }),
        before
      );
    }
    const restored = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.equal(restored?.ragEndpointUrl ?? '', before.ragEndpointUrl ?? '', 'Worker URL restored');
    assert.equal(restored?.ragApiKey ?? '', before.ragApiKey ?? '', 'no Worker key left behind');
    clean();
  });

  await step('glyph-only buttons have accessible names and focus is visible (U-6, U-17)', async () => {
    await panel.click('.tab[data-tab="watching"]');
    const unnamed = await panel.$$eval('button', (els) =>
      els
        .filter((b) => b.offsetParent !== null)
        .filter((b) => !/[\p{L}\p{N}]/u.test(b.textContent ?? '') && !b.getAttribute('aria-label'))
        .map((b) => b.outerHTML.slice(0, 120))
    );
    assert.deepEqual(unnamed, [], 'visible glyph-only buttons without aria-label');
    await panel.focus('.tab[aria-selected="true"]');
    await panel.keyboard.press('Tab');
    const outline = await panel.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
    assert.notEqual(outline, 'none', 'focused control shows an outline');
  });

  await step('Adaptive Spaces Studio (studio.html): FULL vs SIMPLE complexity, Mermaid SVG preview, Stance bar, Focus Mode & AI Routes', async () => {
    const now = Date.now();
    const studioEntries = [
      {
        ...fixtureEntry('devAgentFlow1', 'Production Coding Agents: Spec-First Verification Loop', now - 1000),
        channelName: 'Anthropic Engineering',
        spaceId: 'dev',
        watchStatus: 'want',
        stance: 'adopt',
        myTake: 'Core 6-step pipeline for overnight agent runs with strict verification.',
        tldr: 'Keep agents reliable by separating triage, spec, implementation, verification, review, and shipping into gated steps with deterministic test harnesses.',
        knowledgeCards: [
          {
            id: 'card-mm-1',
            kind: 't3',
            title: 'Agent Delivery Pipeline',
            body: 'Standard gated delivery flow for autonomous coding tasks.',
            code: 'graph LR\n  Triage --> Spec --> Implement --> Verify --> Review --> Ship',
            ts: '04:12',
          },
          {
            id: 'card-rule-1',
            kind: 't1',
            title: 'Verify Before Commit',
            body: 'Always run typecheck, unit tests, build, and offline E2E before committing any milestone.',
            ts: '08:30',
          },
        ],
        frameArtifacts: [
          {
            id: 'art-diag-1',
            timeSec: 252,
            kind: 'diagram',
            summary: 'Six-Stage Agent Harness Flow',
            text: 'graph LR\n  Triage --> Spec --> Implement --> Verify --> Review --> Ship',
            createdAt: now,
          },
        ],
      },
      {
        ...fixtureEntry('bDeg7BJWVFU', 'Chad Fowler: Throw Away the Code', now - 2000),
        channelName: 'Tech Talks Live',
        spaceId: 'dev',
        watchStatus: 'tldr_only',
        stance: 'disagree',
        myTake: 'Disagree: regenerating code blindly erodes domain invariants and regression guarantees.',
        tldr: 'Argues teams should treat generated source code as disposable and regenerate modules from prompts instead of maintaining them.',
        knowledgeCards: [],
      },
      {
        ...fixtureEntry('finMacro01', 'Unit Economics & Cash Flow Discipline for Bootstrapped SaaS', now - 3000),
        channelName: 'Founder Finance',
        spaceId: 'finance',
        watchStatus: 'want',
        stance: 'adopt',
        myTake: 'Track payback period and net dollar retention monthly.',
        tldr: 'Focus on gross margin, CAC payback under 6 months, and predictable recurring cash reserves before hiring ahead of revenue.',
        knowledgeCards: [
          {
            id: 'card-fin-1',
            kind: 't1',
            title: 'Keep CAC Payback Under 6 Months',
            body: 'Avoid scaling paid acquisition until organic retention proves product-market fit.',
            ts: '05:10',
          },
        ],
      },
      {
        ...fixtureEntry('mindSpeak01', 'Executive Presence: Pause Before Answering Hard Questions', now - 4000),
        channelName: 'Clear Speaking Lab',
        spaceId: 'mindset',
        watchStatus: 'watched',
        stance: 'adopt',
        myTake: 'A 2-second silent pause signals calm authority far better than filler words.',
        tldr: 'Replace filler words with a deliberate two-second pause, answer the headline first, and land each point with downward vocal inflection.',
        knowledgeCards: [
          {
            id: 'card-mind-1',
            kind: 't1',
            title: 'Headline First, Pause Two Seconds',
            body: 'Take two silent seconds to structure your core thesis before speaking in high-stakes rooms.',
            ts: '03:18',
          },
        ],
      },
    ];

    await seedEntries(studioEntries);
    const studioErrors = [];
    const studio = await context.newPage();
    await studio.setViewportSize({ width: 1366, height: 900 });
    studio.on('pageerror', (e) => studioErrors.push(`pageerror: ${e.message}`));
    studio.on('console', (m) => {
      if (m.type() === 'error') studioErrors.push(`console: ${m.text()}`);
    });

    try {
      await studio.goto(`chrome-extension://${extensionId}/studio.html`, { waitUntil: 'domcontentloaded' });
      await studio.waitForSelector('.vrow', { timeout: 8000 });

      // 1) Dev Space (FULL): Diagrams Vault nav visible, stance bar rendered
      assert.equal(await studio.textContent('#nav-complexity-tag'), 'FULL');
      assert.equal(await studio.$eval('#nav-vault-btn', (el) => getComputedStyle(el).display !== 'none'), true);
      await studio.waitForTimeout(250);
      await shot(studio, '26-studio-dev-dark.png');

      // 2) Cards view: Live offline Mermaid SVG preview + Code toggle
      await studio.click('.nav-btn[data-view="cards"]');
      // The hidden reader may contain a second SVG. Check the visible test
      // card itself through both toggles, independent of DOM insertion order.
      const pipeline = studio.locator('.box-card:visible').filter({ has: studio.locator('[data-mmt="card-mm-1"]') });
      const diagram = pipeline.locator('.cm-mermaid-svg');
      await diagram.waitFor({ state: 'visible', timeout: 5000 });
      const svgNodes = await diagram.locator('rect').count();
      assert.ok(svgNodes >= 6, `expected 6 Mermaid pipeline nodes, got ${svgNodes}`);
      await shot(studio, '27-studio-cards-mermaid.png');
      await pipeline.locator('[data-mmv="1"]').click();
      await pipeline.locator('.code-block').waitFor({ state: 'visible', timeout: 3000 });
      await pipeline.locator('[data-mmv="0"]').click();
      await diagram.waitFor({ state: 'visible', timeout: 3000 });

      // 3) Diagrams & Slides Vault in FULL Space
      await studio.click('#nav-vault-btn');
      await studio.waitForSelector('.vnote-card', { timeout: 5000 });

      // 4) Work Mode & Junk view
      await studio.click('.nav-btn[data-view="focus"]');
      await studio.waitForSelector('#focus-mode-seg', { timeout: 5000 });
      await studio.click('[data-fmode="strict"]');
      await studio.waitForFunction(() => document.getElementById('nc-focus')?.textContent?.trim() === 'STRICT', null, { timeout: 3000 });
      await shot(studio, '28-studio-focus-junk.png');
      await studio.click('[data-fmode="off"]');
      await studio.waitForFunction(() => document.getElementById('nc-focus')?.textContent?.trim() === 'OFF', null, { timeout: 3000 });

      // 5) AI Routes & Nodes view: verify visionOcr filters out text-only DeepSeek
      await studio.click('.nav-btn[data-view="routes"]');
      await studio.waitForSelector('[data-route-slot="visionOcr"]', { timeout: 5000 });
      const visionOptions = await studio.$$eval('[data-route-slot="visionOcr"] option', (opts) =>
        opts.map((o) => o.value)
      );
      assert.equal(
        visionOptions.some((v) => v.includes('deepseek-chat')),
        false,
        'visionOcr slot must not offer text-only deepseek-chat'
      );
      await shot(studio, '29-studio-routes.png');

      // 6) Switch to Mindset & Speaking (SIMPLE): hides Diagrams & Slides Vault
      await studio.click('.space-btn[data-space-id="mindset"]');
      await studio.waitForFunction(() => document.getElementById('nav-complexity-tag')?.textContent?.trim() === 'SIMPLE', null, { timeout: 3000 });
      assert.equal(await studio.$eval('#nav-vault-btn', (el) => getComputedStyle(el).display), 'none');
      await studio.click('.nav-btn[data-view="library"]');
      await studio.waitForSelector('.vrow', { timeout: 5000 });
      await shot(studio, '30-studio-mindset-simple.png');

      // 7) Back to Dev, open Disagree talk (bDeg7BJWVFU), test Ctrl+K, ? shortcuts, and Light theme
      await studio.click('.space-btn[data-space-id="dev"]');
      await studio.waitForSelector('.vrow[data-vid="bDeg7BJWVFU"]', { timeout: 5000 });
      await studio.click('.vrow[data-vid="bDeg7BJWVFU"]');
      await studio.waitForSelector('.seg-btn.active[data-stance="disagree"]', { timeout: 3000 });
      await studio.waitForSelector('#save-counter-rule-btn', { timeout: 3000 });

      await studio.keyboard.press('Control+k');
      await studio.waitForSelector('#cmd-backdrop.open', { timeout: 3000 });
      await studio.keyboard.press('Escape');
      await studio.waitForFunction(() => !document.getElementById('cmd-backdrop')?.classList.contains('open'), null, { timeout: 3000 });

      await studio.click('#open-keys-btn');
      await studio.waitForSelector('#keys-backdrop.open', { timeout: 3000 });
      await studio.keyboard.press('Escape');

      await studio.click('#theme-toggle-btn');
      await studio.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 });
      await studio.waitForTimeout(200);
      await shot(studio, '31-studio-dev-light.png');

      assert.deepEqual(studioErrors, [], 'studio.html had console or page errors');
    } finally {
      await studio.close().catch(() => {});
      for (const e of studioEntries) {
        await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_DELETE', videoId: id }), e.videoId).catch(() => {});
      }
      // Restore default active space to 'dev'
      await panel
        .evaluate(async () => {
          const cur = await chrome.runtime.sendMessage({ type: 'SPACES_GET' });
          if (cur?.spaces) {
            await chrome.runtime.sendMessage({ type: 'SPACES_SAVE', spaces: cur.spaces, activeSpaceId: 'dev' });
          }
        })
        .catch(() => {});
    }
  });

  await step('v2.1: Tailscale Node Ping & model discovery, 0-AI Photo Note snap without Worker, and Side Panel Stance pills', async () => {
    const clean = noNewPanelProblems();
    const before = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'SETTINGS_GET' })))?.settings;
    assert.ok(before, 'settings readable');
    const v21Entry = {
      ...fixtureEntry('v21Stance01', 'Testing Tailscale Ollama & Stance Pills', Date.now()),
      spaceId: 'dev',
    };
    await seedEntries([v21Entry]);
    const studioErrors = [];
    const studio = await context.newPage();
    await studio.setViewportSize({ width: 1366, height: 900 });
    studio.on('pageerror', (e) => studioErrors.push(`pageerror: ${e.message}`));
    studio.on('console', (m) => {
      if (m.type() === 'error') studioErrors.push(`console: ${m.text()}`);
    });

    await sw.evaluate(() => {
      self.__cmNodePingOn = true;
      if (!self.__cmNodePingWrapped) {
        const prevFetch = self.fetch;
        self.fetch = (input, init) => {
          const url = String(input?.url ?? input);
          if (self.__cmNodePingOn && url === 'http://100.101.42.9:11434/v1/models') {
            return Promise.resolve(
              new Response(
                JSON.stringify({ data: [{ id: 'qwen2.5:14b' }, { id: 'llama3.2-vision:11b' }] }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              )
            );
          }
          return prevFetch(input, init);
        };
        const prevContains = chrome.permissions.contains.bind(chrome.permissions);
        chrome.permissions.contains = (perm, cb) => {
          const ours = self.__cmNodePingOn && (perm?.origins ?? []).every((o) => o === 'http://100.101.42.9/*');
          const p = ours ? Promise.resolve(true) : prevContains(perm);
          if (typeof cb === 'function') p.then(cb);
          return p;
        };
        self.__cmNodePingWrapped = true;
      }
    });

    try {
      // 1) Open studio.html#routes directly, add a Tailscale node, ping it, and pick discovered model
      await studio.goto(`chrome-extension://${extensionId}/studio.html#routes`, { waitUntil: 'domcontentloaded' });
      await studio.waitForSelector('#node-url-inp', { timeout: 8000 });
      await studio.evaluate(() => {
        if (chrome.permissions) {
          chrome.permissions.request = async () => true;
          chrome.permissions.contains = async () => true;
        }
      });
      await studio.fill('#node-name-inp', 'Tailscale GPU');
      await studio.fill('#node-url-inp', 'http://100.101.42.9:11434/v1');
      await studio.fill('#node-model-inp', 'qwen2.5:14b');
      await studio.check('#node-vision-chk');
      await studio.click('#add-node-btn');
      await studio.waitForSelector('[data-ping-node]', { timeout: 5000 });
      await studio.click('[data-ping-node]');
      await studio.waitForSelector('[data-pick-model]', { timeout: 5000 });
      const discovered = await studio.$$eval('[data-pick-model] option', (opts) => opts.map((o) => o.value));
      assert.deepEqual(discovered, ['llama3.2-vision:11b', 'qwen2.5:14b']);
      await studio.selectOption('[data-pick-model]', 'llama3.2-vision:11b');
      await studio.waitForTimeout(200);
      await shot(studio, '32-studio-tailscale-node-dark.png');
      await studio.click('#theme-toggle-btn');
      await studio.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 });
      await studio.waitForTimeout(200);
      await shot(studio, '33-studio-tailscale-node-light.png');
      assert.deepEqual(studioErrors, [], 'studio.html#routes had console or page errors');

      // 2) 0-AI Photo Note snap succeeds with NO Cloudflare Worker configured + 3-mode Snap menu in Side Panel
      await panel.evaluate(() =>
        chrome.runtime.sendMessage({
          type: 'SETTINGS_SAVE',
          settings: { frameArtifactsEnabled: true, ragEnabled: false, ragEndpointUrl: '' },
        })
      );
      await panel.bringToFront();
      await panel.click('.tab[data-tab="watching"]');
      await panel.waitForSelector('#now-snap-menu-wrap:not([hidden])', { timeout: 5000 });
      await panel.click('#now-quick-snap-btn');
      await panel.waitForSelector('#now-snap-menu:not([hidden])', { timeout: 3000 });
      const snapItems = await panel.$$eval('#now-snap-menu [role="menuitem"]', (els) => els.map((e) => e.id));
      assert.deepEqual(snapItems, ['snap-mode-note-item', 'snap-mode-ocr-item', 'snap-mode-diagram-item']);
      await shot(panel, '34-panel-snap-modes.png');
      await panel.keyboard.press('Escape');

      const tinyWebp = 'data:image/webp;base64,' + Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0, 0, 0, 0]).toString('base64');
      const noteReply = await panel.evaluate(
        ({ id, img }) =>
          chrome.runtime.sendMessage({
            type: 'FRAME_ARTIFACT_CREATE',
            videoId: id,
            timeSec: 33.4,
            dataUrl: img,
            mode: 'note',
            caption: 'Instant 0-AI local slide note',
            title: 'Testing Tailscale Ollama & Stance Pills',
          }),
        { id: v21Entry.videoId, img: tinyWebp }
      );
      assert.equal(noteReply?.ok, true, `0-AI note failed: ${JSON.stringify(noteReply)}`);
      assert.equal(noteReply.artifact.summary, 'Instant 0-AI local slide note');

      // 3) Side Panel Library card: Space selector & Stance pills
      await openLibrary();
      const card = panel.locator(`#kb-list .lib-card[data-video-id="${v21Entry.videoId}"]`);
      await card.waitFor({ timeout: 5000 });
      const toggle = card.locator('.lib-card-toggle');
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      const disagreeBtn = card.locator('.lib-stance-chip[data-stance="disagree"]');
      await disagreeBtn.waitFor({ timeout: 3000 });
      await disagreeBtn.click();
      await panel.waitForFunction(
        (id) =>
          document
            .querySelector(`#kb-list .lib-card[data-video-id="${id}"] .lib-stance-chip[data-stance="disagree"]`)
            ?.getAttribute('aria-pressed') === 'true',
        v21Entry.videoId,
        { timeout: 3000 }
      );
      const savedEntry = (await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_GET', videoId: id }), v21Entry.videoId))?.entry;
      assert.equal(savedEntry?.stance, 'disagree', 'Side Panel Stance pill persisted to Library');
      await card.locator('.lib-stance-row').scrollIntoViewIfNeeded();
      await shot(panel, '35-panel-library-stance-dark.png');
      await themedShot(panel, '36-panel-library-stance-light.png', 'light', `#kb-list .lib-card[data-video-id="${v21Entry.videoId}"] .lib-stance-row`);
      await panel.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
      });
    } finally {
      await sw.evaluate(() => {
        self.__cmNodePingOn = false;
      });
      await studio.close().catch(() => {});
      await panel.evaluate(
        (s) =>
          chrome.runtime.sendMessage({
            type: 'SETTINGS_SAVE',
            settings: {
              aiRouting: s.aiRouting ?? {},
              frameArtifactsEnabled: s.frameArtifactsEnabled ?? false,
              ragEnabled: s.ragEnabled ?? false,
              ragEndpointUrl: s.ragEndpointUrl ?? '',
            },
          }),
        before
      );
      await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'KB_DELETE', videoId: id }), v21Entry.videoId).catch(() => {});
      await panel.click('.tab[data-tab="watching"]').catch(() => {});
    }
    clean();
  });

  await yt.bringToFront();
  await shot(yt, '09-youtube-strip.png');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
