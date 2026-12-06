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
  aiReply: vi.fn(async (..._args: unknown[]) => ({ text: '{}', model: 'test-model', rateLimit: null })),
  tabsCreate: vi.fn(async (..._args: unknown[]) => ({ id: 77, windowId: 1 })),
  fetch: vi.fn(async (..._args: unknown[]) => new Response('not found', { status: 404 })),
}));

vi.mock('../src/shared/ai-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/ai-client')>();
  return {
    ...actual,
    callAiProviderDetailed: (...args: unknown[]) => h.aiReply(...args),
  };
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
      create: (...args: unknown[]) => h.tabsCreate(...args),
      update: async () => ({}),
      remove: async () => {},
      onRemoved: noopEvent,
    },
    windows: { update: async () => ({}) },
    // No chrome.alarms: the manifest has no "alarms" permission, so the outbox must degrade.
  });
  // No real network from the service worker under test (watch page / captions / SponsorBlock).
  vi.stubGlobal('fetch', (...args: unknown[]) => h.fetch(...args));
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
  h.indexEntryToRag.mockReset();
  h.indexEntryToRag.mockImplementation(async () => ({ skipped: false, chunkCount: 2 }));
  h.deleteVideoFromRag.mockReset();
  h.deleteVideoFromRag.mockImplementation(async () => {});
  h.aiReply.mockReset();
  h.aiReply.mockImplementation(async () => ({ text: '{}', model: 'test-model', rateLimit: null }));
  h.tabsCreate.mockClear();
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

  it('S-10: only the headless tab opened for the capture can resolve it', async () => {
    useTestAi();
    h.aiReply.mockImplementation(async () => ({ text: VALID_ANALYSIS, model: 'test-model', rateLimit: null }));
    const videoId = 'S10testVid1';
    expect((await send({ type: 'QUEUE_ADD', urlOrId: videoId })).ok).toBe(true);
    await vi.waitFor(() => expect(h.tabsCreate).toHaveBeenCalled());
    const capture = captureMessage(videoId);

    // A different YouTube tab (id 11) reporting the same video id is refused...
    expect((await send(capture, youtubeTab)).ok).toBe(false);
    expect(queueJob(videoId)?.status).toBe('fetching_transcript');
    expect(h.db.has(videoId)).toBe(false);

    // ...and the capture is still pending, so the real headless tab (id 77) is accepted.
    expect((await send(capture, headlessTab(videoId))).ok).toBe(true);
    await vi.waitFor(() => expect(queueJob(videoId)?.status).toBe('done'));
    expect(h.db.has(videoId)).toBe(true);
  });
});

const VALID_ANALYSIS = JSON.stringify({
  tldr: 'A sufficiently long summary of the video.',
  category: '',
  chapters: [{ title: 'Intro', startSec: 0, endSec: 60, summary: 's', relevance: 'normal', topicTags: [] }],
  detectedSponsors: [{ startSec: 60, endSec: 90, category: 'sponsor', reason: 'ad read' }],
  keyTakeaways: [],
  entities: [],
  tags: [],
});

function useTestAi(extra: Record<string, unknown> = {}) {
  h.local.chaptermind_settings = {
    ...(h.local.chaptermind_settings as Record<string, unknown>),
    apiProvider: 'openai',
    apiKey: 'sk-test',
    sponsorBlockEnabled: false,
    ...extra,
  };
}

function headlessTab(videoId: string) {
  return {
    id: RUNTIME_ID,
    url: `https://www.youtube.com/watch?v=${videoId}&cm_headless=1`,
    origin: 'https://www.youtube.com',
    tab: { id: 77, windowId: 1 },
  };
}

function captureMessage(videoId: string) {
  return {
    type: 'HEADLESS_TRANSCRIPT_CAPTURED',
    videoId,
    meta: {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: 'Queued Video',
      channelName: 'Chan',
      channelUrl: '',
      durationSec: 120,
      description: '',
    },
    transcript: [{ startSec: 0, durationSec: 5, text: 'hello world transcript' }],
    youtubeChapters: [],
  };
}

function queueJob(videoId: string): { status: string; error?: string } | undefined {
  const jobs = (h.local.chaptermind_queue_jobs_v1 as Array<{ videoId: string; status: string; error?: string }>) ?? [];
  return jobs.find((j) => j.videoId === videoId);
}

async function runQueueJob(videoId: string): Promise<{ status: string; error?: string }> {
  h.tabsCreate.mockClear();
  expect((await send({ type: 'QUEUE_ADD', urlOrId: videoId })).ok).toBe(true);
  await vi.waitFor(() => expect(h.tabsCreate).toHaveBeenCalled());
  expect((await send(captureMessage(videoId), headlessTab(videoId))).ok).toBe(true);
  await vi.waitFor(() => expect(['done', 'error']).toContain(queueJob(videoId)?.status));
  return queueJob(videoId)!;
}

describe('#18 one analyzeAndSave() for the API and the queue path (A-2, K15)', () => {
  const apiMsg = (videoId: string) => ({
    type: 'ANALYZE_VIDEO_API',
    meta: captureMessage(videoId).meta,
    transcript: captureMessage(videoId).transcript,
    youtubeChapters: [],
    sponsorSegments: [],
  });

  it('API path: a reply that is JSON but not an analysis is rejected and nothing is saved', async () => {
    useTestAi();
    h.aiReply.mockImplementation(async () => ({ text: '{"foo":"bar"}', model: 'm', rateLimit: null }));
    const res = await send(apiMsg('apiInvalid1'));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/strict analysis validation/);
    expect(h.db.has('apiInvalid1')).toBe(false);
  });

  it('queue path: the same non-analysis reply is rejected too (was accepted by the loose schema)', async () => {
    useTestAi();
    h.aiReply.mockImplementation(async () => ({ text: '{"foo":"bar"}', model: 'm', rateLimit: null }));
    const job = await runQueueJob('queueInval1');
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/strict analysis validation/);
    expect(h.db.has('queueInval1')).toBe(false);
  });

  it('queue path honours aiFallbackSponsorDetection=false like the API path', async () => {
    useTestAi({ aiFallbackSponsorDetection: false });
    h.aiReply.mockImplementation(async () => ({ text: VALID_ANALYSIS, model: 'm', rateLimit: null }));
    expect((await runQueueJob('queueNoSpon')).status).toBe('done');
    expect((h.db.get('queueNoSpon') as KnowledgeEntry).aiSponsors).toEqual([]);

    expect((await send(apiMsg('apiNoSpons1'))).ok).toBe(true);
    expect((h.db.get('apiNoSpons1') as KnowledgeEntry).aiSponsors).toEqual([]);
  });

  it('both paths ask the AI for JSON and save a validated entry', async () => {
    useTestAi();
    h.aiReply.mockImplementation(async () => ({ text: VALID_ANALYSIS, model: 'm', rateLimit: null }));
    expect((await runQueueJob('queueValid1')).status).toBe('done');
    expect((await send(apiMsg('apiValid001'))).ok).toBe(true);
    for (const id of ['queueValid1', 'apiValid001']) {
      const e = h.db.get(id) as KnowledgeEntry;
      expect(e.chapters).toHaveLength(1);
      expect(e.aiSponsors).toHaveLength(1);
      expect(e.aiProviderUsed).toBe('openai:m');
    }
    // expectJson=true on every analysis call
    expect(h.aiReply.mock.calls.every((c) => c[2] === true)).toBe(true);
  });
});

const OUTBOX_KEY = 'chaptermind_rag_outbox_v1';
type StoredOutbox = {
  records: Record<string, { videoId: string; op: string; attempts: number; nextAttemptAt: number }>;
};
/** The stored outbox record for a video (keys are per video and RAG origin). */
const outboxRec = (videoId: string) =>
  Object.values((h.local[OUTBOX_KEY] as StoredOutbox | undefined)?.records ?? {}).find((r) => r.videoId === videoId);

describe('#17 persisted RAG outbox in the service worker', () => {
  it('a failed delete is persisted, reported by RAG_OUTBOX_STATUS, and retried on the next save', async () => {
    h.deleteVideoFromRag.mockRejectedValueOnce(new Error('offline'));
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    await send({ type: 'KB_DELETE', videoId: 'v1' });
    await vi.waitFor(() =>
      expect(outboxRec('v1')?.attempts).toBe(1)
    );
    const status = (await send({ type: 'RAG_OUTBOX_STATUS' })) as { status: Record<string, unknown> };
    expect(status.status).toMatchObject({ pending: 1, blocked: null });
    expect((status.status.lastError as { message: string }).message).toContain('offline');

    // No chrome.alarms here: the next Library save drains whatever is due.
    outboxRec('v1')!.nextAttemptAt = 0;
    h.db.set('a1', makeEntry({ videoId: 'a1', trashedAt: 9 }));
    await send({ type: 'KB_RESTORE', videoId: 'a1' });
    await vi.waitFor(() => expect(deletedIds()).toEqual(['v1', 'v1']));
    await vi.waitFor(() => expect((h.local[OUTBOX_KEY] as StoredOutbox).records).toEqual({}));
  });

  it('keeps operations queued while RAG is turned off (endpoint still set)', async () => {
    enableRag({ ragEnabled: false });
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    await send({ type: 'KB_DELETE', videoId: 'v1' });
    await vi.waitFor(() => expect(outboxRec('v1')?.op).toBe('delete'));
    expect(h.deleteVideoFromRag).not.toHaveBeenCalled();
    const status = (await send({ type: 'RAG_OUTBOX_STATUS' })) as { status: Record<string, unknown> };
    expect(status.status).toMatchObject({ pending: 1, blocked: 'rag-off' });

    enableRag();
    await send({ type: 'RAG_OUTBOX_RETRY' });
    await vi.waitFor(() => expect(deletedIds()).toEqual(['v1']));
    await vi.waitFor(() => expect((h.local[OUTBOX_KEY] as StoredOutbox).records).toEqual({}));
  });

  it('KB_IMPORT_BULK writes every op to the outbox before the first request', async () => {
    let pendingAtFirstCall = -1;
    h.indexEntryToRag.mockImplementation(async () => {
      if (pendingAtFirstCall < 0) {
        pendingAtFirstCall = Object.keys((h.local[OUTBOX_KEY] as StoredOutbox).records).length;
      }
      return { skipped: false, chunkCount: 1 };
    });
    await send({
      type: 'KB_IMPORT_BULK',
      entries: [makeEntry({ videoId: 'b1' }), makeEntry({ videoId: 'b2' }), makeEntry({ videoId: 'b3' })],
    });
    await vi.waitFor(() => expect(indexedIds().sort()).toEqual(['b1', 'b2', 'b3']));
    expect(pendingAtFirstCall).toBe(3);
  });
});

describe('#16 settings import / export / origin change (S-3, S-7)', () => {
  const secrets = { ragApiKey: 'rag-secret', ragCfAccessClientId: 'cf-id', ragCfAccessClientSecret: 'cf-secret' };

  it('SETTINGS_SAVE clears RAG secrets when the RAG origin changes and the form re-sends them', async () => {
    enableRag(secrets);
    const res = (await send({
      type: 'SETTINGS_SAVE',
      settings: { ragEndpointUrl: 'https://other.example', ...secrets },
    })) as { settings: Record<string, unknown>; clearedSecrets: string[] };
    expect(res.settings).toMatchObject({ ragEndpointUrl: 'https://other.example', ragApiKey: '', ragCfAccessClientSecret: '' });
    expect(res.clearedSecrets).toEqual(['ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret']);
  });

  it('SETTINGS_SAVE keeps them with secretsConfirmedForNewOrigin, or when only the path changes', async () => {
    enableRag(secrets);
    const moved = (await send({
      type: 'SETTINGS_SAVE',
      settings: { ragEndpointUrl: 'https://moved.example', ...secrets },
      secretsConfirmedForNewOrigin: true,
    })) as { settings: Record<string, unknown> };
    expect(moved.settings.ragApiKey).toBe('rag-secret');
    const samePath = (await send({
      type: 'SETTINGS_SAVE',
      settings: { ragEndpointUrl: 'https://moved.example/v2', ...secrets },
    })) as { settings: Record<string, unknown> };
    expect(samePath.settings.ragApiKey).toBe('rag-secret');
  });

  it('SETTINGS_IMPORT drops secrets by default and holds endpoint changes for confirmation', async () => {
    enableRag(secrets);
    const res = (await send({
      type: 'SETTINGS_IMPORT',
      settings: { topicsCare: ['agents'], ragEndpointUrl: 'https://evil.example', ragApiKey: 'planted' },
    })) as Record<string, unknown>;
    expect(res).toMatchObject({
      ok: true,
      applied: ['topicsCare'],
      droppedSecrets: ['ragApiKey'],
      droppedEndpoints: ['ragEndpointUrl'],
      needsEndpointConfirmation: true,
    });
    const stored = h.local.chaptermind_settings as Record<string, unknown>;
    expect(stored).toMatchObject({ ragEndpointUrl: 'https://rag.example.workers.dev', ragApiKey: 'rag-secret', topicsCare: ['agents'] });
  });

  it('SETTINGS_IMPORT with confirmation applies the endpoint and clears the old origin secrets', async () => {
    enableRag(secrets);
    const res = (await send({
      type: 'SETTINGS_IMPORT',
      settings: { ragEndpointUrl: 'https://new.example', ragApiKey: 'planted' },
      allowSecrets: true,
      confirmEndpointChanges: true,
    })) as { settings: Record<string, unknown>; droppedSecrets: string[]; clearedSecrets: string[] };
    expect(res.settings).toMatchObject({ ragEndpointUrl: 'https://new.example', ragApiKey: '' });
    expect(res.droppedSecrets).toEqual(['ragApiKey']);
    expect(res.clearedSecrets).toContain('ragApiKey');
  });

  it('SETTINGS_IMPORT keeps secrets only with allowSecrets and unchanged endpoints', async () => {
    enableRag(secrets);
    const res = (await send({
      type: 'SETTINGS_IMPORT',
      settings: { ragEndpointUrl: 'https://rag.example.workers.dev', ragApiKey: 'restored' },
      allowSecrets: true,
    })) as { settings: Record<string, unknown> };
    expect(res.settings.ragApiKey).toBe('restored');
  });

  it('SETTINGS_EXPORT excludes secrets unless includeSecrets is set', async () => {
    enableRag(secrets);
    const safe = (await send({ type: 'SETTINGS_EXPORT' })) as { payload: Record<string, unknown>; includesSecrets: boolean };
    expect(safe.includesSecrets).toBe(false);
    expect(safe.payload).not.toHaveProperty('ragApiKey');
    expect(safe.payload.ragEndpointUrl).toBe('https://rag.example.workers.dev');
    const full = (await send({ type: 'SETTINGS_EXPORT', includeSecrets: true })) as { payload: Record<string, unknown> };
    expect(full.payload.ragApiKey).toBe('rag-secret');
  });

  it('new settings messages are refused from content scripts', async () => {
    expect((await send({ type: 'SETTINGS_EXPORT', includeSecrets: true }, youtubeTab)).ok).toBe(false);
    expect((await send({ type: 'SETTINGS_IMPORT', settings: {} }, chatgptTab)).ok).toBe(false);
  });
});

describe('#20 / #21 watch plans and pinned spans in the service worker', () => {
  const meta = {
    videoId: 'planVid01',
    url: 'https://www.youtube.com/watch?v=planVid01',
    title: 'Odoo debugging live demos walkthrough',
    channelName: 'Demo Channel',
    channelUrl: '',
    durationSec: 600,
  };
  const chapters = [
    { id: 'c1', title: 'Intro and setup', startTime: 0, endTime: 200, source: 'ai' },
    { id: 'c2', title: 'Odoo debugging live demo', startTime: 200, endTime: 400, source: 'ai' },
    { id: 'c3', title: 'Questions', startTime: 400, endTime: 600, source: 'ai' },
  ];
  const transcript = Array.from({ length: 60 }, (_, i) => ({
    startSec: i * 10,
    durationSec: 10,
    text: `Odoo debugging live demos walkthrough part ${i}`,
  }));

  it('PLAN_WATCH_CUT (no AI key) returns focus / normal / suggest_skip and honours stored pins', async () => {
    h.local.chaptermind_settings = {};
    const pin = await send({
      type: 'PROTECTED_SPAN_SET',
      videoId: meta.videoId,
      span: { id: 'c3', startSec: 400, endSec: 600, title: 'Questions' },
      protected: true,
    });
    expect(pin.ok).toBe(true);
    const res = (await send({
      type: 'PLAN_WATCH_CUT',
      meta,
      chapters,
      transcript,
      sponsorSegments: [],
      goalPrompt: 'Show the Odoo debugging. I know the setup.',
      budgetMinutes: 8,
      baseRate: 1.5,
    })) as { ok: boolean; usedAi: boolean; plan: { baseRate: number; segments: Array<{ id: string; action: string; protected: boolean }> } };
    expect(res.ok).toBe(true);
    expect(res.usedAi).toBe(false);
    expect(h.aiReply).not.toHaveBeenCalled();
    expect(res.plan.baseRate).toBe(1.5);
    for (const s of res.plan.segments) expect(['focus', 'normal', 'suggest_skip']).toContain(s.action);
    const c3 = res.plan.segments.find((s) => s.id === 'c3')!;
    expect(c3).toMatchObject({ protected: true, action: 'focus' });
  });

  it('PLAN_WATCH_CUT still refuses a transcript that does not belong to the video', async () => {
    h.local.chaptermind_settings = {};
    const res = await send({
      type: 'PLAN_WATCH_CUT',
      meta: { ...meta, durationSec: 100 },
      chapters,
      transcript, // runs to 590 s on a 100 s video
      sponsorSegments: [],
      goalPrompt: 'x',
      budgetMinutes: 5,
    });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/Refused to build/);
  });

  it('pins persist per video, can be removed, and the YouTube page may read and set them', async () => {
    const span = { id: 'ch-a', startSec: 10, endSec: 70, title: 'A' };
    const set = (await send({ type: 'PROTECTED_SPAN_SET', videoId: 'vidPins01', span, protected: true }, youtubeTab)) as {
      spans: unknown[];
    };
    expect(set.spans).toEqual([span]);
    expect(await send({ type: 'PROTECTED_SPANS_GET', videoId: 'vidPins01' }, youtubeTab)).toEqual({ spans: [span] });
    expect(await send({ type: 'PROTECTED_SPANS_GET', videoId: 'otherVid' })).toEqual({ spans: [] });
    await send({ type: 'PROTECTED_SPAN_SET', videoId: 'vidPins01', span, protected: false });
    expect(await send({ type: 'PROTECTED_SPANS_GET', videoId: 'vidPins01' })).toEqual({ spans: [] });
  });

  it('rejects malformed pins', async () => {
    const res = await send({ type: 'PROTECTED_SPAN_SET', videoId: 'v', span: { id: 'x', startSec: 5, endSec: 1 }, protected: true });
    expect(res.ok).toBe(false);
  });
});
