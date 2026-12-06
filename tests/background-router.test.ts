/**
 * Drives the real service-worker router (src/background/index.ts) with a mocked chrome.* and an
 * in-memory Library, to check that every Library write keeps the RAG index in step (R-1, R-7, G-13)
 * and that the per-origin sender policy is enforced (S-9, S-10).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';

const RUNTIME_ID = 'cmtestextensionid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const h = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  indexEntryToRag: vi.fn(async (..._args: unknown[]) => ({ skipped: false, chunkCount: 2 })),
  deleteVideoFromRag: vi.fn(async (..._args: unknown[]) => {}),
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

vi.mock('../src/shared/rag-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/rag-client')>();
  return {
    ...actual,
    indexEntryToRag: (...args: unknown[]) => h.indexEntryToRag(...args),
    deleteVideoFromRag: (...args: unknown[]) => h.deleteVideoFromRag(...args),
  };
});

type Listener = (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
let listener: Listener;

function makeStorageArea(store: Record<string, unknown>) {
  return {
    get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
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
      sendMessage: async () => undefined,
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
    storage: { local: makeStorageArea(h.local), session: makeStorageArea(h.session) },
    tabs: {
      query: async () => [],
      sendMessage: async () => undefined,
      create: async () => ({ id: 77, windowId: 1 }),
      update: async () => ({}),
      remove: async () => {},
      onRemoved: noopEvent,
    },
    windows: { update: async () => ({}) },
  });
  await import('../src/background/index');
});

const panel = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
const chatgptTab = {
  id: RUNTIME_ID,
  url: 'https://chatgpt.com/c/1',
  origin: 'https://chatgpt.com',
  tab: { id: 9, windowId: 1 },
};
const claudeTab = { id: RUNTIME_ID, url: 'https://claude.ai/new', origin: 'https://claude.ai', tab: { id: 10 } };
const youtubeTab = {
  id: RUNTIME_ID,
  url: 'https://www.youtube.com/watch?v=abc',
  origin: 'https://www.youtube.com',
  tab: { id: 11, windowId: 1 },
};

function send(msg: Record<string, unknown>, sender: unknown = panel): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const asyncReply = listener(msg, sender, (r) => resolve(r as Record<string, unknown>));
    if (!asyncReply) setTimeout(() => resolve({ __noReply: true }), 0);
  });
}

function makeEntry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'v1',
    url: 'https://www.youtube.com/watch?v=v1',
    title: 'Sample Video',
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 300,
    savedAt: 1000,
    updatedAt: 2000,
    aiProviderUsed: 'test',
    tldr: 'Summary',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: ['alpha', 'beta'],
    cleanedTranscript: [],
    ...overrides,
  };
}

function enableRag(extra: Record<string, unknown> = {}) {
  h.local.chaptermind_settings = {
    ragEnabled: true,
    ragAutoIndex: true,
    ragEndpointUrl: 'https://rag.example.workers.dev',
    ...extra,
  };
}

const indexedIds = () => h.indexEntryToRag.mock.calls.map((c: unknown[]) => (c[2] as KnowledgeEntry).videoId);
const deletedIds = () => h.deleteVideoFromRag.mock.calls.map((c: unknown[]) => c[2] as string);

beforeEach(() => {
  h.db.clear();
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.indexEntryToRag.mockClear();
  h.deleteVideoFromRag.mockClear();
  enableRag();
});

describe('Library writes keep the RAG index in step (R-1, R-7, G-13)', () => {
  it('KB_DELETE (permanent delete) removes the video from the RAG index', async () => {
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    expect(await send({ type: 'KB_DELETE', videoId: 'v1' })).toEqual({ ok: true });
    await vi.waitFor(() => expect(deletedIds()).toEqual(['v1']));
    expect(h.db.has('v1')).toBe(false);
  });

  it('KB_EMPTY_TRASH removes every trashed video from the RAG index', async () => {
    h.db.set('t1', makeEntry({ videoId: 't1', trashedAt: 5 }));
    h.db.set('t2', makeEntry({ videoId: 't2', trashedAt: 6 }));
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    expect(await send({ type: 'KB_EMPTY_TRASH' })).toEqual({ ok: true, deletedCount: 2 });
    await vi.waitFor(() => expect(deletedIds().sort()).toEqual(['t1', 't2']));
    expect(indexedIds()).toEqual([]);
  });

  it('KB_RESTORE re-indexes the restored video', async () => {
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    await send({ type: 'KB_RESTORE', videoId: 'v1' });
    await vi.waitFor(() => expect(indexedIds()).toEqual(['v1']));
    expect((h.indexEntryToRag.mock.calls[0]![2] as KnowledgeEntry).trashedAt).toBeUndefined();
  });

  it('KB_TRASH deletes from the index and never indexes', async () => {
    h.db.set('v1', makeEntry());
    await send({ type: 'KB_TRASH', videoId: 'v1' });
    await vi.waitFor(() => expect(deletedIds()).toEqual(['v1']));
    expect(indexedIds()).toEqual([]);
  });

  it('KB_DELETE_TAG_GLOBAL re-indexes every changed video', async () => {
    h.db.set('a', makeEntry({ videoId: 'a', tags: ['alpha'] }));
    h.db.set('b', makeEntry({ videoId: 'b', tags: ['beta'] }));
    await send({ type: 'KB_DELETE_TAG_GLOBAL', tag: 'alpha' });
    await vi.waitFor(() => expect(indexedIds()).toEqual(['a']));
  });

  it('SAVE_CLIP_HIGHLIGHT indexes the new or updated entry', async () => {
    const meta = {
      videoId: 'c1',
      url: 'https://www.youtube.com/watch?v=c1',
      title: 'Clip',
      channelName: 'Chan',
      channelUrl: '',
      durationSec: 100,
      description: '',
    };
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta, timestampSec: 12, text: 'quote' });
    await vi.waitFor(() => expect(indexedIds()).toEqual(['c1']));
  });

  it('KB_IMPORT_BULK indexes active entries and does not index trashed ones', async () => {
    await send({
      type: 'KB_IMPORT_BULK',
      entries: [makeEntry({ videoId: 'i1' }), makeEntry({ videoId: 'i2', trashedAt: 9 })],
    });
    await vi.waitFor(() => expect(deletedIds()).toEqual(['i2']));
    expect(indexedIds()).toEqual(['i1']);
  });

  it('does nothing with RAG when it is not configured', async () => {
    h.local.chaptermind_settings = { ragEnabled: false, ragEndpointUrl: '' };
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    await send({ type: 'KB_RESTORE', videoId: 'v1' });
    await send({ type: 'KB_DELETE', videoId: 'v1' });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.indexEntryToRag).not.toHaveBeenCalled();
    expect(h.deleteVideoFromRag).not.toHaveBeenCalled();
  });

  it('a failing RAG delete does not fail the permanent delete', async () => {
    h.deleteVideoFromRag.mockRejectedValueOnce(new Error('offline'));
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    expect(await send({ type: 'KB_DELETE', videoId: 'v1' })).toEqual({ ok: true });
    await vi.waitFor(() => expect(h.deleteVideoFromRag).toHaveBeenCalled());
    expect(h.db.has('v1')).toBe(false);
  });
});

describe('per-origin sender policy (S-9, S-10)', () => {
  it('rejects QUEUE_ADD and SETTINGS_SAVE from the AI-site bridge', async () => {
    const q = await send({ type: 'QUEUE_ADD', urlOrId: 'dQw4w9WgXcQ' }, chatgptTab);
    expect(q.ok).toBe(false);
    expect(String(q.error)).toMatch(/not allowed/);
    const s = await send({ type: 'SETTINGS_SAVE', settings: { topicsIgnore: ['x'] } }, chatgptTab);
    expect(s.ok).toBe(false);
    expect(h.local.chaptermind_settings).toEqual(expect.not.objectContaining({ topicsIgnore: ['x'] }));
  });

  it('rejects bridge messages from YouTube and panel-only messages from content scripts', async () => {
    expect((await send({ type: 'GET_BRIDGE_TASK' }, youtubeTab)).ok).toBe(false);
    h.db.set('v1', makeEntry());
    expect((await send({ type: 'KB_DELETE', videoId: 'v1' }, youtubeTab)).ok).toBe(false);
    expect(h.db.has('v1')).toBe(true);
  });

  it('GET_BRIDGE_TASK returns only prompt/kind/id/title, scoped to the calling AI site', async () => {
    const meta = {
      videoId: 'b1',
      url: 'https://www.youtube.com/watch?v=b1',
      title: 'Bridge Video',
      channelName: 'Chan',
      channelUrl: '',
      durationSec: 120,
      description: 'private description',
    };
    const started = await send({
      type: 'START_SUBSCRIPTION_BRIDGE',
      provider: 'chatgpt',
      kind: 'analyze_video',
      meta,
      transcript: [{ startSec: 0, durationSec: 5, text: 'secret transcript line' }],
      sponsorSegments: [],
      youtubeChapters: [],
      tabId: 11,
    });
    expect(started.ok).toBe(true);

    const res = (await send({ type: 'GET_BRIDGE_TASK', provider: 'chatgpt' }, chatgptTab)) as {
      task: Record<string, unknown> | null;
    };
    expect(res.task).not.toBeNull();
    expect(Object.keys(res.task!).sort()).toEqual(['createdAt', 'id', 'kind', 'meta', 'prompt', 'provider', 'title']);
    expect(res.task!.meta).toEqual({ title: 'Bridge Video' });
    expect(res.task).not.toHaveProperty('cleanedTranscript');
    expect(res.task).not.toHaveProperty('tabId');

    // claude.ai cannot read or import chatgpt's task, even by asking for it explicitly.
    const other = (await send({ type: 'GET_BRIDGE_TASK', provider: 'chatgpt' }, claudeTab)) as {
      task: unknown;
    };
    expect(other.task).toBeNull();
    const imported = await send(
      { type: 'IMPORT_BRIDGE_RESPONSE', taskId: started.taskId, rawText: '{}' },
      claudeTab
    );
    expect(imported.ok).toBe(false);
  });

  it('HEADLESS_TRANSCRIPT_CAPTURED with no matching headless tab is not accepted', async () => {
    const res = await send(
      { type: 'HEADLESS_TRANSCRIPT_CAPTURED', videoId: 'zzz', meta: null, transcript: [], youtubeChapters: [] },
      youtubeTab
    );
    expect(res.ok).toBe(false);
  });
});
