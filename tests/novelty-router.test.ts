/**
 * CHECK_VIDEO_NOVELTY through the real service-worker router with searchRag mocked (#25, G-12):
 * search-index success, search error → local fallback, RAG off → local.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const RUNTIME_ID = 'cmtestextensionid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const h = vi.hoisted(() => ({
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  searchRag: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
}));

vi.mock('../src/shared/kb-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/kb-storage')>();
  return {
    ...actual,
    getEntry: async () => null,
    getAllEntries: async () => [],
    putEntry: async () => {},
    deleteEntry: async () => {},
  };
});

vi.mock('../src/shared/rag-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/rag-client')>();
  return {
    ...actual,
    searchRag: (...args: unknown[]) => h.searchRag(...args),
    indexEntryToRag: async () => ({ skipped: false, chunkCount: 0 }),
    deleteVideoFromRag: async () => {},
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
      onMessage: { addListener: (fn: Listener) => (listener = fn) },
      onInstalled: noopEvent,
      onStartup: noopEvent,
      getPlatformInfo: () => {},
      lastError: undefined,
    },
    storage: { local: makeStorageArea(h.local), session: makeStorageArea(h.session) },
    tabs: {
      query: async () => [],
      sendMessage: async () => undefined,
      create: async () => ({ id: 1 }),
      update: async () => ({}),
      remove: async () => {},
      onRemoved: noopEvent,
    },
    windows: { update: async () => ({}) },
  });
  vi.stubGlobal('fetch', async () => new Response('not found', { status: 404 }));
  await import('../src/background/index');
});

const panel = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };

function send(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const asyncReply = listener(msg, panel, (r) => resolve(r as Record<string, unknown>));
    if (!asyncReply) setTimeout(() => resolve({ __noReply: true }), 0);
  });
}

const transcript = Array.from({ length: 12 }, (_, i) => ({
  startSec: 1.5 + i * 10,
  durationSec: 9,
  text: `this is spoken sentence ${i} about vector databases and retrieval quality`,
}));
const novelty = {
  type: 'CHECK_VIDEO_NOVELTY',
  meta: { videoId: 'cur', title: 'Current', channelName: 'c', durationSec: 125, url: 'https://www.youtube.com/watch?v=cur' },
  chapters: [],
  transcript,
};

function hit(videoId: string, similarity: number, startSec: number) {
  return {
    score: 0.01,
    vectorRank: 1,
    keywordRank: null,
    similarity,
    chunk: { id: `${videoId}:tx:${startSec}`, videoId, title: `Kept ${videoId}`, channelName: 'c', kind: 'transcript', startSec, endSec: startSec + 60, category: '', tags: [], text: 'kept' },
  };
}

beforeEach(() => {
  for (const k of Object.keys(h.local)) delete h.local[k];
  h.searchRag.mockReset();
  h.local.chaptermind_settings = { ragEnabled: true, ragEndpointUrl: 'https://rag.example.workers.dev' };
});

describe('CHECK_VIDEO_NOVELTY via the search index', () => {
  it('uses the search index and returns exact kept timestamps', async () => {
    // Window 0 (1.5–60.5 s) is known from "k1" @ 95 s; window 1 is new. Same-video hits ignored.
    h.searchRag.mockImplementation(async (...args: unknown[]) =>
      String(args[2]).includes('sentence 0') ? [hit('cur', 0.99, 0), hit('k1', 0.91, 95)] : [hit('k1', 0.4, 10)]
    );
    const res = await send(novelty);
    expect(res.ok).toBe(true);
    expect(res.method).toBe('search-index');
    expect(res.fallbackReason).toBeUndefined();
    const report = res.report as { method: string; items: Array<Record<string, unknown>>; noveltyScore: number };
    expect(report.method).toBe('search-index');
    expect(report.items[0]).toMatchObject({
      kind: 'already_covered',
      timestampSec: 1.5,
      endSec: 60.5,
      kbVideoId: 'k1',
      kbTimestampSec: 95,
      knownFrom: { videoId: 'k1', title: 'Kept k1', startSec: 95 },
    });
    expect(report.items[1]).toMatchObject({ timestampSec: 61.5, endSec: 120.5 });
    expect(h.searchRag).toHaveBeenCalledTimes(2);
    expect(h.searchRag.mock.calls[0]![0]).toBe('https://rag.example.workers.dev');
  });

  it('falls back to the local check when a search fails', async () => {
    h.searchRag.mockRejectedValue(new Error('RAG HTTP 500'));
    const res = await send(novelty);
    expect(res.ok).toBe(true);
    expect(res.method).toBe('local');
    expect(res.fallbackReason).toBe('search-error');
    expect((res.report as { method: string }).method).toBe('local');
    expect(res.usedAi).toBe(false);
  });

  it('falls back to the local check when an older Worker sends hits without similarity', async () => {
    h.searchRag.mockImplementation(async () => {
      const { similarity: _s, ...noSim } = hit('k1', 0.95, 10);
      void _s;
      return [noSim];
    });
    const res = await send(novelty);
    expect(res.ok).toBe(true);
    expect(res.method).toBe('local');
    expect(res.fallbackReason).toBe('worker-too-old');
    expect((res.report as { method: string }).method).toBe('local');
  });

  it('still uses the search index when there are no hits at all (empty index)', async () => {
    h.searchRag.mockResolvedValue([]);
    const res = await send(novelty);
    expect(res.method).toBe('search-index');
  });

  it('uses the local check without searching when RAG is off', async () => {
    h.local.chaptermind_settings = { ragEnabled: false, ragEndpointUrl: 'https://rag.example.workers.dev' };
    const res = await send(novelty);
    expect(res.method).toBe('local');
    expect(res.fallbackReason).toBe('rag-disabled');
    expect(h.searchRag).not.toHaveBeenCalled();
  });

  it('uses the local check when RAG is on but no endpoint is set', async () => {
    h.local.chaptermind_settings = { ragEnabled: true, ragEndpointUrl: '' };
    const res = await send(novelty);
    expect(res.fallbackReason).toBe('rag-not-configured');
    expect(h.searchRag).not.toHaveBeenCalled();
  });
});
