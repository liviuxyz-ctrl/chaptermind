/**
 * Frame -> Artifact (v0.4 Phase 5, preview) through the real service-worker router
 * (src/background/index.ts) with a mocked chrome.* (permissions included), a mocked fetch standing
 * in for the Worker, and an in-memory Library (same harness as features-library-router.test.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { FRAME_ARTIFACTS_PER_VIDEO, FRAME_MAX_IMAGE_BYTES } from '../src/shared/frame-artifact';
import { evaluateSenderPolicy } from '../src/shared/sender-policy';

const RUNTIME_ID = 'cmtestextensionid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;
const ENDPOINT = 'https://rag.example.workers.dev';
const VIDEO_ID = 'dQw4w9WgXcQ';

type Call = { url: string; body: Record<string, unknown> | null; headers: Record<string, string> };
const h = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  granted: true,
  calls: [] as Call[],
  frameReply: null as null | (() => Response),
  // Screenshot path (FRAME_SCREENSHOT_CREATE)
  tab: { id: 11, windowId: 3, active: true } as { id: number; windowId: number; active: boolean } | undefined,
  geometry: undefined as unknown,
  captureError: null as string | null,
  captures: 0,
  tabMessages: [] as unknown[],
}));

vi.mock('../src/shared/kb-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/kb-storage')>();
  return {
    ...actual,
    getEntry: async (id: string) => h.db.get(id) ?? null,
    getAllEntries: async () => [...h.db.values()],
    putEntry: async (e: { videoId: string }) => {
      h.db.set(e.videoId, structuredClone(e));
    },
    deleteEntry: async (id: string) => {
      h.db.delete(id);
    },
  };
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fakeFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = String(input);
  let body: Record<string, unknown> | null = null;
  try {
    body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
  } catch {}
  h.calls.push({ url, body, headers: { ...(init?.headers as Record<string, string>) } });
  if (url === `${ENDPOINT}/frame-artifact`) {
    return h.frameReply ? h.frameReply() : json({ ok: true, kind: 'code', text: 'fn main() {}', summary: 'A Rust main function', model: 'm' });
  }
  if (url === `${ENDPOINT}/index`) return json({ skipped: false, chunkCount: (body?.chunks as unknown[])?.length ?? 0 });
  return new Response('not found', { status: 404 });
}

type Listener = (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
let listener: Listener;

function makeStorageArea(store: Record<string, unknown>) {
  return {
    get: async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
    set: async (items: Record<string, unknown>) => {
      Object.assign(store, structuredClone(items));
    },
    remove: async (key: string) => {
      delete store[key];
    },
  };
}

beforeAll(async () => {
  const noopEvent = { addListener: () => {} };
  vi.stubGlobal('chrome', {
    runtime: {
      id: RUNTIME_ID,
      getURL: (p: string) => `${EXT_ORIGIN}${p}`,
      sendMessage: async () => {},
      onMessage: {
        addListener: (fn: Listener) => {
          listener = fn;
        },
      },
      onInstalled: noopEvent,
      onStartup: noopEvent,
      getPlatformInfo: () => {},
      lastError: undefined,
    },
    permissions: { contains: async () => h.granted },
    alarms: { create: () => {}, clear: async () => true, onAlarm: noopEvent },
    storage: { local: makeStorageArea(h.local), session: makeStorageArea(h.session) },
    tabs: {
      query: async () => [],
      sendMessage: async (_tabId: number, msg: unknown) => {
        h.tabMessages.push(msg);
        return (msg as { type?: string })?.type === 'FRAME_VIDEO_GEOMETRY' ? h.geometry : undefined;
      },
      get: async () => h.tab,
      captureVisibleTab: async () => {
        h.captures++;
        if (h.captureError) throw new Error(h.captureError);
        return 'data:image/png;base64,iVBORw0KGgo=';
      },
      create: async () => ({ id: 1 }),
      update: async () => ({}),
      remove: async () => {},
      onRemoved: noopEvent,
    },
    windows: { update: async () => ({}) },
  });
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => fakeFetch(input, init));
  await import('../src/background/index');
});

const panel = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
const youtubeTab = { id: RUNTIME_ID, url: `https://www.youtube.com/watch?v=${VIDEO_ID}`, origin: 'https://www.youtube.com', tab: { id: 11 } };
const bridgeTab = { id: RUNTIME_ID, url: 'https://claude.ai/chat/1', origin: 'https://claude.ai', tab: { id: 12 } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = Record<string, any>;
function send(msg: Record<string, unknown>, sender: unknown = panel): Promise<Reply> {
  return new Promise((resolve) => {
    const asyncReply = listener(msg, sender, (r) => resolve(r as Reply));
    if (!asyncReply) setTimeout(() => resolve({ __noReply: true }), 0);
  });
}

function webp(totalBytes = 400): string {
  const bytes = new Uint8Array(totalBytes);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  return `data:image/webp;base64,${toBase64(bytes)}`;
}

function makeEntry(o: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: VIDEO_ID,
    url: '',
    title: 'Rust in 10 minutes',
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 600,
    savedAt: 1,
    updatedAt: 1,
    aiProviderUsed: 'test',
    tldr: 'Summary',
    chapters: [{ id: 'c1', title: 'Code', startTime: 0, endTime: 600, source: 'ai' }],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...o,
  };
}

const create = (o: Record<string, unknown> = {}, sender: unknown = panel) =>
  send({ type: 'FRAME_ARTIFACT_CREATE', videoId: VIDEO_ID, timeSec: 95.25, dataUrl: webp(), title: 'Rust in 10 minutes', ...o }, sender);
const stored = () => h.db.get(VIDEO_ID) as KnowledgeEntry | undefined;
const frameCalls = () => h.calls.filter((c) => c.url.endsWith('/frame-artifact'));
const indexCalls = () => h.calls.filter((c) => c.url.endsWith('/index'));

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  h.db.clear();
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.calls.length = 0;
  h.granted = true;
  h.frameReply = null;
  h.local.chaptermind_settings = {
    ragEnabled: true,
    ragAutoIndex: true,
    ragEndpointUrl: ENDPOINT,
    ragApiKey: 'secret-key',
    frameArtifactsEnabled: true,
  };
  h.db.set(VIDEO_ID, makeEntry());
  h.tab = { id: 11, windowId: 3, active: true };
  h.geometry = {
    ok: true,
    geometry: {
      videoId: VIDEO_ID,
      timeSec: 42,
      rect: { x: 0, y: 0, width: 640, height: 360 },
      viewportWidth: 1280,
      viewportHeight: 720,
      devicePixelRatio: 1,
      videoWidth: 1280,
      videoHeight: 720,
      covered: false,
    },
  };
  h.captureError = "Either the '<all_urls>' or 'activeTab' permission is required.";
  h.captures = 0;
  h.tabMessages.length = 0;
});

describe('FRAME_ARTIFACT_CREATE', () => {
  it('posts the frame to the Worker, stores only the text on the entry and re-indexes it', async () => {
    const r = await create();
    expect(r).toMatchObject({ ok: true, artifact: { kind: 'code', text: 'fn main() {}', summary: 'A Rust main function', timeSec: 95.3 } });
    const [call] = frameCalls();
    expect(call?.body).toEqual({ videoId: VIDEO_ID, timeSec: 95.3, dataUrl: webp(), title: 'Rust in 10 minutes' });
    expect(call?.headers.Authorization).toBe('Bearer secret-key');

    const entry = stored()!;
    expect(entry.frameArtifacts).toHaveLength(1);
    expect(JSON.stringify(entry)).not.toContain('data:image');
    expect(entry.updatedAt).toBeGreaterThan(1);

    await settle();
    const idx = indexCalls().at(-1);
    expect(idx, 'the save queued a re-index').toBeTruthy();
    const chunks = (idx!.body!.chunks as Array<{ kind: string; startSec: number; text: string }>).filter((c) => c.kind === 'frame');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ startSec: 95 });
    expect(chunks[0]!.text).toContain('fn main() {}');
  });

  it('is refused while the preview setting is off, without any request', async () => {
    h.local.chaptermind_settings = { ...(h.local.chaptermind_settings as object), frameArtifactsEnabled: false };
    expect(await create()).toMatchObject({ ok: false, code: 'disabled' });
    h.local.chaptermind_settings = { ragEnabled: true, ragEndpointUrl: ENDPOINT };
    expect(await create(), 'default is off').toMatchObject({ ok: false, code: 'disabled' });
    expect(frameCalls()).toHaveLength(0);
  });

  it('needs the search index (enabled + endpoint)', async () => {
    h.local.chaptermind_settings = { frameArtifactsEnabled: true, ragEnabled: false, ragEndpointUrl: ENDPOINT };
    const off = await create();
    expect(off).toMatchObject({ ok: false, code: 'not-configured' });
    expect(off.error).toMatch(/needs the search index/);
    h.local.chaptermind_settings = { frameArtifactsEnabled: true, ragEnabled: true, ragEndpointUrl: '  ' };
    expect(await create()).toMatchObject({ ok: false, code: 'not-configured' });
    expect(frameCalls()).toHaveLength(0);
  });

  it('reports a missing host permission without sending the frame', async () => {
    h.granted = false;
    const r = await create();
    expect(r).toMatchObject({ ok: false, code: 'permission' });
    expect(r.error).toMatch(/needs permission for https:\/\/rag\.example\.workers\.dev/);
    expect(frameCalls()).toHaveLength(0);
    expect(stored()!.frameArtifacts).toBeUndefined();
  });

  it('rejects oversize, non-image and malformed frames before any request', async () => {
    expect(await create({ dataUrl: webp(FRAME_MAX_IMAGE_BYTES + 100) })).toMatchObject({ ok: false, code: 'too-large' });
    expect(await create({ dataUrl: 'data:text/html;base64,PGgxPmhpPC9oMT4=' })).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(await create({ dataUrl: 'https://example.com/x.webp' })).toMatchObject({ ok: false, code: 'invalid-image' });
    expect(await create({ videoId: 'bad id!' })).toMatchObject({ ok: false, code: 'invalid-request' });
    expect(await create({ timeSec: -1 })).toMatchObject({ ok: false, code: 'invalid-request' });
    expect(await create({ timeSec: 'x' })).toMatchObject({ ok: false, code: 'invalid-request' });
    expect(frameCalls()).toHaveLength(0);
  });

  it('surfaces a Worker error and a junk reply without storing anything', async () => {
    h.frameReply = () => json({ ok: false, error: 'The vision model failed to read the frame.' }, 502);
    const err = await create();
    expect(err).toMatchObject({ ok: false, code: 'worker-error' });
    expect(err.error).toMatch(/HTTP 502/);
    h.frameReply = () => json({ ok: true, kind: 'code', text: '', summary: '' });
    expect(await create()).toMatchObject({ ok: false, code: 'bad-reply' });
    h.frameReply = () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    expect(await create()).toMatchObject({ ok: false, code: 'worker-error' });
    expect(stored()!.frameArtifacts).toBeUndefined();
  });

  it('normalises an unknown kind from the Worker to other', async () => {
    h.frameReply = () => json({ ok: true, kind: 'chart', text: 'x', summary: 'y' });
    expect((await create()).artifact.kind).toBe('other');
  });

  it('caps the artifacts kept per video', async () => {
    for (let i = 0; i < FRAME_ARTIFACTS_PER_VIDEO + 3; i++) {
      const r = await create({ timeSec: i * 10 });
      expect(r.ok).toBe(true);
    }
    const list = stored()!.frameArtifacts!;
    expect(list).toHaveLength(FRAME_ARTIFACTS_PER_VIDEO);
    expect(list.map((a) => a.timeSec)).toEqual([...list.map((a) => a.timeSec)].sort((a, b) => a - b));
  });

  it('creates a minimal entry from meta when the video is not saved, and refuses without meta', async () => {
    h.db.clear();
    expect(await create()).toMatchObject({ ok: false, code: 'not-in-library' });
    expect(frameCalls()).toHaveLength(0);
    const meta = { videoId: VIDEO_ID, url: 'u', title: 'Fresh', channelName: 'C', channelUrl: '', durationSec: 60, description: '' };
    const r = await create({ meta });
    expect(r.ok).toBe(true);
    expect(stored()).toMatchObject({ title: 'Fresh', aiProviderUsed: 'frame-artifact', tags: ['frame-artifact'] });
    expect(stored()!.frameArtifacts).toHaveLength(1);
  });

  it.each(['removed', 'trashed'])('never recreates a video %s before the frame response', async (mode) => {
    h.frameReply = () => {
      if (mode === 'removed') h.db.delete(VIDEO_ID);
      else h.db.set(VIDEO_ID, makeEntry({ trashedAt: 123 }));
      return json({ ok: true, kind: 'code', text: 'frame', summary: 'new' });
    };
    const meta = { videoId: VIDEO_ID, url: 'u', title: 'Video', channelName: 'C', durationSec: 60 };
    expect(await create({ meta })).toMatchObject({ ok: false, code: 'not-in-library' });
    if (mode === 'removed') expect(stored()).toBeUndefined();
    else expect(stored()).toEqual(makeEntry({ trashedAt: 123 }));
  });

  it('refuses a trashed video', async () => {
    h.db.set(VIDEO_ID, makeEntry({ trashedAt: Date.now() }));
    expect(await create()).toMatchObject({ ok: false, code: 'not-in-library' });
  });
});

describe('FRAME_ARTIFACT_DELETE', () => {
  it('removes one artifact and re-indexes; unknown ids are reported', async () => {
    const a = await create({ timeSec: 10 });
    const b = await create({ timeSec: 20 });
    const r = await send({ type: 'FRAME_ARTIFACT_DELETE', videoId: VIDEO_ID, artifactId: a.artifact.id });
    expect(r.ok).toBe(true);
    expect(stored()!.frameArtifacts!.map((x) => x.id)).toEqual([b.artifact.id]);
    expect(await send({ type: 'FRAME_ARTIFACT_DELETE', videoId: VIDEO_ID, artifactId: 'nope' })).toMatchObject({ ok: false, code: 'not-found' });
    expect(await send({ type: 'FRAME_ARTIFACT_DELETE', videoId: 'missing123', artifactId: 'x' })).toMatchObject({ ok: false, code: 'not-found' });
  });
});

describe('a re-analysis keeps the snapped frames', () => {
  it('KB_SAVE-style rebuilds through the analysis save path carry the artifacts over', async () => {
    await create({ timeSec: 42 });
    const { persistAnalyzedEntry } = await import('../src/background/services/analysis');
    const { loadSettings } = await import('../src/background/services/settings-store');
    const rebuilt = makeEntry({ tldr: 'Re-analyzed', updatedAt: Date.now() + 1 });
    await persistAnalyzedEntry(await loadSettings(), rebuilt, { logScope: 'ai' });
    expect(stored()!.tldr).toBe('Re-analyzed');
    expect(stored()!.frameArtifacts?.map((a) => a.timeSec)).toEqual([42]);
  });
});

describe('sender policy', () => {
  it('only extension pages may create or delete frame artifacts', async () => {
    for (const type of ['FRAME_ARTIFACT_CREATE', 'FRAME_ARTIFACT_DELETE']) {
      for (const sender of [youtubeTab, bridgeTab]) {
        expect(evaluateSenderPolicy({ type }, sender, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ action: 'reject' });
      }
      expect(evaluateSenderPolicy({ type }, panel, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ action: 'handle' });
    }
    const fromYoutube = await create({}, youtubeTab);
    expect(fromYoutube).toMatchObject({ ok: false });
    expect(fromYoutube.error).toMatch(/not allowed/);
    expect(await create({}, bridgeTab)).toMatchObject({ ok: false });
    expect(frameCalls()).toHaveLength(0);
  });

  it('CAPTURE_FRAME is a content-script command the service worker does not act on', async () => {
    expect(await send({ type: 'CAPTURE_FRAME' })).toEqual({ ok: false });
  });

  it('FRAME_SCREENSHOT_CREATE is for extension pages only; FRAME_SNAP_RESULT is a panel broadcast; FRAME_VIDEO_GEOMETRY is for the tab', async () => {
    for (const sender of [youtubeTab, bridgeTab]) {
      expect(evaluateSenderPolicy({ type: 'FRAME_SCREENSHOT_CREATE' }, sender, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ action: 'reject' });
    }
    expect(evaluateSenderPolicy({ type: 'FRAME_SCREENSHOT_CREATE' }, panel, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ action: 'handle' });
    for (const sender of [panel, youtubeTab]) {
      expect(evaluateSenderPolicy({ type: 'FRAME_SNAP_RESULT', reply: { ok: false } }, sender, RUNTIME_ID, EXT_ORIGIN)).toEqual({ action: 'ignore' });
    }
    expect(evaluateSenderPolicy({ type: 'FRAME_VIDEO_GEOMETRY' }, youtubeTab, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ action: 'reject' });
    expect(await send({ type: 'FRAME_VIDEO_GEOMETRY' })).toEqual({ ok: false });
    const fromYoutube = await send({ type: 'FRAME_SCREENSHOT_CREATE', tabId: 11 }, youtubeTab);
    expect(fromYoutube.error).toMatch(/not allowed/);
    expect(h.captures).toBe(0);
  });
});

describe('FRAME_SCREENSHOT_CREATE (screenshot of the tab, cropped to the player)', () => {
  const shot = (o: Record<string, unknown> = {}) => send({ type: 'FRAME_SCREENSHOT_CREATE', tabId: 11, ...o });

  it('without an activeTab grant Chrome refuses: needs-permission, nothing sent to the Worker', async () => {
    const r = await shot();
    expect(r).toMatchObject({ ok: false, code: 'needs-permission' });
    expect(r.error).toMatch(/right-click/i);
    expect(r.error).toContain('ChapterMind: Snap frame (screenshot)');
    expect(h.captures).toBe(1);
    expect(h.tabMessages).toEqual([{ type: 'FRAME_VIDEO_GEOMETRY' }]);
    expect(frameCalls()).toHaveLength(0);
  });

  it('checks the settings before capturing anything', async () => {
    h.local.chaptermind_settings = { ...(h.local.chaptermind_settings as object), frameArtifactsEnabled: false };
    expect(await shot()).toMatchObject({ ok: false, code: 'disabled' });
    h.local.chaptermind_settings = { frameArtifactsEnabled: true, ragEnabled: false, ragEndpointUrl: ENDPOINT };
    expect(await shot()).toMatchObject({ ok: false, code: 'not-configured' });
    expect(h.captures).toBe(0);
    expect(h.tabMessages).toHaveLength(0);
  });

  it('a background tab, a covered or missing video are reported before any capture', async () => {
    h.tab = { id: 11, windowId: 3, active: false };
    expect(await shot()).toMatchObject({ ok: false, code: 'tab-hidden' });
    h.tab = { id: 11, windowId: 3, active: true };
    h.geometry = { ok: false, code: 'no-video', error: 'x' };
    expect(await shot()).toMatchObject({ ok: false, code: 'no-video' });
    h.geometry = undefined; // no content script answered
    expect(await shot()).toMatchObject({ ok: false, code: 'no-video' });
    expect(h.captures).toBe(0);
  });

  it('rejects a bad tab id', async () => {
    expect(await shot({ tabId: 'x' })).toMatchObject({ ok: false, code: 'invalid-request' });
    expect(h.captures).toBe(0);
  });
});

/** Base64 without Node Buffer (tests are type-checked with DOM libs only). */
function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
