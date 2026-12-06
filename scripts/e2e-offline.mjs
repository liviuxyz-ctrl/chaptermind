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

    // ------------------------------------------------------------ side panel
    panel = await context.newPage();
    await panel.setViewportSize({ width: 400, height: 900 });
    panel.on('pageerror', (e) => pageErrors.panel.push(e.message));
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
    await panel.waitForTimeout(800);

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
    });

    await runPanelAndPlaybackChecks({ yt, panel, sw, requestedHosts });

    await step('no uncaught page errors on the watch page or in the panel', async () => {
      assert.deepEqual(pageErrors.yt, [], 'watch page errors');
      assert.deepEqual(pageErrors.panel, [], 'panel errors');
    });

    await step('pages only talked to the mocked youtube.com; the service worker cannot reach the network', async () => {
      assert.ok(served.includes('/watch') && served.includes('/api/timedtext'), 'fixture routes were used');
      assert.deepEqual([...requestedHosts].filter((h) => h !== 'www.youtube.com'), [], 'a host other than the mocked youtube.com answered');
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
async function runPanelAndPlaybackChecks({ yt, panel, sw, requestedHosts }) {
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

  await step('tabs expose tab roles and move with the arrow keys (U-4)', async () => {
    const tabs = await panel.$$eval('.tab', (els) =>
      els.map((t) => ({ role: t.getAttribute('role'), tabindex: t.getAttribute('tabindex') }))
    );
    assert.equal(tabs.length, 4);
    assert.ok(tabs.every((t) => t.role === 'tab'), 'every tab needs role="tab"');
    assert.equal(tabs.filter((t) => t.tabindex === '0').length, 1, 'exactly one tab in the Tab order');
    assert.equal(await selectedTab(), 'watching');
    await panel.focus('.tab[aria-selected="true"]');
    await panel.keyboard.press('ArrowRight');
    assert.equal(await selectedTab(), 'transcript');
    await panel.keyboard.press('End');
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

  await step('transcript tab lists the cues instead of "unavailable" (U-11)', async () => {
    await panel.click('.tab[data-tab="transcript"]');
    await panel.waitForTimeout(300);
    const text = (await panel.textContent('#tab-transcript')) ?? '';
    assert.ok(text.includes('Segment 1:'), 'first cue rendered');
    assert.ok(!/Transcript unavailable/i.test(text), 'must not claim the transcript is unavailable');
    await shot(panel, '03-transcript.png');
    await panel.click('.tab[data-tab="watching"]');
  });

  await step('a pasted analysis is saved and its chapters reach the page', async () => {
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
    assert.ok(res?.ok && res.entry, `PARSE_MANUAL_ANALYSIS failed: ${JSON.stringify(res)?.slice(0, 300)}`);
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

  await step('a "crypto" chapter is auto-skipped and Alt+Z on the page undoes it (G-2)', async () => {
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
    await panel.evaluate(async (p) => {
      const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
      await chrome.tabs.sendMessage(tab.id, { type: 'SET_WATCH_PLAN', plan: p });
    }, plan);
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
  });

  await step('a chapter row can be pinned and the pin is stored and reaches the page (#21)', async () => {
    await panel.bringToFront();
    await panel.click('.tab[data-tab="watching"]');
    const pinSel = '#chapters-list .item-card[data-chapter-id] .ch-pin-btn';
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
    await panel.waitForSelector('#chapters-list [data-chapter-id]', { timeout: 5000 });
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
    assert.match(second ?? '', /ChatGPT/);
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
    await panel.waitForSelector('#chapters-list [data-chapter-id]', { timeout: 5000 });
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
      await panel.waitForSelector('#chapters-list [data-chapter-id]', { timeout: 5000 });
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

  await yt.bringToFront();
  await shot(yt, '09-youtube-strip.png');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
