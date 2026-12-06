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

  it('GET_EPHEMERAL re-reads it from the panel and from the YouTube tab', async () => {
    await send(analyzeMsg('eph3'));
    expect((await send({ type: 'GET_EPHEMERAL', videoId: 'eph3' })).entry.videoId).toBe('eph3');
    expect((await send({ type: 'GET_EPHEMERAL', videoId: 'eph3' }, youtubeTab)).entry.ephemeral).toBe(true);
    expect((await send({ type: 'GET_EPHEMERAL', videoId: 'none' })).entry).toBeNull();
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
    expect(res.entry).toEqual(expected);
    expect(h.db.get('keep1')).toEqual(expected);
    expect(h.db.get('keep1')).not.toHaveProperty('ephemeral');
    await vi.waitFor(() =>
      expect(h.indexEntryToRag.mock.calls.map((c) => (c[2] as KnowledgeEntry).videoId)).toEqual(['keep1'])
    );
    expect(h.broadcasts.map((b) => b.type)).toContain('ANALYSIS_COMPLETED');
    expect(sessionRecords()).toEqual([]);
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
