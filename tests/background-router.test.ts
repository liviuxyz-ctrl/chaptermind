/**
 * Drives the real service-worker router (src/background/index.ts) with a mocked chrome.* and an
 * in-memory Library, to check that every Library write keeps the RAG index in step (R-1, R-7, G-13)
 * and that the per-origin sender policy is enforced (S-9, S-10).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { versionForEntry, versionsForEntries } from '../src/background/services/entry-version';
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
    updateEntryAtomic: async (id: string, update: (current?: KnowledgeEntry) => KnowledgeEntry) => {
      const next = update(h.db.get(id) as KnowledgeEntry | undefined);
      h.db.set(id, structuredClone(next));
      return next;
    },
    putEntry: async (e: { videoId: string }) => {
      h.db.set(e.videoId, structuredClone(e));
    },
    commitImport: async (expected: Map<string, KnowledgeEntry | undefined>, writes: KnowledgeEntry[]) => {
      for (const [id, prior] of expected) expect(h.db.get(id)).toEqual(prior);
      for (const row of writes) h.db.set(row.videoId, structuredClone(row));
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
    get: async (key: string | string[]) => Object.fromEntries(
      (Array.isArray(key) ? key : [key]).filter(id => id in store).map(id => [id, store[id]])
    ),
    set: async (items: Record<string, unknown>) => {
      Object.assign(store, structuredClone(items));
    },
    remove: async (key: string | string[]) => {
      for (const id of Array.isArray(key) ? key : [key]) delete store[id];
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

async function reviewedTrash(type: 'KB_DELETE' | 'KB_RESTORE', videoId: string) {
  if (type === 'KB_DELETE' && !(h.db.get(videoId) as KnowledgeEntry)?.trashedAt) {
    expect((await send({ type: 'KB_TRASH', videoId })).ok).toBe(true);
  }
  return send({ type, videoId, trashVersion: await versionForEntry(videoId) });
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
  it.each(['KB_DELETE', 'KB_RESTORE', 'KB_EMPTY_TRASH'])('%s rejects an unversioned pre-upgrade action', async type => {
    const row = makeEntry({ trashedAt: Date.now() });
    h.db.set('v1', row);
    expect(await send({ type, videoId: 'v1' })).toMatchObject({ ok: false });
    expect(h.db.get('v1')).toEqual(row);
    expect(deletedIds()).toEqual([]);
  });

  it('keeps an acknowledged watch edit safe from old trash confirmations', async () => {
    h.db.set('v1', makeEntry({ trashedAt: Date.now() }));
    const version = await versionForEntry('v1');
    expect(await send({ type: 'KB_SET_WATCH_STATUS', videoId: 'v1', watchStatus: 'watched' }))
      .toMatchObject({ ok: true, entry: { watchStatus: 'watched' } });
    for (const type of ['KB_DELETE', 'KB_RESTORE', 'KB_EMPTY_TRASH']) {
      expect(await send({ type, videoId: 'v1', trashVersion: version, trashVersions: { v1: version } }))
        .toMatchObject({ ok: false, code: 'stale-trash' });
    }
    expect(h.db.get('v1')).toMatchObject({ watchStatus: 'watched' });
    expect(deletedIds()).toEqual([]);
  });

  it('rejects stale permanent delete, Restore and Undo after restore and identical re-trash', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1800000000000);
    try {
      h.db.set('v1', makeEntry());
      const trash = () => send({ type: 'KB_TRASH', videoId: 'v1' });
      const version = (await trash()).trashVersion;
      const click = (type: string) => send({ type, videoId: 'v1', trashVersion: version });
      expect((await click('KB_RESTORE')).ok).toBe(true);
      expect((await click('KB_DELETE')).ok).toBe(false);
      expect((h.db.get('v1') as KnowledgeEntry).trashedAt).toBeUndefined();
      const again = await trash();
      expect(again.trashVersion).not.toEqual(version);
      expect((await click('KB_RESTORE')).ok).toBe(false);
      expect((await click('KB_DELETE')).ok).toBe(false);
      expect(h.db.get('v1')).toEqual(again.entry);
      expect((await send({ type: 'KB_RESTORE', videoId: 'v1', trashVersion: again.trashVersion })).ok).toBe(true);
    } finally { now.mockRestore(); }
  });

  it('refuses to empty a changed set including equal-count trash replacements', async () => {
    h.db.set('v1', makeEntry());
    h.db.set('v2', makeEntry({ videoId: 'v2' }));
    const first = await send({ type: 'KB_TRASH', videoId: 'v1' });
    const panelList = () => send({ type: 'KB_LIST', withTrashVersions: true });
    const reviewed = (await panelList()).trashVersions;
    const empty = () => send({ type: 'KB_EMPTY_TRASH', trashVersions: reviewed });
    await send({ type: 'KB_TRASH', videoId: 'v2' });
    expect((await empty()).ok).toBe(false);
    expect(h.db.size).toBe(2);
    expect((await send({ type: 'KB_RESTORE', videoId: 'v1', trashVersion: first.trashVersion })).ok).toBe(true);
    expect((await empty()).ok).toBe(false);
    expect(h.db.size).toBe(2);
    expect(await send({ type: 'KB_EMPTY_TRASH', trashVersions: (await panelList()).trashVersions }))
      .toEqual({ ok: true, deletedCount: 1 });
    expect([...h.db.keys()]).toEqual(['v1']);
  });

  it('KB_DELETE (permanent delete) removes the video from the RAG index', async () => {
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    expect(await reviewedTrash('KB_DELETE', 'v1')).toEqual({ ok: true });
    await vi.waitFor(() => expect(deletedIds()).toEqual(['v1']));
    expect(h.db.has('v1')).toBe(false);
  });

  it.each([
    ['KB_EMPTY_TRASH', false], ['KB_EMPTY_TRASH', true],
    ['KB_LIST', false], ['KB_LIST', true],
  ] as const)('%s skips a later trash candidate restored during cleanup (retrash: %s)', async (type, retrash) => {
    const storage = await import('../src/shared/kb-storage');
    h.db.set('t1', makeEntry({ videoId: 't1', trashedAt: 20 }));
    h.db.set('t2', makeEntry({ videoId: 't2', trashedAt: 10 }));
    const started = deferred<void>();
    const resume = deferred<void>();
    const deletion = vi.spyOn(storage, 'deleteEntry').mockImplementationOnce(async id => {
      started.resolve();
      await resume.promise;
      h.db.delete(id);
    });
    const cleanup = send(type === 'KB_EMPTY_TRASH'
      ? { type, trashVersions: await versionsForEntries(['t1', 't2']) } : { type });
    try {
      await started.promise;
      expect((await reviewedTrash('KB_RESTORE', 't2')).ok).toBe(true);
      if (retrash) {
        // A manual batch must also skip a newer trip to Trash at the very
        // same timestamp. The retention sweep uses the real expiration date.
        const clock = type === 'KB_EMPTY_TRASH' ? vi.spyOn(Date, 'now').mockReturnValue(10) : null;
        try {
          expect((await send({ type: 'KB_TRASH', videoId: 't2' })).ok).toBe(true);
        } finally { clock?.mockRestore(); }
      }
      const changed = h.db.get('t2');
      expect(changed).toBeDefined();
      resume.resolve();
      const result = await cleanup;
      expect(h.db.has('t1')).toBe(false);
      expect(h.db.get('t2')).toEqual(changed);
      expect(deletion.mock.calls).toEqual([['t1']]);
      if (type === 'KB_EMPTY_TRASH') expect(result).toEqual({ ok: true, deletedCount: 1 });
      else expect(result.entries).toEqual([changed]);
    } finally {
      resume.resolve();
      await cleanup;
      deletion.mockRestore();
    }
  });

  it('skips a watch edit accepted while Empty Trash deletes the preceding item', async () => {
    const storage = await import('../src/shared/kb-storage');
    h.db.set('t1', makeEntry({ videoId: 't1', trashedAt: 20 }));
    h.db.set('t2', makeEntry({ videoId: 't2', trashedAt: 10 }));
    const deletion = vi.spyOn(storage, 'deleteEntry').mockImplementationOnce(async id => {
      expect(await send({ type: 'KB_SET_WATCH_STATUS', videoId: 't2', watchStatus: 'watched' }))
        .toMatchObject({ ok: true });
      h.db.delete(id);
    });
    try {
      const trashVersions = await versionsForEntries(['t1', 't2']);
      expect(await send({ type: 'KB_EMPTY_TRASH', trashVersions })).toEqual({ ok: true, deletedCount: 1 });
      expect(h.db.get('t2')).toMatchObject({ watchStatus: 'watched' });
    } finally {
      deletion.mockRestore();
    }
  });

  it('holds the video gate through deletion and does not count a concurrent manual delete twice', async () => {
    const storage = await import('../src/shared/kb-storage');
    h.db.set('t1', makeEntry({ videoId: 't1', trashedAt: 20 }));
    h.db.set('t2', makeEntry({ videoId: 't2', trashedAt: 10 }));
    const deletion = vi.spyOn(storage, 'deleteEntry').mockImplementationOnce(async id => {
      const locks = await navigator.locks.query();
      expect(locks.held?.some(lock => lock.name === 'chaptermind:library:edit:' + id)).toBe(true);
      expect(await reviewedTrash('KB_DELETE', 't2')).toEqual({ ok: true });
      h.db.delete(id);
    });
    try {
      expect(await send({ type: 'KB_EMPTY_TRASH', trashVersions: await versionsForEntries(['t1', 't2']) })).toEqual({ ok: true, deletedCount: 1 });
      expect(deletion.mock.calls).toEqual([['t1'], ['t2']]);
      expect(h.db.size).toBe(0);
    } finally {
      deletion.mockRestore();
    }
  });

  it('KB_EMPTY_TRASH removes every trashed video from the RAG index', async () => {
    h.db.set('t1', makeEntry({ videoId: 't1', trashedAt: 5 }));
    h.db.set('t2', makeEntry({ videoId: 't2', trashedAt: 6 }));
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    expect(await send({ type: 'KB_EMPTY_TRASH', trashVersions: await versionsForEntries(['t1', 't2']) })).toEqual({ ok: true, deletedCount: 2 });
    await vi.waitFor(() => expect(deletedIds().sort()).toEqual(['t1', 't2']));
    expect(indexedIds()).toEqual([]);
  });

  it('KB_RESTORE re-indexes the restored video', async () => {
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    await reviewedTrash('KB_RESTORE', 'v1');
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
    await send({ type: 'KB_DELETE_TAG_GLOBAL', tag: 'alpha', expectedVideoIds: ['a'] });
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

  it('restores a blank Library once, counting bad rows, exact repeats and repeated IDs separately', async () => {
    const first = makeEntry({ myTake: 'keep', spaceId: 'dev' });
    const second = makeEntry({ videoId: 'v2', spaceId: 'finance' });
    const entries = [first, second, { ...first, myTake: 'older' }, null, {}, { ...first, videoId: ' ' },
      { ...first, videoId: undefined }, { ...first, tags: [null] }, { ...first, knowledgeCards: [null] }];
    const request = { type: 'KB_IMPORT_BULK', entries };
    const preview = await send({ ...request, preview: true });
    expect(preview).toMatchObject({ created: 2, replaced: 0, skipped: 0, duplicate: 1, invalid: 6 });
    expect(h.db.size).toBe(0);
    expect(indexedIds()).toEqual([]);
    expect(await send({ ...request, token: preview.token })).toMatchObject({ count: 2,
      created: 2, replaced: 0, skipped: 0, duplicate: 1, invalid: 6 });
    expect([...h.db.values()]).toEqual([first, second]);
    await vi.waitFor(() => expect(indexedIds().sort()).toEqual(['v1', 'v2']));
    expect(await send(request)).toMatchObject({ count: 0, created: 0, replaced: 0, skipped: 0, duplicate: 3, invalid: 6 });
    expect(indexedIds()).toHaveLength(2);
  });

  it('preserves duplicates and requires explicit acceptance to replace a same-Space conflict', async () => {
    const old = makeEntry({ updatedAt: 1, myTake: 'earlier', spaceId: 'dev' });
    const current = makeEntry({ myTake: 'local note', watchedSec: 8, spaceId: 'dev' });
    h.db.set('v1', current);
    const request = { type: 'KB_IMPORT_BULK', entries: [old] };
    const preview = await send({ ...request, preview: true });
    expect(preview).toMatchObject({ conflicts: 1, conflictIds: ['dev / v1'], skipped: 1, replaced: 0 });
    expect(await send(request)).toMatchObject({ count: 0, skipped: 1 });
    expect(await send({ ...request, replace: true })).toHaveProperty('error');
    expect(h.db.get('v1')).toEqual(current);
    expect(indexedIds()).toEqual([]);
    expect(await send({ ...request, replace: true, token: preview.token })).toMatchObject({ replaced: 1, skipped: 0 });
    expect(h.db.get('v1')).toEqual(old);
    const reordered = Object.fromEntries(Object.entries(old).reverse());
    expect(await send({ ...request, entries: [reordered] })).toMatchObject({ duplicate: 1, count: 0 });
    await vi.waitFor(() => expect(indexedIds()).toEqual(['v1']));
  });

  it('refuses a stale preview after a same-timestamp edit or a file change without a partial restore', async () => {
    const current = makeEntry({ myTake: 'mine' });
    h.db.set('v1', current);
    const entries = [makeEntry({ videoId: 'v2' }), makeEntry()];
    const request = { type: 'KB_IMPORT_BULK', entries };
    const { token } = await send({ ...request, preview: true });
    expect(await send({ ...request, entries: [entries[0]], token })).toHaveProperty('error');
    const changed = { ...current, myTake: 'changed' };
    h.db.set('v1', changed);
    expect(await send({ ...request, token, replace: true })).toHaveProperty('error');
    expect([...h.db.values()]).toEqual([changed]);
    expect(indexedIds()).toEqual([]);
  });

  it('never remaps removed Spaces or overwrites across explicit and inferred Space boundaries', async () => {
    const current = makeEntry({ category: 'Finance' });
    h.db.set('v1', current);
    const entries = [makeEntry({ spaceId: 'dev' }), makeEntry({ videoId: 'v2', spaceId: 'removed' })];
    const request = { type: 'KB_IMPORT_BULK', entries };
    const preview = await send({ ...request, preview: true });
    expect(preview).toMatchObject({ blocked: 2, conflicts: 0, skipped: 2 });
    expect(await send({ ...request, replace: true, token: preview.token })).toMatchObject({ count: 0, skipped: 2 });
    expect([...h.db.values()]).toEqual([current]);
    expect(indexedIds()).toEqual([]);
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
    await reviewedTrash('KB_RESTORE', 'v1');
    await reviewedTrash('KB_DELETE', 'v1');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.indexEntryToRag).not.toHaveBeenCalled();
    expect(h.deleteVideoFromRag).not.toHaveBeenCalled();
  });

  it('a failing RAG delete does not fail the permanent delete', async () => {
    h.deleteVideoFromRag.mockRejectedValueOnce(new Error('offline'));
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    expect(await reviewedTrash('KB_DELETE', 'v1')).toEqual({ ok: true });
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

  it.each(['delete', 'trash', 'replace', 'older backup', 'title only', 'channel only', 'trash and restore', 'delete and import', 'same date import', 'edit'])('checks the original Library target after delayed API reply: %s', async change => {
    useTestAi();
    const videoId = 'manualE2e01';
    const original = makeEntry({ videoId, myTake: 'before' });
    h.db.set(videoId, original);
    const reply = deferred<{ text: string; model: string; rateLimit: null }>();
    h.aiReply.mockImplementationOnce(() => reply.promise);
    const pending = send(apiMsg(videoId));
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
    if (change === 'delete') await reviewedTrash('KB_DELETE', videoId);
    if (change === 'trash') await send({ type: 'KB_TRASH', videoId });
    if (change === 'replace') h.db.set(videoId, { ...original, savedAt: original.savedAt + 1 });
    if (change === 'older backup') h.db.set(videoId, { ...original, tldr: 'Restored analysis' });
    if (change === 'title only') h.db.set(videoId, { ...original, title: 'Corrected title' });
    if (change === 'channel only') h.db.set(videoId, { ...original, channelName: 'Corrected channel' });
    if (change === 'trash and restore') {
      expect((await send({ type: 'KB_TRASH', videoId })).ok).toBe(true);
      expect((await reviewedTrash('KB_RESTORE', videoId)).ok).toBe(true);
    }
    if (change === 'delete and import' || change === 'same date import') {
      if (change === 'delete and import') expect((await reviewedTrash('KB_DELETE', videoId)).ok).toBe(true);
      const restored = change === 'delete and import' ? original : { ...original, watchedSec: 8 };
      const request = { type: 'KB_IMPORT_BULK', entries: [restored] };
      const preview = await send({ ...request, preview: true });
      expect(await send({ ...request, replace: true, token: preview.token })).toMatchObject({ ok: true, count: 1 });
      expect(h.db.get(videoId)).toEqual(restored);
    }
    if (change === 'edit') await send({ type: 'KB_SET_STANCE', videoId, myTake: 'Keep my note' });
    const before = structuredClone(h.db.get(videoId));
    reply.resolve({ text: VALID_ANALYSIS, model: 'm', rateLimit: null });
    const result = await pending;
    if (change === 'edit') {
      expect(result.ok).toBe(true);
      expect(h.db.get(videoId)).toMatchObject({ myTake: 'Keep my note', tldr: JSON.parse(VALID_ANALYSIS).tldr });
    } else {
      expect(h.db.get(videoId)).toEqual(before);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/Library/);
    }
  });

  it('does not resurrect a queued video deleted during transcript capture', async () => {
    useTestAi();
    const videoId = 'queueNoSpon';
    h.db.set(videoId, makeEntry({ videoId }));
    h.aiReply.mockImplementationOnce(async () => ({ text: VALID_ANALYSIS, model: 'm', rateLimit: null }));
    h.tabsCreate.mockClear();
    expect((await send({ type: 'QUEUE_ADD', urlOrId: videoId })).ok).toBe(true);
    await vi.waitFor(() => expect(h.tabsCreate).toHaveBeenCalled());
    await reviewedTrash('KB_DELETE', videoId);
    expect((await send(captureMessage(videoId), headlessTab(videoId))).ok).toBe(true);
    await vi.waitFor(() => expect(['done', 'error']).toContain(queueJob(videoId)?.status));
    expect(h.db.has(videoId)).toBe(false);
    expect(queueJob(videoId)?.status).toBe('error');
  });

  it.each(['analysis', 'clip', 'trash'])('checks what arrived during a first save: %s', async arrival => {
    useTestAi();
    const videoId = 'manualE2e01';
    const reply = deferred<{ text: string; model: string; rateLimit: null }>();
    h.aiReply.mockImplementationOnce(() => reply.promise);
    const pending = send(apiMsg(videoId));
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
    if (arrival === 'clip') {
      await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: captureMessage(videoId).meta, text: 'My clip', timestampSec: 8 });
    } else {
      h.db.set(videoId, makeEntry({ videoId, trashedAt: arrival === 'trash' ? 999 : undefined }));
    }
    const before = structuredClone(h.db.get(videoId));
    reply.resolve({ text: VALID_ANALYSIS, model: 'm', rateLimit: null });
    const result = await pending;
    if (arrival === 'clip') {
      expect(result.ok).toBe(true);
      expect(h.db.get(videoId)).toMatchObject({ tldr: JSON.parse(VALID_ANALYSIS).tldr,
        keyTakeaways: expect.arrayContaining([expect.objectContaining({ text: 'My clip' })]) });
    } else {
      expect(result.ok).toBe(false);
      expect(h.db.get(videoId)).toEqual(before);
    }
  });

  it('keeps edits made while the provider is still analyzing', async () => {
    useTestAi();
    const videoId = 'manualE2e01';
    h.db.set(videoId, makeEntry({ videoId, savedAt: 123 }));
    const reply = deferred<{ text: string; model: string; rateLimit: null }>();
    h.aiReply.mockImplementationOnce(() => reply.promise);
    const pending = send(apiMsg(videoId));
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
    const viewer: Partial<KnowledgeEntry> = { savedAt: 123, category: 'mine', watchStatus: 'want', watchedSec: 0, watchedPercent: 0,
      myTake: 'New note', stance: 'caveat', spaceId: 'finance' };
    h.db.set(videoId, makeEntry({ videoId, ...viewer, updatedAt: 998 }));
    reply.resolve({ text: VALID_ANALYSIS, model: 'm', rateLimit: null });
    expect((await pending).ok).toBe(true);
    expect(h.db.get(videoId)).toMatchObject({ ...viewer, tldr: JSON.parse(VALID_ANALYSIS).tldr });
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
    await reviewedTrash('KB_DELETE', 'v1');
    await vi.waitFor(() =>
      expect(outboxRec('v1')?.attempts).toBe(1)
    );
    const status = (await send({ type: 'RAG_OUTBOX_STATUS' })) as { status: Record<string, unknown> };
    expect(status.status).toMatchObject({ pending: 1, blocked: null });
    expect((status.status.lastError as { message: string }).message).toContain('offline');

    // No chrome.alarms here: the next Library save drains whatever is due.
    outboxRec('v1')!.nextAttemptAt = 0;
    h.db.set('a1', makeEntry({ videoId: 'a1', trashedAt: 9 }));
    await reviewedTrash('KB_RESTORE', 'a1');
    await vi.waitFor(() => expect(deletedIds()).toEqual(['v1', 'v1']));
    await vi.waitFor(() => expect((h.local[OUTBOX_KEY] as StoredOutbox).records).toEqual({}));
  });

  it('keeps operations queued while RAG is turned off (endpoint still set)', async () => {
    enableRag({ ragEnabled: false });
    h.db.set('v1', makeEntry({ trashedAt: 5 }));
    await reviewedTrash('KB_DELETE', 'v1');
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

  it('compares the topic snapshot inside the write queue and preserves content rights', async () => {
    enableRag(secrets);
    const { topicsCare, topicsIgnore, topicsAllow } = (await send({ type: 'SETTINGS_GET' })).settings as {
      topicsCare: string[]; topicsIgnore: string[]; topicsAllow: string[];
    };
    const expectedTopics = { topicsCare, topicsIgnore, topicsAllow };
    const [panelSave, hudSave] = await Promise.all([
      send({ type: 'SETTINGS_SAVE', expectedTopics, settings: { topicsCare: ['North'] } }),
      send({ type: 'SETTINGS_SAVE', expectedTopics, settings: { topicsIgnore: ['South'] } }, youtubeTab),
    ]);
    expect(panelSave.settings).toMatchObject({ topicsCare: ['North'] });
    expect(hudSave).toEqual({ topicConflict: true });
    const retry = await send({
      type: 'SETTINGS_SAVE', expectedTopics: { ...expectedTopics, topicsCare: ['North'] },
      settings: { topicsIgnore: ['South'], topicsAllow: ['forbidden'], ragApiKey: 'replacement' },
    }, youtubeTab);
    expect(retry.settings).toMatchObject({ topicsCare: ['North'], topicsIgnore: ['South'], topicsAllow, ragApiKey: '' });
    expect((await send({ type: 'SETTINGS_GET' })).settings).toMatchObject({
      topicsCare: ['North'], topicsIgnore: ['South'], topicsAllow, ragApiKey: secrets.ragApiKey,
    });
  });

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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function workerState() {
  return import('../src/background/state');
}

/** Waits until no queue job of this worker is still running (module state outlives each test). */
async function waitForQueueIdle() {
  const { getInFlightQueueVideoIds } = await workerState();
  await vi.waitFor(() => expect([...getInFlightQueueVideoIds()]).toEqual([]));
}

/** Queues a video and feeds its headless capture, so the job reaches the AI call. */
async function startQueueJobToAi(videoId: string) {
  const before = h.tabsCreate.mock.calls.length;
  expect((await send({ type: 'QUEUE_ADD', urlOrId: videoId })).ok).toBe(true);
  await vi.waitFor(() => expect(h.tabsCreate.mock.calls.length).toBeGreaterThan(before));
  expect((await send(captureMessage(videoId), headlessTab(videoId))).ok).toBe(true);
  await vi.waitFor(() => expect(queueJob(videoId)?.status).toBe('analyzing'));
}

describe('queue cancel stops the job at every stage and keeps its slot until it stops', () => {
  it('QUEUE_REMOVE during the AI call aborts it, saves nothing, and holds the slot meanwhile', async () => {
    await waitForQueueIdle();
    useTestAi();
    const ai = deferred<{ text: string; model: string; rateLimit: null }>();
    let aiSignal: AbortSignal | undefined;
    h.aiReply.mockImplementation(async (...args: unknown[]) => {
      aiSignal = (args[4] as { signal?: AbortSignal } | undefined)?.signal;
      return ai.promise; // a provider that ignores the abort and answers anyway
    });
    const { getInFlightQueueVideoIds } = await workerState();

    await startQueueJobToAi('cancelAiV01');
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
    expect(aiSignal?.aborted).toBe(false);

    // Second slot: a job waiting for its headless capture.
    const createdBefore = h.tabsCreate.mock.calls.length;
    expect((await send({ type: 'QUEUE_ADD', urlOrId: 'cancelCap02' })).ok).toBe(true);
    await vi.waitFor(() => expect(h.tabsCreate.mock.calls.length).toBe(createdBefore + 1));

    const removed = (await send({ type: 'QUEUE_REMOVE', videoId: 'cancelAiV01' })) as {
      jobs: Array<{ videoId: string }>;
    };
    expect(removed.jobs.map((j) => j.videoId)).not.toContain('cancelAiV01');
    expect(aiSignal?.aborted).toBe(true);
    // Still running until the AI call returns, so it still counts against the cap of 2...
    expect(getInFlightQueueVideoIds().has('cancelAiV01')).toBe(true);
    expect((await send({ type: 'QUEUE_ADD', urlOrId: 'cancelNew03' })).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.tabsCreate.mock.calls.length).toBe(createdBefore + 1); // cancelNew03 has not started

    // ...and when the reply arrives anyway, nothing is saved and the slot is released.
    ai.resolve({ text: VALID_ANALYSIS, model: 'm', rateLimit: null });
    await vi.waitFor(() => expect(getInFlightQueueVideoIds().has('cancelAiV01')).toBe(false));
    expect(h.db.has('cancelAiV01')).toBe(false);
    expect(queueJob('cancelAiV01')).toBeUndefined();
    await vi.waitFor(() => expect(h.tabsCreate.mock.calls.length).toBe(createdBefore + 2)); // cancelNew03 starts

    await send({ type: 'QUEUE_REMOVE', videoId: 'cancelCap02' });
    await send({ type: 'QUEUE_REMOVE', videoId: 'cancelNew03' });
    await waitForQueueIdle();
  });

  it('a video re-added right after QUEUE_REMOVE is not overwritten by the cancelled run', async () => {
    await waitForQueueIdle();
    useTestAi();
    const ai = deferred<{ text: string; model: string; rateLimit: null }>();
    h.aiReply.mockImplementationOnce(async () => ai.promise);
    await startQueueJobToAi('cancelReadd');
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
    await send({ type: 'QUEUE_REMOVE', videoId: 'cancelReadd' });
    await send({ type: 'QUEUE_ADD', urlOrId: 'cancelReadd' });
    ai.resolve({ text: '{"foo":"bar"}', model: 'm', rateLimit: null }); // would have been an error
    await new Promise((r) => setTimeout(r, 20));
    // The new job is never marked with the old run's error, and nothing was saved.
    expect(queueJob('cancelReadd')?.error).toBeUndefined();
    expect(h.db.has('cancelReadd')).toBe(false);
    await send({ type: 'QUEUE_REMOVE', videoId: 'cancelReadd' });
    await waitForQueueIdle();
  });

  it('recoverStaleQueueJobs leaves a long-running job of this worker alone and recovers orphans', async () => {
    await waitForQueueIdle();
    useTestAi();
    expect((await send({ type: 'QUEUE_ADD', urlOrId: 'longRunVid1' })).ok).toBe(true);
    await vi.waitFor(() => expect(queueJob('longRunVid1')?.status).toBe('fetching_transcript'));
    const jobs = h.local.chaptermind_queue_jobs_v1 as Array<Record<string, unknown>>;
    // Running for 5 minutes in this worker (slow capture / slow model)...
    for (const j of jobs) if (j.videoId === 'longRunVid1') j.updatedAt = Date.now() - 300_000;
    // ...plus a job a previous worker lifetime left as "analyzing".
    jobs.push({ videoId: 'orphanVid01', url: 'u', title: 't', status: 'analyzing', addedAt: 1, updatedAt: Date.now() });
    const listed = (await send({ type: 'QUEUE_LIST' })) as { jobs: Array<{ videoId: string; status: string }> };
    expect(listed.jobs.find((j) => j.videoId === 'longRunVid1')?.status).toBe('fetching_transcript');
    expect(listed.jobs.find((j) => j.videoId === 'orphanVid01')?.status).toBe('queued');
    await send({ type: 'QUEUE_REMOVE', videoId: 'longRunVid1' });
    await send({ type: 'QUEUE_REMOVE', videoId: 'orphanVid01' });
    await waitForQueueIdle();
  });

  it('isOrphanedRunningJob: only running jobs missing from the in-flight set', async () => {
    const { isOrphanedRunningJob } = await import('../src/background/services/queue');
    const job = (status: string) =>
      ({ videoId: 'v', url: '', title: '', status, addedAt: 0, updatedAt: 0 }) as Parameters<
        typeof isOrphanedRunningJob
      >[0];
    expect(isOrphanedRunningJob(job('analyzing'), new Set())).toBe(true);
    expect(isOrphanedRunningJob(job('fetching_transcript'), new Set())).toBe(true);
    expect(isOrphanedRunningJob(job('analyzing'), new Set(['v']))).toBe(false);
    expect(isOrphanedRunningJob(job('queued'), new Set())).toBe(false);
    expect(isOrphanedRunningJob(job('done'), new Set())).toBe(false);
  });
});

describe('CANCEL_JOB for the panel progress-row jobs', () => {
  const meta = captureMessage('panelJob001').meta;
  const transcript = Array.from({ length: 30 }, (_, i) => ({
    startSec: i * 4,
    durationSec: 4,
    text: `Queued Video chan line ${i}`,
  }));
  const cases: Array<[string, Record<string, unknown>]> = [
    ['ANALYZE_VIDEO_API', { type: 'ANALYZE_VIDEO_API', meta, transcript, youtubeChapters: [], sponsorSegments: [] }],
    ['DEEP_SKIP_SCAN', { type: 'DEEP_SKIP_SCAN', meta, transcript, sponsorSegments: [] }],
    [
      'PLAN_WATCH_CUT',
      {
        type: 'PLAN_WATCH_CUT',
        meta,
        chapters: [{ id: 'c1', title: 'Intro', startTime: 0, endTime: 120, source: 'ai' }],
        transcript,
        sponsorSegments: [],
        goalPrompt: 'intro',
        budgetMinutes: 1,
      },
    ],
  ];

  for (const [type, msg] of cases) {
    it(`${type} with a jobId is cancelled: the AI call is aborted and nothing is applied`, async () => {
      useTestAi();
      const ai = deferred<{ text: string; model: string; rateLimit: null }>();
      let aiSignal: AbortSignal | undefined;
      h.aiReply.mockImplementation(async (...args: unknown[]) => {
        aiSignal = (args[4] as { signal?: AbortSignal } | undefined)?.signal;
        return ai.promise;
      });
      const jobId = `job-${type}`;
      const reply = send({ ...msg, jobId });
      await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
      expect(await send({ type: 'CANCEL_JOB', jobId })).toEqual({ ok: true, cancelled: true });
      expect(aiSignal?.aborted).toBe(true);
      ai.resolve({ text: VALID_ANALYSIS, model: 'm', rateLimit: null });
      expect(await reply).toEqual({ ok: false, error: 'Cancelled by user.' });
      expect(h.db.has('panelJob001')).toBe(false);
      // Finished jobs are forgotten; unknown ids are a no-op.
      expect(await send({ type: 'CANCEL_JOB', jobId })).toEqual({ ok: true, cancelled: false });
    });
  }

  it('without a jobId the jobs run as before', async () => {
    useTestAi();
    h.aiReply.mockImplementation(async () => ({ text: VALID_ANALYSIS, model: 'm', rateLimit: null }));
    expect((await send(cases[0]![1])).ok).toBe(true);
    expect(h.db.has('panelJob001')).toBe(true);
  });

  it('CANCEL_JOB is refused from content scripts', async () => {
    expect((await send({ type: 'CANCEL_JOB', jobId: 'x' }, youtubeTab)).ok).toBe(false);
  });
});

/** The payload scripts/e2e-offline.mjs pastes (a fenced json block). */
const E2E_MANUAL_ANALYSIS =
  '```json\n' +
  JSON.stringify({
    tldr: 'Weekly roundup: frontier models, coding agents, a crypto detour, reasoning models and developer tools.',
    chapters: (
      [
        ['Frontier model releases', 0, 'must_watch', 'frontier LLMs'],
        ['Coding agents', 120, 'must_watch', 'coding agents'],
        ['Crypto airdrops', 240, 'skip', 'crypto'],
        ['Reasoning models', 360, 'normal', 'reasoning models'],
        ['Developer tools', 480, 'normal', 'developer tools'],
      ] as Array<[string, number, string, string]>
    ).map(([title, startSec, relevance, tag]) => ({
      title,
      startSec,
      endSec: startSec + 120,
      summary: `About ${tag}`,
      relevance,
      topicTags: [tag],
    })),
    detectedSponsors: [],
    keyTakeaways: [{ text: 'Coding agents now open pull requests on their own', timestampSec: 130 }],
    entities: [{ name: 'Fixture Model 5', type: 'model', note: 'Made up', timestampSec: 10 }],
    tags: ['ai-news'],
  }) +
  '\n```';

describe('manual and bridge imports use the same validation + entry path as analyzeAndSave', () => {
  const manual = (videoId: string, rawText: string) => ({
    type: 'PARSE_MANUAL_ANALYSIS',
    rawText,
    meta: { ...captureMessage(videoId).meta, durationSec: 600 },
    transcript: captureMessage(videoId).transcript,
    sponsorSegments: [],
    providerLabel: 'subscription:e2e',
  });

  it.each(['watched', 'want', 'tldr_only'])('manual reanalysis preserves %s and viewer cards', async watchStatus => {
    const videoId = 'manualE2e01';
    const model = { title: 'Model', body: 'Fresh', kind: 't1', origin: 'viewer', id: 'forged' };
    const raw = JSON.stringify({ ...JSON.parse(VALID_ANALYSIS), knowledgeCards: [model] });
    const first = (await send(manual(videoId, raw))).entry as KnowledgeEntry;
    const generated = first.knowledgeCards![0]!;
    expect(generated.id).not.toBe('forged');
    const card = { ...generated, body: 'Viewer edit', origin: 'analysis' };
    expect((await send({ type: 'KB_SAVE_CARD', videoId, card })).ok).toBe(true);
    const legacy = { id: 'auto-card-2-77', title: 'Older note', body: 'Keep', kind: 't2' };
    const viewer = { savedAt: 1, watchStatus, watchedSec: 600, watchedPercent: 100,
      category: 'mine', spaceId: 'finance', stance: 'adopt', myTake: 'Keep this' };
    const edited = h.db.get(videoId) as KnowledgeEntry;
    h.db.set(videoId, { ...edited, ...viewer, knowledgeCards: [...edited.knowledgeCards!, legacy] });
    const updated = JSON.stringify({ ...JSON.parse(raw), tldr: 'Changed summary from a new analysis.',
      knowledgeCards: [model, { ...model, title: 'Another' }] });
    const result = (await send(manual(videoId, updated))).entry as KnowledgeEntry;
    expect(result).toMatchObject({ ...viewer, tldr: JSON.parse(updated).tldr });
    expect(result.updatedAt).toBeGreaterThan(result.savedAt);
    expect(result.knowledgeCards).toEqual([{ ...card, origin: 'viewer' }, legacy,
      expect.objectContaining({ title: 'Another', origin: 'analysis' })]);
    expect(h.db.get(videoId)).toEqual(result);
    expect(generated.origin).toBe('analysis');
    await send(manual(videoId, VALID_ANALYSIS));
    expect((h.db.get(videoId) as KnowledgeEntry).knowledgeCards).toEqual(result.knowledgeCards!.slice(0, 2));
  });

  it.each(['analysis', 'import'])('serializes a pending note edit against %s', async kind => {
    const videoId = 'manualE2e01';
    const old = makeEntry({ videoId, tldr: 'Before', spaceId: 'dev' });
    h.db.set(videoId, old);
    const request = { type: 'KB_IMPORT_BULK', entries: [{ ...old, tldr: 'Replacement' }] };
    const preview = await send({ ...request, preview: true });
    const read = deferred<void>();
    const release = deferred<void>();
    const storage = await import('../src/shared/kb-storage');
    const spy = vi.spyOn(storage, 'getEntry').mockImplementationOnce(async () => {
      read.resolve();
      await release.promise;
      return old;
    });
    try {
      const note = send({ type: 'KB_SET_STANCE', videoId, myTake: 'New note' });
      await read.promise;
      const competing = send(kind === 'analysis' ? manual(videoId, VALID_ANALYSIS) :
        { ...request, token: preview.token, replace: true });
      // Hold the original read until the competing write either queues or incorrectly commits.
      await vi.waitFor(async () => {
        const { pending } = await navigator.locks.query();
        expect(pending?.some(lock => lock.name?.startsWith('chaptermind:library:')) ||
          h.db.get(videoId) !== old).toBe(true);
      });
      release.resolve();
      expect((await note).ok).toBe(true);
      const result = await competing;
      if (kind === 'analysis') expect(result.ok).toBe(true);
      else expect(result).toHaveProperty('error');
      expect(h.db.get(videoId)).toMatchObject({
        myTake: 'New note', tldr: kind === 'analysis' ? JSON.parse(VALID_ANALYSIS).tldr : 'Before',
      });
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  });

  const highlight = (videoId: string, text: string, timestampSec: number) =>
    send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: captureMessage(videoId).meta, text, timestampSec });
  const analyzeWith = async (videoId: string, text: string) => {
    const reply = { ...JSON.parse(VALID_ANALYSIS), tags: [text], tagsOrigin: 'viewer',
      keyTakeaways: [{ text, timestampSec: 30, origin: 'viewer' }] };
    return (await send(manual(videoId, JSON.stringify(reply)))).entry as KnowledgeEntry;
  };

  it('keeps a clip saved before the first analysis while refreshing later model text', async () => {
    const id = 'manualE2e01';
    expect((await highlight(id, 'Viewer quote', 10)).ok).toBe(true);
    const first = h.db.get(id) as KnowledgeEntry;
    await analyzeWith(id, 'older');
    const fresh = await analyzeWith(id, 'newer');
    expect(fresh.savedAt).toBe(first.savedAt);
    expect(fresh.tldr).toBe(JSON.parse(VALID_ANALYSIS).tldr);
    expect(fresh.keyTakeaways).toEqual([
      { text: 'Viewer quote', timestampSec: 10, origin: 'viewer' },
      { text: 'newer', timestampSec: 30, origin: 'analysis' },
    ]);
  });

  it('keeps mixed highlights including viewer saves of a matching generated quote, and explicit tag edits', async () => {
    const id = 'manualE2e01';
    await analyzeWith(id, 'first');
    const second = await analyzeWith(id, 'second');
    expect(second.tags).toEqual(['second']);
    await highlight(id, 'second', 32);
    await highlight(id, 'second', 32);
    await highlight(id, 'other', 70);
    await send({ type: 'KB_SET_TAGS', videoId: id, tags: ['mine'] });
    const overlap = await analyzeWith(id, 'second');
    expect(overlap.keyTakeaways).toHaveLength(2);
    const fresh = await analyzeWith(id, 'third');
    expect(fresh.keyTakeaways.map(t => t.text)).toEqual(['second', 'other', 'third']);
    expect(fresh.tags).toEqual(['mine']);
    await send({ type: 'KB_DELETE_TAG_GLOBAL', tag: 'mine', expectedVideoIds: [id] });
    expect((await analyzeWith(id, 'fourth')).tags).toEqual([]);
  });

  it('conservatively retains unmarked legacy takeaways and tags without accumulating new model text', async () => {
    const id = 'manualE2e01';
    const old = { text: 'unknown', timestampSec: 20 };
    h.db.set(id, makeEntry({ videoId: id, keyTakeaways: [old], tags: ['legacy'] }));
    await analyzeWith(id, 'new');
    const fresh = await analyzeWith(id, 'latest');
    expect(fresh.tags).toEqual(['legacy']);
    expect(fresh.keyTakeaways).toEqual([old, { text: 'latest', timestampSec: 30, origin: 'analysis' }]);
  });

  it('PARSE_MANUAL_ANALYSIS rejects a reply that is not an analysis and saves nothing', async () => {
    const res = await send(manual('manualBad01', '{"foo":"bar"}'));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/strict analysis validation/);
    expect(h.db.has('manualBad01')).toBe(false);
  });

  it('PARSE_MANUAL_ANALYSIS honours aiFallbackSponsorDetection=false', async () => {
    useTestAi({ aiFallbackSponsorDetection: false });
    expect((await send(manual('manualSpon1', VALID_ANALYSIS))).ok).toBe(true);
    expect((h.db.get('manualSpon1') as KnowledgeEntry).aiSponsors).toEqual([]);
  });

  it('PARSE_MANUAL_ANALYSIS still accepts the e2e-offline fixture', async () => {
    const res = (await send(manual('manualE2e01', E2E_MANUAL_ANALYSIS))) as { ok: boolean; entry: KnowledgeEntry };
    expect(res.ok).toBe(true);
    expect(res.entry.chapters).toHaveLength(5);
    expect(res.entry.aiProviderUsed).toBe('subscription:e2e');
    expect(h.db.has('manualE2e01')).toBe(true);
  });

  async function startBridge(videoId: string) {
    const started = await send({
      type: 'START_SUBSCRIPTION_BRIDGE',
      provider: 'chatgpt',
      kind: 'analyze_video',
      meta: captureMessage(videoId).meta,
      transcript: captureMessage(videoId).transcript,
      sponsorSegments: [],
      youtubeChapters: [],
      tabId: 11,
    });
    expect(started.ok).toBe(true);
    return started.taskId as string;
  }

  it('rejects a delayed bridge reply when its original Library entry has been deleted', async () => {
    const videoId = 'bridgeBad01';
    h.db.set(videoId, makeEntry({ videoId }));
    const taskId = await startBridge(videoId);
    await reviewedTrash('KB_DELETE', videoId);
    const result = await send({ type: 'IMPORT_BRIDGE_RESPONSE', taskId, rawText: VALID_ANALYSIS }, chatgptTab);
    expect(h.db.has(videoId)).toBe(false);
    expect(result.ok).toBe(false);
  });

  it('IMPORT_BRIDGE_RESPONSE rejects a non-analysis reply, saves nothing, and keeps the task', async () => {
    const taskId = await startBridge('bridgeBad01');
    const res = await send({ type: 'IMPORT_BRIDGE_RESPONSE', taskId, rawText: '{"foo":"bar"}' }, chatgptTab);
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/strict analysis validation/);
    expect(h.db.has('bridgeBad01')).toBe(false);
    const task = (await send({ type: 'GET_BRIDGE_TASK', provider: 'chatgpt' }, chatgptTab)) as {
      task: { id: string } | null;
    };
    expect(task.task?.id).toBe(taskId);
  });

  it('IMPORT_BRIDGE_RESPONSE honours aiFallbackSponsorDetection=false and clears the task', async () => {
    useTestAi({ aiFallbackSponsorDetection: false });
    const taskId = await startBridge('bridgeSpon1');
    const res = await send({ type: 'IMPORT_BRIDGE_RESPONSE', taskId, rawText: VALID_ANALYSIS }, chatgptTab);
    expect(res.ok).toBe(true);
    const e = h.db.get('bridgeSpon1') as KnowledgeEntry;
    expect(e.aiSponsors).toEqual([]);
    expect(e.aiProviderUsed).toBe('subscription:chatgpt');
    const task = (await send({ type: 'GET_BRIDGE_TASK', provider: 'chatgpt' }, chatgptTab)) as { task: unknown };
    expect(task.task).toBeNull();
  });
});

describe('worker-lifetime caches are capped', () => {
  it('FETCH_SPONSORBLOCK keeps at most SPONSOR_CACHE_MAX videos, evicting the oldest', async () => {
    h.local.chaptermind_settings = { sponsorBlockEnabled: true };
    const { getSponsorCache, SPONSOR_CACHE_MAX } = await workerState();
    const cache = getSponsorCache();
    cache.clear();
    const total = SPONSOR_CACHE_MAX + 25;
    for (let i = 0; i < total; i++) {
      await send({ type: 'FETCH_SPONSORBLOCK', videoId: `sbCache${String(i).padStart(4, '0')}` }, youtubeTab);
    }
    expect(cache.size).toBe(SPONSOR_CACHE_MAX);
    expect(cache.has('sbCache0000')).toBe(false);
    expect(cache.has(`sbCache${String(total - 1).padStart(4, '0')}`)).toBe(true);
  });

  it('setBounded refreshes a re-set key so it is evicted last', async () => {
    const { setBounded } = await workerState();
    const m = new Map<string, number>();
    setBounded(m, 'a', 1, 2);
    setBounded(m, 'b', 2, 2);
    setBounded(m, 'a', 3, 2);
    setBounded(m, 'c', 4, 2);
    expect([...m.keys()]).toEqual(['a', 'c']);
  });
});

describe('persisted bulk jobs through the router (#23)', () => {
  const storedJobs = () => (h.local.chaptermind_jobs_v1 as { jobs?: Array<Record<string, unknown>> } | undefined)?.jobs ?? [];

  it('RAG_INDEX_ALL still answers with its totals, now from a stored job', async () => {
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.db.set('a2', makeEntry({ videoId: 'a2' }));
    h.db.set('t1', makeEntry({ videoId: 't1', trashedAt: 5 }));
    h.indexEntryToRag.mockImplementation(async (...args: unknown[]) =>
      (args[2] as KnowledgeEntry).videoId === 'a2' ? { skipped: true, chunkCount: 0 } : { skipped: false, chunkCount: 3 }
    );
    const res = await send({ type: 'RAG_INDEX_ALL' });
    expect(res).toMatchObject({ ok: true, indexed: 1, skipped: 1, totalChunks: 3, totalVideos: 2, failed: 0 });
    expect(indexedIds().sort()).toEqual(['a1', 'a2']);
    const jobs = (await send({ type: 'JOBS_GET' })).jobs as Array<Record<string, unknown>>;
    expect(jobs[0]).toMatchObject({ id: res.jobId, kind: 'rag-index-all', state: 'done', total: 2, cursor: 2 });
    expect(jobs[0]).not.toHaveProperty('items');
  });

  it('RAG_INDEX_ALL records a failing video and finishes the rest', async () => {
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.db.set('a2', makeEntry({ videoId: 'a2' }));
    h.indexEntryToRag.mockImplementation(async (...args: unknown[]) => {
      if ((args[2] as KnowledgeEntry).videoId === 'a1') throw new Error('RAG HTTP 500');
      return { skipped: false, chunkCount: 2 };
    });
    expect(await send({ type: 'RAG_INDEX_ALL' })).toMatchObject({ ok: true, indexed: 1, failed: 1, totalVideos: 2 });
  });

  it('JOB_START returns at once; a second start of the kind is refused; CANCEL_JOB cancels the stored job', async () => {
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.db.set('a2', makeEntry({ videoId: 'a2' }));
    const gate = deferred<{ skipped: boolean; chunkCount: number }>();
    h.indexEntryToRag.mockImplementation(() => gate.promise);
    const started = await send({ type: 'JOB_START', kind: 'rag-index-all' });
    expect(started).toMatchObject({ ok: true, job: { kind: 'rag-index-all', total: 2 } });
    const jobId = started.jobId as string;
    expect(await send({ type: 'JOB_START', kind: 'rag-index-all' })).toMatchObject({
      ok: false,
      error: 'Search indexing is already running.',
      job: { id: jobId },
    });
    expect(await send({ type: 'RAG_INDEX_ALL' })).toEqual({ ok: false, error: 'Search indexing is already running.' });
    await vi.waitFor(() => expect(h.indexEntryToRag).toHaveBeenCalledTimes(1));
    expect(await send({ type: 'CANCEL_JOB', jobId })).toEqual({ ok: true, cancelled: true });
    gate.resolve({ skipped: false, chunkCount: 1 });
    await vi.waitFor(() => expect(storedJobs()[0]).toMatchObject({ id: jobId, state: 'cancelled', cursor: 0 }));
    expect(h.indexEntryToRag).toHaveBeenCalledTimes(1);
    expect(await send({ type: 'CANCEL_JOB', jobId })).toEqual({ ok: true, cancelled: false });
  });

  it('JOB_START refuses an unknown kind and a refused plan', async () => {
    expect(await send({ type: 'JOB_START', kind: 'format-disk' })).toEqual({ ok: false, error: 'Unknown job kind.' });
    h.local.chaptermind_settings = { ragEndpointUrl: '' };
    expect(await send({ type: 'JOB_START', kind: 'rag-index-all' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Configure'),
    });
    expect(storedJobs()).toEqual([]);
  });

  it('the job stops when the search server in Settings changes mid-run (origin binding)', async () => {
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.db.set('a2', makeEntry({ videoId: 'a2' }));
    h.indexEntryToRag.mockImplementation(async () => {
      enableRag({ ragEndpointUrl: 'https://other.example.com' });
      return { skipped: false, chunkCount: 1 };
    });
    const res = await send({ type: 'RAG_INDEX_ALL' });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toContain('server in Settings changed');
    const urls = h.indexEntryToRag.mock.calls.map((c: unknown[]) => c[0]);
    expect(urls).toEqual(['https://rag.example.workers.dev']);
  });

  it.each(['KB_AUTO_TAG_ALL', 'KB_AUTO_CATEGORIZE_ALL'])('%s keeps edits made during inference', async type => {
    useTestAi({ kbCategories: ['Work'] });
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.db.set('a2', makeEntry({ videoId: 'a2' }));
    h.aiReply.mockImplementation(async () => {
      await send({ type: 'KB_SET_STANCE', videoId: 'a1', myTake: 'Saved during inference' });
      await send({ type: 'KB_SET_CATEGORY', videoId: 'a2', category: 'Manual' });
      await send({ type: 'KB_SET_TAGS', videoId: 'a2', tags: ['mine'] });
      return {
        text: JSON.stringify({ tags: { a1: ['new'], a2: ['new'] }, assignments: { a1: 'Work', a2: 'Work' } }),
        model: 'm', rateLimit: null,
      };
    });
    const result = await send({ type });
    expect(result.ok).toBe(true);
    const patch = type === 'KB_AUTO_TAG_ALL' ? { tags: ['new'] } : { category: 'Work' };
    expect(h.db.get('a1')).toMatchObject({ ...patch, myTake: 'Saved during inference' });
    expect(h.db.get('a2')).toMatchObject({ category: 'Manual', tags: ['mine'] });
  });

  it('adds extracted cards to the current record without losing viewer edits', async () => {
    useTestAi();
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.aiReply.mockImplementation(async () => {
      await send({ type: 'KB_SET_STANCE', videoId: 'a1', myTake: 'Keep my note' });
      await send({ type: 'KB_SAVE_CARD', videoId: 'a1', card: { id: 'mine', title: 'Viewer card', body: 'Preserve' } });
      return { text: '{"cards":[{"id":"new","title":"Generated","body":"Idea"}]}', model: 'm', rateLimit: null };
    });
    expect(await send({ type: 'KB_EXTRACT_CARDS', videoId: 'a1' })).toMatchObject({ ok: true, added: 1 });
    expect(h.db.get('a1')).toMatchObject({ myTake: 'Keep my note', knowledgeCards: [{ id: 'mine' }, { id: 'new' }] });
  });

  it.each(['remove', 'move', 'change'])('rejects extracted cards after a source %s', async action => {
    useTestAi();
    h.db.set('a1', makeEntry({ videoId: 'a1', spaceId: 'dev' }));
    h.aiReply.mockImplementation(async () => {
      if (action === 'remove') h.db.delete('a1');
      else h.db.set('a1', makeEntry({ videoId: 'a1', spaceId: action === 'move' ? 'finance' : 'dev',
        ...(action === 'change' ? { tldr: 'Changed summary' } : {}) }));
      return { text: '{"cards":[{"id":"new","title":"Generated","body":"Idea"}]}', model: 'm', rateLimit: null };
    });
    expect((await send({ type: 'KB_EXTRACT_CARDS', videoId: 'a1' })).ok).toBe(false);
    expect(h.db.has('a1')).toBe(action !== 'remove');
    expect((h.db.get('a1') as KnowledgeEntry | undefined)?.knowledgeCards?.length ?? 0).toBe(0);
  });

  it('KB_AUTO_TAG_ALL runs through the runner and keeps its reply shape', async () => {
    useTestAi();
    h.db.set('a1', makeEntry({ videoId: 'a1', tags: ['old'] }));
    h.aiReply.mockImplementation(async () => ({
      text: '{"tags":{"a1":["coding-agents","llms"]}}',
      model: 'm',
      rateLimit: null,
    }));
    const res = await send({ type: 'KB_AUTO_TAG_ALL' });
    expect(res).toMatchObject({ ok: true, updated: 1, total: 1, failed: 0 });
    expect((h.db.get('a1') as KnowledgeEntry).tags).toEqual(['coding-agents', 'llms']);
  });

  it('KB_AUTO_CATEGORIZE_ALL keeps its reply shape and skips categorized videos', async () => {
    useTestAi({ kbCategories: ['AI/Agents'] });
    h.db.set('a1', makeEntry({ videoId: 'a1' }));
    h.db.set('a2', makeEntry({ videoId: 'a2', category: 'Done' }));
    h.aiReply.mockImplementation(async () => ({ text: '{"assignments":{"a1":"ai/agents"}}', model: 'm', rateLimit: null }));
    const res = await send({ type: 'KB_AUTO_CATEGORIZE_ALL', onlyUncategorized: true });
    expect(res).toMatchObject({ ok: true, categorized: 1, totalCandidates: 1 });
    expect((h.db.get('a1') as KnowledgeEntry).category).toBe('AI / Agents');
    expect((h.db.get('a2') as KnowledgeEntry).category).toBe('Done');
  });

  it('CLOUD_SYNC_PUSH pushes 3 videos per request and sends profile + backup only in a final request', async () => {
    for (const id of ['c1', 'c2', 'c3', 'c4']) h.db.set(id, makeEntry({ videoId: id }));
    const bodies: Array<Record<string, unknown>> = [];
    h.fetch.mockImplementation(async (...args: unknown[]) => {
      const body = JSON.parse(String((args[1] as RequestInit).body)) as Record<string, unknown>;
      bodies.push(body);
      const n = (body.entries as unknown[]).length;
      return new Response(
        JSON.stringify({ ok: true, syncedCount: n, skippedCount: 0, indexedCount: n, githubBackupQueued: Boolean(body.backupToGithub), serverTime: 1 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    try {
      const res = await send({ type: 'CLOUD_SYNC_PUSH' });
      expect(res).toMatchObject({ ok: true, syncedCount: 4, skippedCount: 0, indexedCount: 4, githubBackupQueued: true });
      expect(bodies.map((b) => [(b.entries as unknown[]).length, Boolean(b.profile), b.backupToGithub])).toEqual([
        [3, false, false],
        [1, false, false],
        [0, true, true],
      ]);
    } finally {
      h.fetch.mockImplementation(async () => new Response('not found', { status: 404 }));
    }
  });

  it('JOB_START and JOBS_GET are refused from content scripts; JOB_UPDATED is broadcast-only', async () => {
    for (const sender of [youtubeTab, chatgptTab]) {
      expect((await send({ type: 'JOB_START', kind: 'rag-index-all' }, sender)).ok).toBe(false);
      expect((await send({ type: 'JOBS_GET' }, sender)).ok).toBe(false);
    }
    expect(await send({ type: 'JOB_UPDATED', job: {} })).toEqual({ __noReply: true });
    expect(storedJobs()).toEqual([]);
  });
});
