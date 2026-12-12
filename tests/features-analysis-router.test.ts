/**
 * Router-level tests for F4 (ANALYZE_EPHEMERAL / GET / KEEP / DISCARD_EPHEMERAL) and F1 (ASK_VIDEO),
 * driving the real service worker (src/background/index.ts) with a mocked chrome.*, AI and Library.
 * Harness follows tests/background-router.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { EPHEMERAL_SESSION_KEY } from '../src/shared/ephemeral-analysis';
import { RAG_OUTBOX_KEY } from '../src/background/services/kb-sync';

const RUNTIME_ID = 'cmtestextensionid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const h = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  indexEntryToRag: vi.fn(async (..._args: unknown[]) => ({ skipped: false, chunkCount: 2 })),
  deleteVideoFromRag: vi.fn(async (..._args: unknown[]) => {}),
  aiReply: vi.fn(async (..._args: unknown[]) => ({ text: '{}', model: 'test-model', rateLimit: null })),
  broadcasts: [] as Array<{ type: string }>,
  fetch: vi.fn(async (..._args: unknown[]) => new Response('not found', { status: 404 })),
  tabs: [] as Array<{ id: number; url: string }>,
  tabMessages: [] as Array<{ tabId: number; msg: { type: string } }>,
  sessionSet: null as null | ((items: Record<string, unknown>) => Promise<void> | void),
}));

vi.mock('../src/shared/ai-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/ai-client')>();
  return { ...actual, callAiProviderDetailed: (...args: unknown[]) => h.aiReply(...args) };
});

vi.mock('../src/shared/kb-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/kb-storage')>();
  return {
    ...actual,
    getEntry: async (id: string) => h.db.get(id) ?? null,
    getAllEntries: async () => [...h.db.values()],
    updateEntryAtomic: async (id: string, update: (current?: KnowledgeEntry) => KnowledgeEntry) => {
      const next = update(h.db.get(id) as KnowledgeEntry | undefined);
      h.db.set(id, structuredClone(next));
      return next;
    },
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

function makeStorageArea(store: Record<string, unknown>, isSession = false) {
  return {
    get: async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
    set: async (items: Record<string, unknown>) => {
      if (isSession && h.sessionSet) await h.sessionSet(items);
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
      sendMessage: async (m: { type: string }) => {
        h.broadcasts.push(m);
        return undefined;
      },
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
    storage: { local: makeStorageArea(h.local), session: makeStorageArea(h.session, true) },
    tabs: {
      query: async () => h.tabs.map((t) => ({ ...t })),
      sendMessage: async (tabId: number, msg: { type: string }) => {
        h.tabMessages.push({ tabId, msg });
        return undefined;
      },
      create: async () => ({ id: 77, windowId: 1 }),
      update: async () => ({}),
      remove: async () => {},
      onRemoved: noopEvent,
    },
    windows: { update: async () => ({}) },
  });
  vi.stubGlobal('fetch', (...args: unknown[]) => h.fetch(...args));
  await import('../src/background/index');
});

const panel = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
const youtubeTab = {
  id: RUNTIME_ID,
  url: 'https://www.youtube.com/watch?v=abc',
  origin: 'https://www.youtube.com',
  tab: { id: 11, windowId: 1 },
};

function send(msg: Record<string, unknown>, sender: unknown = panel): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    const asyncReply = listener(msg, sender, (r) => resolve(r as Record<string, any>));
    if (!asyncReply) setTimeout(() => resolve({ __noReply: true }), 0);
  });
}

const VALID_ANALYSIS = JSON.stringify({
  tldr: 'A sufficiently long summary of the video.',
  category: '',
  chapters: [{ title: 'Intro', startSec: 0, endSec: 60, summary: 's', relevance: 'normal', topicTags: [] }],
  detectedSponsors: [],
  keyTakeaways: [],
  entities: [],
  tags: [],
});

const meta = (videoId: string) => ({
  videoId,
  url: `https://www.youtube.com/watch?v=${videoId}`,
  title: 'Try Video',
  channelName: 'Chan',
  channelUrl: '',
  durationSec: 300,
  description: '',
});

const transcript = [
  { startSec: 0, durationSec: 5, text: 'hello and welcome' },
  { startSec: 60, durationSec: 5, text: 'the gemini benchmark results are strong' },
  { startSec: 120, durationSec: 5, text: 'pricing is two dollars per million tokens' },
];

const analyzeMsg = (videoId: string) => ({
  type: 'ANALYZE_EPHEMERAL',
  meta: meta(videoId),
  transcript,
  youtubeChapters: [],
  sponsorSegments: [],
});

function useTestAi(extra: Record<string, unknown> = {}) {
  h.local.chaptermind_settings = {
    ragEnabled: true,
    ragAutoIndex: true,
    ragEndpointUrl: 'https://rag.example.workers.dev',
    apiProvider: 'openai',
    apiKey: 'sk-test',
    sponsorBlockEnabled: false,
    ...extra,
  };
}

const sessionRecords = () =>
  ((h.session[EPHEMERAL_SESSION_KEY] as { records?: Array<{ videoId: string }> } | undefined)?.records ?? []).map(
    (r) => r.videoId
  );

beforeEach(() => {
  h.db.clear();
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.broadcasts.length = 0;
  h.tabs = [];
  h.tabMessages.length = 0;
  h.sessionSet = null;
  h.indexEntryToRag.mockReset();
  h.indexEntryToRag.mockImplementation(async () => ({ skipped: false, chunkCount: 2 }));
  h.aiReply.mockReset();
  h.aiReply.mockImplementation(async () => ({ text: VALID_ANALYSIS, model: 'test-model', rateLimit: null }));
  useTestAi();
});

describe('F4 ANALYZE_EPHEMERAL', () => {
  it('returns an ephemeral entry, holds it in session storage, and saves/indexes nothing', async () => {
    const res = await send(analyzeMsg('eph1'));
    expect(res.ok).toBe(true);
    expect(res.entry.ephemeral).toBe(true);
    expect(res.entry.videoId).toBe('eph1');
    expect(res.entry.chapters).toHaveLength(1);
    expect(h.db.has('eph1')).toBe(false);
    expect(sessionRecords()).toEqual(['eph1']);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.indexEntryToRag).not.toHaveBeenCalled();
    expect(JSON.stringify(h.local[RAG_OUTBOX_KEY] ?? null)).not.toContain('eph1');
    expect(h.broadcasts.map((b) => b.type)).not.toContain('ANALYSIS_COMPLETED');
  });

  it('runs the same strict validation as ANALYZE_VIDEO_API', async () => {
    h.aiReply.mockImplementation(async () => ({ text: '{"foo":"bar"}', model: 'm', rateLimit: null }));
    const res = await send(analyzeMsg('eph2'));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/strict analysis validation/);
    expect(sessionRecords()).toEqual([]);
  });

  it('GET_EPHEMERAL re-reads it from the panel; the YouTube tab is refused (full entry with transcript)', async () => {
    await send(analyzeMsg('eph3'));
    expect((await send({ type: 'GET_EPHEMERAL', videoId: 'eph3' })).entry.videoId).toBe('eph3');
    const fromYoutube = await send({ type: 'GET_EPHEMERAL', videoId: 'eph3' }, youtubeTab);
    expect(fromYoutube.ok).toBe(false);
    expect(String(fromYoutube.error)).toMatch(/not allowed/);
    expect(fromYoutube.entry).toBeUndefined();
    expect((await send({ type: 'GET_EPHEMERAL', videoId: 'none' })).entry).toBeNull();
  });

  it('caps the session store by approximate size, evicting the oldest analyses', async () => {
    // Each analysis holds a ~1.5 MB transcript: 6 MB fits about three of them.
    const bigTranscript = Array.from({ length: 3000 }, (_, i) => ({
      startSec: i * 2,
      durationSec: 2,
      text: `cue ${i} `.padEnd(500, 'x'),
    }));
    const bigMsg = (id: string) => ({ ...analyzeMsg(id), transcript: bigTranscript });
    for (const id of ['big1', 'big2', 'big3', 'big4', 'big5']) {
      const res = await send(bigMsg(id));
      expect(res.error).toBeUndefined();
    }
    const ids = sessionRecords();
    expect(ids.length).toBeLessThan(5);
    expect(ids[ids.length - 1]).toBe('big5');
    expect(ids).not.toContain('big1');
    expect(JSON.stringify(h.session[EPHEMERAL_SESSION_KEY]).length).toBeLessThanOrEqual(6 * 1024 * 1024);
  });

  it('on a storage quota error evicts older analyses and retries once', async () => {
    await send(analyzeMsg('q1'));
    await send(analyzeMsg('q2'));
    let calls = 0;
    h.sessionSet = (items) => {
      calls++;
      const records = (items[EPHEMERAL_SESSION_KEY] as { records: unknown[] }).records;
      if (records.length > 1) throw new Error('Session storage quota bytes exceeded. Values were not stored.');
    };
    const res = await send(analyzeMsg('q3'));
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
    expect(sessionRecords()).toEqual(['q3']);
  });

  it('fails with a clear error when even the single analysis does not fit', async () => {
    h.sessionSet = () => {
      throw new Error('QUOTA_BYTES quota exceeded');
    };
    const res = await send(analyzeMsg('q4'));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/too large to hold for the session/);
  });

  it('caps the session store at 20 videos (oldest evicted)', async () => {
    for (let i = 0; i < 22; i++) expect((await send(analyzeMsg(`cap${i}`))).ok).toBe(true);
    const ids = sessionRecords();
    expect(ids).toHaveLength(20);
    expect(ids[0]).toBe('cap2');
    expect(ids[19]).toBe('cap21');
  });
});

describe('F4 KEEP_EPHEMERAL / DISCARD_EPHEMERAL', () => {
  it('KEEP saves the exact entry through the normal save path (index + broadcast) and clears the session copy', async () => {
    const analyzed = (await send(analyzeMsg('keep1'))).entry as KnowledgeEntry & { ephemeral?: true };
    const res = await send({ type: 'KEEP_EPHEMERAL', videoId: 'keep1' });
    expect(res.ok).toBe(true);
    const { ephemeral: _e, ...expected } = analyzed;
    void _e;
    // Same entry apart from the save-time stamps (see the KEEP timestamp tests below).
    const stamps = { savedAt: 0, updatedAt: 0 };
    expect({ ...res.entry, ...stamps }).toEqual({ ...expected, ...stamps });
    expect(h.db.get('keep1')).toEqual(res.entry);
    expect(h.db.get('keep1')).not.toHaveProperty('ephemeral');
    await vi.waitFor(() =>
      expect(h.indexEntryToRag.mock.calls.map((c) => (c[2] as KnowledgeEntry).videoId)).toEqual(['keep1'])
    );
    expect(h.broadcasts.map((b) => b.type)).toContain('ANALYSIS_COMPLETED');
    expect(sessionRecords()).toEqual([]);
  });

  it('KEEP stamps updatedAt (and savedAt for a new video) with the time it was kept', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-05T10:00:00Z'));
      const analyzed = (await send(analyzeMsg('keep2'))).entry as KnowledgeEntry;
      vi.setSystemTime(new Date('2026-01-14T10:00:00Z'));
      const keptAt = Date.now();
      const res = await send({ type: 'KEEP_EPHEMERAL', videoId: 'keep2' });
      expect(res.ok).toBe(true);
      expect(analyzed.updatedAt).toBeLessThan(keptAt);
      expect(res.entry.updatedAt).toBe(keptAt);
      expect(res.entry.savedAt).toBe(keptAt);
      expect((h.db.get('keep2') as KnowledgeEntry).updatedAt).toBe(keptAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('KEEP over an entry already in the Library keeps its savedAt and bumps updatedAt', async () => {
    const originalSavedAt = Date.UTC(2025, 5, 1);
    await send(analyzeMsg('keep3'));
    h.db.set('keep3', { videoId: 'keep3', savedAt: originalSavedAt, updatedAt: originalSavedAt });
    const before = Date.now();
    const res = await send({ type: 'KEEP_EPHEMERAL', videoId: 'keep3' });
    expect(res.ok).toBe(true);
    expect(res.entry.savedAt).toBe(originalSavedAt);
    expect(res.entry.updatedAt).toBeGreaterThanOrEqual(before);
  });

  it('KEEP of an unknown/expired video fails without saving', async () => {
    const res = await send({ type: 'KEEP_EPHEMERAL', videoId: 'nope' });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/expired/);
    expect(h.db.size).toBe(0);
  });

  it('DISCARD removes the session copy and saves nothing', async () => {
    await send(analyzeMsg('disc1'));
    expect(await send({ type: 'DISCARD_EPHEMERAL', videoId: 'disc1' })).toEqual({ ok: true, discarded: true });
    expect(await send({ type: 'DISCARD_EPHEMERAL', videoId: 'disc1' })).toEqual({ ok: true, discarded: false });
    expect(sessionRecords()).toEqual([]);
    expect(h.db.has('disc1')).toBe(false);
  });

  it('DISCARD tells YouTube tabs showing that video to reload it from the Library', async () => {
    const vid = 'discVideo01';
    h.tabs = [
      { id: 21, url: `https://www.youtube.com/watch?v=${vid}&t=30` },
      { id: 22, url: 'https://www.youtube.com/watch?v=otherVideo1' },
      { id: 23, url: 'https://www.youtube.com/' },
    ];
    await send(analyzeMsg(vid));
    h.tabMessages.length = 0;
    expect(await send({ type: 'DISCARD_EPHEMERAL', videoId: vid })).toEqual({ ok: true, discarded: true });
    expect(h.tabMessages).toEqual([{ tabId: 21, msg: { type: 'REFRESH_VIDEO' } }]);
    h.tabMessages.length = 0;
    await send({ type: 'DISCARD_EPHEMERAL', videoId: vid });
    expect(h.tabMessages).toEqual([]);
  });

  it('KEEP, DISCARD and ANALYZE_EPHEMERAL are refused from the YouTube tab', async () => {
    for (const msg of [
      { type: 'KEEP_EPHEMERAL', videoId: 'x' },
      { type: 'DISCARD_EPHEMERAL', videoId: 'x' },
      analyzeMsg('x'),
    ]) {
      const res = await send(msg, youtubeTab);
      expect(res.ok).toBe(false);
      expect(String(res.error)).toMatch(/not allowed/);
    }
  });
});

describe('F1 ASK_VIDEO', () => {
  const ask = (question: string) => ({ type: 'ASK_VIDEO', meta: meta('ask1'), transcript, question });

  it('answers with validated citations and drops hallucinated timestamps', async () => {
    h.aiReply.mockImplementation(async () => ({
      text: 'Gemini benchmarks were strong [1:00]; also at [4:44].',
      model: 'm',
      rateLimit: null,
    }));
    const res = await send(ask('How did gemini do on the benchmark?'));
    expect(res).toEqual({
      ok: true,
      answer: { text: 'Gemini benchmarks were strong [1:00]; also at.', citations: [{ sec: 60, label: '1:00' }] },
      droppedCitations: 1,
    });
    const prompt = String(h.aiReply.mock.calls[0]![1]);
    expect(prompt).toContain('<<<BEGIN UNTRUSTED TRANSCRIPT EXCERPTS>>>');
    expect(prompt).toContain('[1:00] the gemini benchmark results are strong');
    expect(h.db.size).toBe(0);
  });

  it('returns a friendly error when no AI engine is configured, without calling the AI', async () => {
    useTestAi({ apiProvider: 'openrouter', apiKey: '', providerKeys: {} });
    const res = await send(ask('anything?'));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NO_AI_ENGINE');
    expect(String(res.error)).toMatch(/needs an AI engine/);
    expect(h.aiReply).not.toHaveBeenCalled();
  });

  it('rejects empty questions and empty transcripts', async () => {
    expect((await send(ask('   '))).ok).toBe(false);
    expect((await send({ ...ask('q?'), transcript: [] })).ok).toBe(false);
    expect(h.aiReply).not.toHaveBeenCalled();
  });

  it('is extension-page only', async () => {
    const res = await send(ask('q?'), youtubeTab);
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/not allowed/);
  });

  it('surfaces AI failures as an error response', async () => {
    h.aiReply.mockImplementation(async () => {
      throw new Error('provider down');
    });
    const res = await send(ask('gemini?'));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/provider down/);
  });
});
