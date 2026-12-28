/**
 * Drives the real service-worker router (src/background/index.ts) with a mocked chrome.* and an
 * in-memory Library, to check that every Library write keeps the RAG index in step (R-1, R-7, G-13)
 * and that the per-origin sender policy is enforced (S-9, S-10).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type KnowledgeEntry } from '../src/shared/types';
import { analysisState, hasLibraryReview, scanForPlayback } from '../src/shared/deep-scan';
import { localTopics, pinsVersion, removalKey, topicsVersion, type PinIntent } from '../src/shared/account-watch';
import { PROTECTED_SPANS_STORAGE_KEY } from '../src/shared/protected-spans';
import { bindLibrarySession, syncStateKey, syncOwnerKey, type LibraryState } from '../src/shared/account-trash';

const RUNTIME_ID = 'cmtestextensionid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const h = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  beforeWrite: vi.fn(),
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  indexEntryToRag: vi.fn(async (..._args: unknown[]) => ({ skipped: false, chunkCount: 2 })),
  deleteVideoFromRag: vi.fn(async (..._args: unknown[]) => {}),
  aiReply: vi.fn(async (..._args: unknown[]) => ({ text: '{}', model: 'test-model', rateLimit: null })),
  tabsCreate: vi.fn(async (..._args: unknown[]) => ({ id: 77, windowId: 1 })),
  tabsUpdate: vi.fn(async (..._args: unknown[]) => ({})),
  tabMessage: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  webAccess: false,
  register: vi.fn(async (..._args: unknown[]) => {}),
  unregister: vi.fn(async (..._args: unknown[]) => {}),
  inject: vi.fn(async (..._args: unknown[]) => []),
  query: vi.fn(async (..._args: unknown[]) => [] as chrome.tabs.Tab[]),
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
    putEntry: async (e: KnowledgeEntry, original?: KnowledgeEntry | null) => {
      h.beforeWrite(e.videoId, original);
      if (original !== undefined && JSON.stringify(original ?? undefined) !== JSON.stringify(h.db.get(e.videoId)))
        throw new Error('conflict');
      h.db.set(e.videoId, structuredClone(e));
    },
    deleteEntry: async (id: string, original?: KnowledgeEntry) => {
      h.beforeWrite(id, original);
      if (original && JSON.stringify(original) !== JSON.stringify(h.db.get(id))) throw new Error('conflict');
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
    permissions: {
      contains: async (access: chrome.permissions.Permissions) =>
        !access.permissions?.includes('scripting') || h.webAccess,
      remove: async () => { h.webAccess = false; return true; },
    },
    scripting: {
      getRegisteredContentScripts: async () => [],
      registerContentScripts: h.register,
      unregisterContentScripts: h.unregister,
      executeScript: h.inject,
    },
    tabs: {
      query: h.query,
      get: async () => ({ status: 'complete' }),
      sendMessage: h.tabMessage,
      create: (...args: unknown[]) => h.tabsCreate(...args),
      update: h.tabsUpdate,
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
  tab: { id: 77, windowId: 1 },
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

async function optIntoWebTabs() {
  h.webAccess = true;
  expect(await send({ type: 'SET_WEB_TABS_ENABLED', enabled: true })).toMatchObject({ settings: { webTabsEnabled: true } });
}

beforeEach(() => {
  h.db.clear();
  h.beforeWrite.mockReset();
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.indexEntryToRag.mockReset();
  h.indexEntryToRag.mockImplementation(async () => ({ skipped: false, chunkCount: 2 }));
  h.deleteVideoFromRag.mockReset();
  h.deleteVideoFromRag.mockImplementation(async () => {});
  h.aiReply.mockReset();
  h.aiReply.mockImplementation(async () => ({ text: '{}', model: 'test-model', rateLimit: null }));
  h.tabsCreate.mockClear();
  h.webAccess = false;
  for (const fn of [h.tabsUpdate, h.tabMessage, h.register, h.unregister, h.inject, h.query]) fn.mockClear();
  enableRag();
});

describe('account topics and pinned sections', () => {
  const owner = 'owner';
  const videoId = 'aaaaaaaaaaa';
  const span = { id: 'one', title: 'Topic', startSec: 1.125, endSec: 32 };
  const key = 'chaptermind.account.v1:local';
  const stateKey = syncStateKey(owner);
  const settings = { ...localTopics(DEFAULT_SETTINGS), topicsCare: ['NLP'] };
  const topicOp = async () => ({ type: 'SETTINGS_APPLY_TOPICS', owner, previous: await topicsVersion(DEFAULT_SETTINGS), topics: settings });
  const pinOp = async () => ({ type: 'PROTECTED_SPANS_REPLACE', owner, previous: await pinsVersion([]), videoId, spans: [span] });

  beforeEach(async () => {
    h.local[syncOwnerKey] = owner;
    h.session[key] = 'session-A';
    h.local[stateKey] = { enabled: true, watch: { pins: { [videoId]: { revision: 3, hash: await pinsVersion([span]) } } } };
    await bindLibrarySession(owner, Date.now() + 60000, key, 'session-A');
  });

  it('only accepts downloads from an extension page with the current account and active grant', async () => {
    const ops = [await topicOp(), await pinOp()];
    for (const op of ops) {
      for (const sender of [youtubeTab, chatgptTab]) expect((await send(op, sender)).error).toBeTruthy();
      expect((await send({ ...op, owner: 'other' })).error).toBeTruthy();
    }
    h.session[key] = 'other';
    for (const op of ops) expect((await send(op)).error).toBeTruthy();
    expect(h.local[PROTECTED_SPANS_STORAGE_KEY]).toBeUndefined();
  });

  it('orders a late download behind a pin click or settings edit without reverting either', async () => {
    const pin = await pinOp();
    const local = { ...span, title: 'Edited locally' };
    const [set, replacing] = await Promise.all([
      send({ type: 'PROTECTED_SPAN_SET', videoId, protected: true, span: local }, youtubeTab),
      send(pin),
    ]);
    expect(set.spans).toEqual([local]);
    expect(replacing.error).toBeTruthy();
    expect((await send({ type: 'PROTECTED_SPANS_GET', videoId })).spans).toEqual([local]);
    const changes = await topicOp();
    await send({ type: 'SETTINGS_SAVE', settings: { topicsCare: ['Handwritten'] } });
    expect((await send(changes)).error).toBeTruthy();
    expect(h.local.chaptermind_settings).toMatchObject({ topicsCare: ['Handwritten'] });
  });

  it('preserves local controls and marks only a deliberate unpin of the final range', async () => {
    h.local.chaptermind_settings = { autoSkipIgnoredChapters: false, targetWpm: 120 };
    const topics = await topicOp();
    expect(await send({ ...topics, topics: { ...settings, autoSkipIgnoredChapters: true, targetWpm: 220 } }))
      .toEqual({ topics: settings });
    expect(h.local.chaptermind_settings).toMatchObject({ ...settings, autoSkipIgnoredChapters: false, targetWpm: 120 });
    expect((await send(await pinOp())).spans).toEqual([span]);
    expect(h.local[removalKey]).toEqual({});
    await send({ type: 'PROTECTED_SPAN_SET', videoId, span, protected: false });
    expect((h.local[removalKey] as Record<string, PinIntent>)[videoId]?.revision).toBe(3);
    await send({ type: 'PROTECTED_SPAN_SET', videoId, span, protected: true });
    expect(h.local[removalKey]).toEqual({});
    await send({ ...await pinOp(), previous: await pinsVersion([span]), spans: [] });
    expect(h.local[removalKey]).toEqual({});
  });

  it('leaves 200 other videos untouched on a download at capacity', async () => {
    const full = Object.fromEntries(Array.from({ length: 200 }, (_, i) =>
      [String(i).padStart(11, '0'), { updatedAt: i, spans: [span] }]));
    h.local[PROTECTED_SPANS_STORAGE_KEY] = full;
    expect((await send(await pinOp())).error).toBeTruthy();
    expect(h.local[PROTECTED_SPANS_STORAGE_KEY]).toEqual(full);
  });
});

describe('explicit browser Trash with account sync', () => {
  const videoId = 'aaaaaaaaaaa';
  const owner = 'owner';
  const key = 'chaptermind.account.v1:local';
  const stateKey = syncStateKey(owner);
  const stamp = () => (h.local[stateKey] as LibraryState).items[videoId]!;
  async function connect() {
    vi.stubGlobal('navigator', { locks: { request: async (_name: string, fn: () => Promise<void>) => fn() } });
    h.local.chaptermind_settings = { ragEnabled: false };
    h.local[syncOwnerKey] = owner;
    h.local[stateKey] = { enabled: true, items: { [videoId]: { revision: 3, hash: 'previous' } } };
    h.db.set(videoId, makeEntry({ videoId }));
    h.session[key] = 'session-one';
    await bindLibrarySession(owner, Date.now() + 60000, key, 'session-one');
  }

  for (const type of ['KB_DELETE', 'KB_EMPTY_TRASH']) {
    it('persists original revision across immediate ' + type + ' without retaining the video', async () => {
      await connect();
      const result = await send({ type: 'KB_TRASH', videoId });
      expect(result.ok).toBe(true);
      const at = (result.entry as KnowledgeEntry).trashedAt;
      expect((await send({ type, videoId })).ok).toBe(true);
      expect(h.db.has(videoId)).toBe(false);
      expect(stamp().trash).toEqual({ revision: 3, at });
      expect(JSON.stringify(h.local[stateKey])).not.toContain('Sample Video');
    });
  }

  it('cancels a pending intent on restore and refuses to purge a restored entry', async () => {
    await connect();
    await send({ type: 'KB_TRASH', videoId });
    expect(stamp().trash).toBeDefined();
    await send({ type: 'KB_RESTORE', videoId });
    expect(stamp().trash).toBeUndefined();
    expect((await send({ type: 'KB_DELETE', videoId })).ok).toBe(false);
    expect(h.db.has(videoId)).toBe(true);
  });

  it('does not attribute a guest, paused or different session’s action to the previous owner', async () => {
    for (const mode of ['signed-out', 'switched', 'paused', 'other-owner', 'expired']) {
      await connect();
      if (mode === 'signed-out') delete h.session[key];
      if (mode === 'switched') h.session[key] = 'another-session';
      if (mode === 'paused') (h.local[stateKey] as { enabled: boolean }).enabled = false;
      if (mode === 'other-owner') h.local[syncOwnerKey] = 'another-owner';
      if (mode === 'expired') await bindLibrarySession(owner, Date.now() - 10, key, 'session-one');
      expect((await send({ type: 'KB_TRASH', videoId })).ok).toBe(true);
      expect(stamp().trash).toBeUndefined();
    }
  });

  it('rolls back the pending intent when another writer changed the local copy first', async () => {
    await connect();
    h.beforeWrite.mockImplementationOnce(() => h.db.set(videoId, makeEntry({ videoId, myTake: 'New comment' })));
    expect((await send({ type: 'KB_TRASH', videoId })).ok).toBe(false);
    expect(stamp().trash).toBeUndefined();
    expect((h.db.get(videoId) as KnowledgeEntry).myTake).toBe('New comment');
  });

  it('does not delete a concurrent restoration when emptying Trash', async () => {
    await connect();
    await send({ type: 'KB_TRASH', videoId });
    h.beforeWrite.mockImplementationOnce(() => h.db.set(videoId, makeEntry({ videoId })));
    expect((await send({ type: 'KB_EMPTY_TRASH' })).ok).toBe(false);
    expect(h.db.has(videoId)).toBe(true);
  });
});

describe('Library edits racing account sync', () => {
  const manual = { id: 'one', title: 'Saved card', body: 'Keep', kind: 't1' } as const;
  const reply = { model: 'm', rateLimit: null, text: JSON.stringify({ cards: [
    { ...manual, id: 'new', title: 'New idea' },
    { ...manual, title: 'Same id' },
    { ...manual, id: 'duplicate', title: 'saved CARD' },
  ] }) };
  const extract = () => send({ type: 'KB_EXTRACT_CARDS', videoId: 'v1' });

  beforeEach(() => {
    useTestAi({ ragEnabled: false, autoTrackWatchProgress: true });
    h.db.set('v1', makeEntry({ knowledgeCards: [manual] }));
  });

  it('merges extracted cards into the latest phone edits and deduplicates concurrent manual cards', async () => {
    const phone = {
      myTake: 'Phone note', watchedSec: 90, watchedPercent: 30, tags: ['phone'],
      keyTakeaways: [{ source: 'bookmark' as const, text: 'Watch', timestampSec: 42 }],
      phoneAnalysis: { language: 'ro', summary: 'Phone', chapters: [], lines: [] },
    };
    h.db.set('v1', makeEntry());
    h.aiReply.mockImplementationOnce(async () => {
      h.db.set('v1', makeEntry({ ...phone, knowledgeCards: [manual] }));
      return reply;
    });
    expect(await extract()).toMatchObject({ ok: true, added: 1 });
    expect(h.db.get('v1')).toMatchObject({
      ...phone, knowledgeCards: [manual, { id: 'new', title: 'New idea' }],
    });
  });

  it.each(['removed', 'trashed', 'moved'])('never writes cards to a video %s during inference', async mode => {
    h.aiReply.mockImplementationOnce(async () => {
      if (mode === 'removed') h.db.delete('v1');
      else h.db.set('v1', makeEntry(mode === 'trashed' ? { trashedAt: 123 } : { spaceId: 'other' }));
      return reply;
    });
    expect((await extract()).ok).toBe(false);
    expect(h.beforeWrite).not.toHaveBeenCalled();
  });

  it('avoids a provider request for an already trashed video', async () => {
    h.db.set('v1', makeEntry({ trashedAt: 123 }));
    expect((await extract()).ok).toBe(false);
    expect(h.aiReply).not.toHaveBeenCalled();
  });

  it('round-trips an existing multiword tag and rejects a stale second edit from the old card', async () => {
    const tags = ['first label', 'Chapter Two', 'large language models', 'învățare'];
    h.db.set('v1', makeEntry({ tags }));
    const command = { type: 'KB_SET_TAGS', videoId: 'v1', previousTags: tags };
    expect((await send({ ...command, tags: [...tags, 'New tag'] })).ok).toBe(true);
    expect(h.db.get('v1')).toMatchObject({ tags: [...tags, 'new-tag'] });
    expect(await send({ ...command, tags: tags.slice(1) })).toMatchObject({ ok: false, error: 'conflict' });
    expect(h.db.get('v1')).toMatchObject({ tags: [...tags, 'new-tag'] });
  });

  it('prevents a full tag list from silently dropping a saved label', async () => {
    const tags = Array.from({ length: 20 }, (_, i) => 'tag ' + i);
    const previous = makeEntry({ tags });
    h.db.set('v1', previous);
    expect((await send({ type: 'KB_SET_TAGS', videoId: 'v1', tags: ['additional', ...tags] })).ok).toBe(false);
    expect(h.db.get('v1')).toEqual(previous);
  });

  it('clears only the saved scan after multiple per-range edits, restoring the original analysis', async () => {
    const original = { uuid: 'analysis', source: 'ai', category: 'intro', actionType: 'skip', startTime: 1, endTime: 8 } as const;
    const suggestion = { ...original, uuid: 'ai-deep-1-30', startTime: 30, endTime: 50 };
    h.db.set('v1', makeEntry({ aiSponsors: [original], myTake: 'My note' }));
    for (const disabled of [false, true]) {
      const result = await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [{ ...suggestion, disabled }] });
      expect(result.ok).toBe(true);
    }
    expect(h.db.get('v1')).toMatchObject({ aiSponsors: [{ ...suggestion, disabled: true }] });
    expect(await send({ type: 'DEEP_SCAN_CLEAR', videoId: 'v1' })).toEqual({ ok: true, segments: [original] });
    expect(h.db.get('v1')).toMatchObject({ aiSponsors: [original], myTake: 'My note' });
    expect((await send({ type: 'DEEP_SCAN_GET', videoId: 'v1' })).saved).toBe(false);
  });

  it('preserves a newer analysis from another device on Clear', async () => {
    const suggestion = { uuid: 'deep', source: 'ai', category: 'intro', actionType: 'skip', startTime: 1, endTime: 8 } as const;
    h.db.set('v1', makeEntry({ aiSponsors: [] }));
    await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [suggestion] });
    const newer = makeEntry({ aiSponsors: [{ ...suggestion, uuid: 'newer' }], myTake: 'From phone' });
    h.db.set('v1', newer);
    expect(await send({ type: 'DEEP_SCAN_GET', videoId: 'v1' })).toMatchObject({ saved: true, mirrored: true, segments: [suggestion] });
    expect(await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', expected: [suggestion],
      segments: [{ ...suggestion, disabled: true }] })).toMatchObject({ ok: false });
    expect((await send({ type: 'DEEP_SCAN_CLEAR', videoId: 'v1' })).segments).toEqual(newer.aiSponsors);
    expect(h.db.get('v1')).toEqual(newer);
  });

  it('prefers a Library review over a local-only scan, even if they happen to match', () => {
    const example = { source: 'ai', category: 'filler', actionType: 'skip', startTime: 32, endTime: 53, uuid: 'local' } as const;
    const phone = { ...example, uuid: 'ai-deep-0-32', disabled: true };
    const entry = makeEntry({ aiSponsors: [phone] });
    for (const segments of [[example], [phone]]) {
      expect(scanForPlayback({ saved: true, segments, mirrored: false }, entry)).toBeUndefined();
    }
    expect(scanForPlayback({ saved: true, segments: [example] }, { aiSponsors: [] })).toEqual([example]);
    const state = { aiSponsors: [phone], deepScanSaved: true };
    expect(analysisState(state, entry).deepScanSaved).toBe(true);
    expect(analysisState(state, makeEntry({ aiSponsors: [] })).deepScanSaved).toBe(false);
    expect(hasLibraryReview({ ...state, kbEntry: entry })).toBe(true);
    const preview = { ...entry, ephemeral: true };
    expect(hasLibraryReview({ ...state, kbEntry: preview })).toBe(false);
    expect(analysisState(state, preview).deepScanSaved).toBe(false);
    expect(analysisState(state, { ...entry, trashedAt: 123 }).aiSponsors).toEqual([]);
    const draft = { id: 'existing', segments: [example] };
    const updating = analysisState({ aiSponsors: [], deepScanDraft: draft }, entry);
    expect(updating.deepScanDraft?.segments[0]?.disabled).toBe(true);
    expect(analysisState({ ...state, deepScanDraft: draft }, entry).deepScanDraft).toEqual(draft);
  });

  it('rejects a stale local-only edit and restores the phone review after a fresh browser edit', async () => {
    const browser = { uuid: 'ai-deep-1-30', source: 'ai', category: 'filler', actionType: 'skip', startTime: 30, endTime: 50 } as const;
    h.db.delete('v1');
    expect(await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [browser], expected: [] })).toMatchObject({ ok: true });
    const phone = { ...browser, disabled: true };
    h.db.set('v1', makeEntry({ aiSponsors: [phone], myTake: 'Latest note' }));
    const save = { type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [browser] };
    expect(await send({ ...save, expected: [browser] })).toMatchObject({ ok: false });
    expect(await send({ ...save, expected: [phone] })).toMatchObject({ ok: true });
    expect(await send({ type: 'DEEP_SCAN_CLEAR', videoId: 'v1', expected: [browser] }))
      .toEqual({ ok: true, segments: [phone] });
    expect(h.db.get('v1')).toMatchObject({ aiSponsors: [phone], myTake: 'Latest note' });
  });

  it('does not erase a matching Library review when a legacy record has no original', async () => {
    const review = { uuid: 'ai-deep-1-30', source: 'ai', category: 'filler', actionType: 'skip', startTime: 30, endTime: 50 } as const;
    h.db.delete('v1');
    await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [review] });
    h.db.set('v1', makeEntry({ aiSponsors: [review] }));
    expect((await send({ type: 'DEEP_SCAN_CLEAR', videoId: 'v1' })).segments).toEqual([review]);
    expect(h.db.get('v1')).toMatchObject({ aiSponsors: [review] });
  });

  it('rolls back a raced Keep and never broadcasts a draft as saved', async () => {
    const segment = { uuid: 'first', category: 'filler', startTime: 30, endTime: 40, source: 'ai', actionType: 'skip' };
    h.db.set('v1', makeEntry({ aiSponsors: [] }));
    h.beforeWrite.mockImplementationOnce(() => h.db.set('v1', makeEntry({ myTake: 'Edited on the phone' })));
    const save = { type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [segment], expected: [] };
    expect(await send(save)).toMatchObject({ ok: false });
    expect((await send({ type: 'DEEP_SCAN_GET', videoId: 'v1' })).saved).toBe(false);
    expect(h.tabMessage).not.toHaveBeenCalled();
    expect(await send(save)).toMatchObject({ ok: true });
    expect(h.db.get('v1')).toMatchObject({ aiSponsors: [segment], myTake: 'Edited on the phone' });
    expect(await send({ type: 'DEEP_SCAN_CLEAR', videoId: 'v1', expected: [] })).toMatchObject({ ok: false });
    expect((await send({ type: 'DEEP_SCAN_GET', videoId: 'v1' })).saved).toBe(true);
  });

  it('keeps Clear retryable when an edit races the restore', async () => {
    const suggestion = { uuid: 'deep', source: 'ai', category: 'intro', actionType: 'skip', startTime: 1, endTime: 8 } as const;
    h.db.set('v1', makeEntry({ aiSponsors: [] }));
    await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [suggestion] });
    h.beforeWrite.mockImplementationOnce(() => h.db.set('v1', makeEntry({ myTake: 'Someone edited' })));
    expect((await send({ type: 'DEEP_SCAN_CLEAR', videoId: 'v1' })).ok).toBe(false);
    expect((await send({ type: 'DEEP_SCAN_GET', videoId: 'v1' })).saved).toBe(true);
    expect(h.db.get('v1')).toMatchObject({ myTake: 'Someone edited' });
  });

  it('keeps a deep scan in its own store without clobbering a concurrent Library edit', async () => {
    const latest = makeEntry({ myTake: 'Just arrived from phone' });
    h.beforeWrite.mockImplementationOnce(() => h.db.set('v1', latest));
    expect((await send({ type: 'DEEP_SCAN_SAVE', videoId: 'v1', segments: [] })).ok).toBe(true);
    expect((await send({ type: 'DEEP_SCAN_GET', videoId: 'v1' })).saved).toBe(true);
    expect(h.db.get('v1')).toEqual(latest);
  });

  it.each([
    { type: 'KB_EXTRACT_CARDS' },
    { type: 'KB_SET_CATEGORY', category: 'Research' },
    { type: 'KB_SET_WATCH_STATUS', watchStatus: 'watched' },
    { type: 'KB_UPDATE_WATCH_PROGRESS', currentTimeSec: 90, durationSec: 300 },
    { type: 'KB_SET_STANCE', stance: 'adopt', myTake: 'Browser' },
    { type: 'KB_SET_SPACE', spaceId: 'ideas' },
    { type: 'KB_SAVE_CARD', card: { ...manual, body: 'Edit' } },
    { type: 'KB_DELETE_CARD', cardId: manual.id },
    { type: 'KB_SET_TAGS', tags: ['tag'] },
    { type: 'KB_BULK_SET_CATEGORY', videoIds: ['v1'], category: 'Research' },
    { type: 'KB_DELETE_TAG_GLOBAL', tag: 'alpha' },
    { type: 'FRAME_ARTIFACT_DELETE', artifactId: 'frame' },
    { type: 'FRAME_ARTIFACT_TO_MERMAID', artifactId: 'frame' },
  ])('refuses a stale $type write if sync commits after the last read', async msg => {
    if (msg.type.startsWith('FRAME_ARTIFACT')) {
      h.db.set('v1', makeEntry({ frameArtifacts: [
        { id: 'frame', timeSec: 42, text: 'OCR', summary: 'Slide', kind: 'other', createdAt: 5 },
      ] }));
      h.aiReply.mockResolvedValue({ ...reply, text: 'graph LR\n A --> B' });
    } else h.aiReply.mockResolvedValue(reply);
    const latest = makeEntry({ myTake: 'Just arrived from phone', knowledgeCards: [manual] });
    h.beforeWrite.mockImplementationOnce(() => h.db.set('v1', latest));
    expect(await send({ ...msg, videoId: 'v1' })).toMatchObject({ ok: false, error: 'conflict' });
    expect(h.db.get('v1')).toEqual(latest);
  });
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

  it('links only a newly created signed-in highlight and never a bulk import to the account', async () => {
    const owner = 'owner';
    const key = 'chaptermind.account.v1:local';
    const stateKey = syncStateKey(owner);
    h.local[syncOwnerKey] = owner;
    h.session[key] = 'session-A';
    h.local[stateKey] = { accountLibrary: 'active', enabled: false, items: {} };
    await bindLibrarySession(owner, Date.now() + 60000, key, 'session-A');
    const meta = { videoId: 'abcdefghijk', url: 'https://www.youtube.com/watch?v=abcdefghijk',
      title: 'Clip', channelName: 'Channel', channelUrl: '', durationSec: 100, description: '' };
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta, timestampSec: 12, text: 'quote' });
    await send({ type: 'KB_IMPORT_BULK', entries: [makeEntry({ videoId: 'bbbbbbbbbbb' })] });
    delete h.session[key];
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: { ...meta, videoId: 'ccccccccccc' }, timestampSec: 15, text: 'signed out' });
    expect(Object.keys((h.local[stateKey] as LibraryState).newAccountVideos ?? {})).toEqual([meta.videoId]);
    await vi.waitFor(() => expect(indexedIds()).toContain('ccccccccccc'));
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

  it('KB_IMPORT_BULK rejects invalid community metadata before writing any video', async () => {
    const marker = { category:'intro' as const, startTime:4.25, endTime:10.875, actionType:'skip' };
    const invalid = { ...makeEntry({ videoId:'bbbbbbbbbbb' }), sponsorBlockRanges:[marker] };
    const valid = makeEntry({ videoId:'aaaaaaaaaaa' });
    expect((await send({ type:'KB_IMPORT_BULK', entries:[valid,invalid] })).ok).toBe(false);
    expect(h.beforeWrite).not.toHaveBeenCalled();
    expect(h.db.size).toBe(0);
    expect(indexedIds()).toEqual([]);
  });

  it('KB_IMPORT_BULK preserves same-cut timings including old JSON but keeps them out of the index and AI', async () => {
    const videoId = 'aaaaaaaaaaa';
    const ranges = [{ category:'selfpromo' as const, startTime:4.25, endTime:10.875 }];
    const source = makeEntry({ videoId, sponsorBlockRanges:ranges });
    const legacy = makeEntry({ videoId, myTake:'Imported' });
    expect((await send({ type:'KB_IMPORT_BULK', entries:[source,legacy] })).ok).toBe(true);
    expect(h.db.get(videoId)).toEqual({ ...legacy, sponsorBlockRanges:ranges });
    await vi.waitFor(() => expect(indexedIds()).toContain(videoId));
    for (const call of h.indexEntryToRag.mock.calls)
      expect((call[2] as KnowledgeEntry).sponsorBlockRanges).toBeUndefined();
    expect(h.aiReply).not.toHaveBeenCalled();
    expect(legacy.sponsorBlockRanges).toBeUndefined();
    expect((await send({ type:'KB_IMPORT_BULK', entries:[{ ...legacy, durationSec:290 }] })).ok).toBe(true);
    expect((h.db.get(videoId) as KnowledgeEntry).sponsorBlockRanges).toBeUndefined();
  });

  it('KB_IMPORT_BULK never clobbers a concurrent edit while preserving local timings', async () => {
    const videoId = 'aaaaaaaaaaa';
    const source = makeEntry({ videoId, sponsorBlockRanges:[{ category:'intro', startTime:4.25, endTime:10.875 }] });
    const latest = { ...source, myTake:'Edited elsewhere' };
    h.db.set(videoId, source);
    h.beforeWrite.mockImplementationOnce(() => h.db.set(videoId, latest));
    expect((await send({ type:'KB_IMPORT_BULK', entries:[makeEntry({ videoId })] })).ok).toBe(false);
    expect(h.db.get(videoId)).toEqual(latest);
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
    await optIntoWebTabs();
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
    expect(res.task).not.toHaveProperty('chatTabId');
    expect(await send({ type: 'GET_BRIDGE_TASK' }, { ...chatgptTab, tab: { id: 78 } })).toMatchObject({ task: null });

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

  it('retains phone translations, bookmarks, progress, notes and manual cards across reanalysis', async () => {
    useTestAi({ ragEnabled: false });
    const id = 'retained001';
    const cue = { ...captureMessage(id).transcript[0]!, translation: 'Traducere' };
    const phoneAnalysis = { language: 'ro', summary: 'Phone summary', chapters: [], lines: [cue] };
    const manual = { id: 'auto-card-edited', kind: 't1', title: 'Edited by viewer', body: 'Keep' } as const;
    const viewer = {
      savedAt: 1000, myTake: 'Viewer note', category: 'Research', spaceId: 'ideas', stance: 'adopt',
      watchStatus: 'want', watchedPercent: 47, watchedSec: 56, phoneAnalysis,
    } as const;
    h.db.set(id, makeEntry({ ...viewer, videoId: id, knowledgeCards: [manual,
      { ...manual, id: 'auto-card-old', source: 'analysis' }],
      keyTakeaways: [{ source: 'analysis', text: 'Replace', timestampSec: 0 },
        { text: 'Legacy manual', timestampSec: 37 }, { text: 'Phone note', timestampSec: 42, source: 'bookmark' }],
    }));
    h.aiReply.mockResolvedValue({ model: 'm', rateLimit: null, text: JSON.stringify({ ...JSON.parse(VALID_ANALYSIS),
      tags: ['updated'], keyTakeaways: [{ text: 'Phone note', timestampSec: 42 }, { text: 'New result', timestampSec: 5 }] }) });
    expect((await send(apiMsg(id))).ok).toBe(true);
    const saved = h.db.get(id) as KnowledgeEntry;
    expect(saved).toMatchObject(viewer);
    expect(saved.tags).toEqual(['alpha', 'beta', 'updated']);
    expect(saved.cleanedTranscript[0]?.translation).toBe('Traducere');
    expect(saved.knowledgeCards).toEqual([manual]);
    expect(saved.keyTakeaways.map(k => k.text)).toEqual(['Legacy manual', 'Phone note', 'New result']);
    expect(saved.keyTakeaways.at(-1)?.source).toBe('analysis');
    expect((await send(apiMsg(id))).ok).toBe(true);
    expect((h.db.get(id) as KnowledgeEntry).keyTakeaways).toEqual(saved.keyTakeaways);
  });

  const keptRange = {
    uuid: 'ai-deep-0-42', startTime: 42, endTime: 53, description: 'Optional tangent',
    category: 'filler', actionType: 'skip', source: 'ai', disabled: true,
  } as const;

  it('refreshes chapters without overwriting a kept phone scan, including exclusions', async () => {
    useTestAi({ ragEnabled: false });
    const videoId = 'keptOnPhone';
    const entry = makeEntry({ videoId, durationSec: 120, aiSponsors: [keptRange], myTake: 'My note' });
    h.db.set(videoId, entry);
    h.aiReply.mockResolvedValue({ model: 'm', rateLimit: null, text: VALID_ANALYSIS });
    expect((await send(apiMsg(videoId))).ok).toBe(true);
    expect(h.db.get(videoId)).toMatchObject({
      tldr: JSON.parse(VALID_ANALYSIS).tldr, myTake: 'My note', aiSponsors: [keptRange],
    });
    expect(h.aiReply).toHaveBeenCalledOnce();
  });

  it('keeps choices changed by the phone during analysis, including a deliberate clear', async () => {
    useTestAi({ ragEnabled: false });
    for (const [videoId, ranges] of [['savedMidRun', [keptRange]], ['clearMidRun', []]] as const) {
      const old = makeEntry({ videoId, durationSec: 120, aiSponsors: [{...keptRange, disabled:false}] });
      h.db.set(videoId,old);
      h.aiReply.mockImplementationOnce(async () => {
        h.db.set(videoId, {...old, updatedAt:old.updatedAt + 1, myTake:'Saved on phone', aiSponsors:[...ranges]});
        return { model:'m', rateLimit:null, text:VALID_ANALYSIS };
      });
      expect((await send(apiMsg(videoId))).ok).toBe(true);
      expect((h.db.get(videoId) as KnowledgeEntry).aiSponsors).toEqual(ranges);
      expect((h.db.get(videoId) as KnowledgeEntry).myTake).toBe('Saved on phone');
    }
    expect(h.aiReply).toHaveBeenCalledTimes(2);
  });

  it('does not apply a kept scan to a different cut of the same video', async () => {
    useTestAi({ ragEnabled: false });
    const videoId = 'different01';
    h.db.set(videoId, makeEntry({ videoId, durationSec: 91, aiSponsors: [keptRange] }));
    h.aiReply.mockResolvedValue({ model: 'm', rateLimit: null, text: VALID_ANALYSIS });
    expect((await send(apiMsg(videoId))).ok).toBe(true);
    expect((h.db.get(videoId) as KnowledgeEntry).aiSponsors).toMatchObject([{ startTime: 60, endTime: 90 }]);
  });

  it('does not re-enable a disabled automatic suggestion with revised boundaries', async () => {
    useTestAi({ ragEnabled: false });
    const videoId = 'disabled001';
    h.db.set(videoId, makeEntry({ videoId, durationSec: 120,
      aiSponsors: [{ ...keptRange, uuid: 'ai-sp-disabled001-0-42', endTime: 62 }] }));
    h.aiReply.mockResolvedValue({ model: 'm', rateLimit: null, text: VALID_ANALYSIS });
    expect((await send(apiMsg(videoId))).ok).toBe(true);
    expect((h.db.get(videoId) as KnowledgeEntry).aiSponsors).toMatchObject([{ startTime: 60, endTime: 90, disabled: true }]);
  });

  it('allows ordinary automatically detected ranges to be refreshed',async () => {
    useTestAi({ ragEnabled: false });
    const videoId = 'ordinary001';
    h.db.set(videoId, makeEntry({ videoId,durationSec:120,
      aiSponsors:[{...keptRange,uuid:'ai-sp-ordinary001-0-42',disabled:false}] }));
    h.aiReply.mockResolvedValue({ model:'m',rateLimit:null,text:VALID_ANALYSIS });
    expect((await send(apiMsg(videoId))).ok).toBe(true);
    expect((h.db.get(videoId) as KnowledgeEntry).aiSponsors).toMatchObject([{startTime:60,endTime:90}]);
  });

  it('detects an intervening edit or insert before enqueueing the analysis for indexing', async () => {
    useTestAi();
    h.aiReply.mockResolvedValue({ model: 'm', rateLimit: null, text: VALID_ANALYSIS });
    for (const videoId of ['editing0001', 'created0001']) {
      if (videoId.startsWith('editing')) h.db.set(videoId, makeEntry({ videoId }));
      h.beforeWrite.mockImplementationOnce(() => h.db.set(videoId, makeEntry({ videoId, myTake: 'Late edit' })));
      expect((await send(apiMsg(videoId))).ok).toBe(false);
      expect((h.db.get(videoId) as KnowledgeEntry).myTake).toBe('Late edit');
      expect(indexedIds()).not.toContain(videoId);
    }
  });

  it('does not analyze Trash or restore a video deleted while its analysis was running', async () => {
    useTestAi();
    const videoId = 'deleted0001';
    h.db.set(videoId, makeEntry({ videoId, trashedAt: Date.now() }));
    expect((await send(apiMsg(videoId))).ok).toBe(false);
    expect(h.aiReply).not.toHaveBeenCalled();
    h.db.set(videoId, makeEntry({ videoId }));
    h.aiReply.mockImplementationOnce(async () => {
      h.db.delete(videoId);
      return { model: 'm', text: VALID_ANALYSIS, rateLimit: null };
    });
    expect((await send(apiMsg(videoId))).ok).toBe(false);
    expect(h.db.has(videoId)).toBe(false);
    expect(h.indexEntryToRag).not.toHaveBeenCalled();
  });

  it('API path: a reply that is JSON but not an analysis is rejected and nothing is saved', async () => {
    useTestAi();
    h.aiReply.mockImplementation(async () => ({ text: '{"foo":"bar"}', model: 'm', rateLimit: null }));
    const res = await send(apiMsg('apiInvalid1'));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/strict analysis validation/);
    expect(h.db.has('apiInvalid1')).toBe(false);
  });

  it('redo uses the chosen model for one run and records what every reply cost', async () => {
    useTestAi({ apiModel: 'gpt-6.1-terra' });
    const id = 'redoModel01';
    const usage = { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 };
    h.aiReply.mockImplementation(async (...args: unknown[]) => (
      { text: VALID_ANALYSIS, model: (args[0] as { apiModel: string }).apiModel, rateLimit: null, usage }));
    expect((await send(apiMsg(id))).ok).toBe(true);
    expect((await send({ ...apiMsg(id), modelChoice: { provider: 'openai', model: 'gpt-6.2-sol' } })).ok).toBe(true);
    expect((h.db.get(id) as KnowledgeEntry).aiProviderUsed).toBe('openai:gpt-6.2-sol');
    expect((h.db.get(id) as KnowledgeEntry)).not.toHaveProperty('usage');

    h.aiReply.mockImplementation(async () => ({ text: '{"foo":"bar"}', model: 'gpt-6.1-terra', rateLimit: null, usage }));
    expect((await send(apiMsg(id))).ok).toBe(false);
    expect(h.aiReply.mock.calls.map((c) => (c[0] as { apiModel: string }).apiModel).slice(-3))
      .toEqual(['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.1-terra']);
    const cost = (h.local.chaptermind_analysis_costs_v1 as Record<string, { usd: number; runs: number; last: { label: string } }>)[id]!;
    expect(cost).toMatchObject({ runs: 3, last: { label: 'openai:gpt-6.2-sol' } });
    expect(cost.usd).toBeCloseTo(0.015 + 0.03 + 0.015, 6);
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

describe('separate community and AI skip preferences', () => {
  const load = async () => (await send({type:'SETTINGS_GET'})).settings;
  const patch = async (settings: object) => (await send({type:'SETTINGS_SAVE', settings})).settings;

  it('asks for a fresh choice on old shared Skip without rewriting the profile on read', async () => {
    const old = { categoryRules:{ filler:'skip', sponsor:'mute', intro:'ignore' }, autoSkipIgnoredChapters:true };
    h.local.chaptermind_settings = old;
    const migrated = await load();
    expect(migrated).toMatchObject({
      categoryRules:{ filler:'show', sponsor:'mute', intro:'ignore' }, autoSkipAiSegments:false,
      autoSkipIgnoredChapters:true, reviewLegacyFiller:true,
    });
    expect(old.categoryRules.filler).toBe('skip');
    await patch({targetWpm:190});
    expect(await load()).toMatchObject({reviewLegacyFiller:true,autoSkipAiSegments:false,categoryRules:{filler:'show'}});
    await patch({autoSkipAiSegments:true});
    const after = await load();
    expect(after).toMatchObject({autoSkipAiSegments:true,categoryRules:{filler:'show',sponsor:'mute'}});
    expect(after).not.toHaveProperty('reviewLegacyFiller');
  });

  it('keeps new category choices independent on save and reload', async () => {
    await patch({categoryRules:{ filler:'skip' }});
    expect(await load()).toMatchObject({autoSkipAiSegments:false,categoryRules:{filler:'skip'}});
    await patch({autoSkipAiSegments:true});
    await patch({categoryRules:{filler:'mute'}});
    expect(await load()).toMatchObject({autoSkipAiSegments:true,categoryRules:{filler:'mute'}});
    await patch({autoSkipAiSegments:false});
    expect(await load()).toMatchObject({autoSkipAiSegments:false,categoryRules:{filler:'mute'}});
  });

  it('does not treat text in storage or an imported shared Skip as permission', async () => {
    h.local.chaptermind_settings = {autoSkipAiSegments:'yes',categoryRules:{filler:'skip'}};
    expect(await load()).toMatchObject({autoSkipAiSegments:false,categoryRules:{filler:'show'}});
    await patch({autoSkipAiSegments:'true'});
    expect(await load()).toMatchObject({autoSkipAiSegments:false});
    await send({type:'SETTINGS_IMPORT',settings:{categoryRules:{filler:'skip',sponsor:'mute'}}});
    expect(await load()).toMatchObject({autoSkipAiSegments:false,categoryRules:{filler:'show',sponsor:'mute'}});
  });

  it('distinguishes a current export from an old combined rule on import', async () => {
    await send({type:'SETTINGS_IMPORT',settings:{autoSkipAiSegments:false,categoryRules:{filler:'skip'}}});
    expect(await load()).toMatchObject({autoSkipAiSegments:false,categoryRules:{filler:'skip'}});
    await send({type:'SETTINGS_IMPORT',settings:{autoSkipAiSegments:true,categoryRules:{filler:'show'}}});
    expect(await load()).toMatchObject({autoSkipAiSegments:true,categoryRules:{filler:'show'}});
  });

  it('requires actual booleans for other automatic controls as well', async () => {
    h.local.chaptermind_settings = {autoSkipIgnoredChapters:'false',sponsorBlockEnabled:'off'};
    expect(await load()).toMatchObject({autoSkipIgnoredChapters:false,sponsorBlockEnabled:false});
    await patch({autoSkipIgnoredChapters:1,sponsorBlockEnabled:1});
    expect(await load()).toMatchObject({autoSkipIgnoredChapters:false,sponsorBlockEnabled:false});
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

  it('refuses planning by default even if an old profile has an API key', async () => {
    const request = { type: 'PLAN_WATCH_CUT', meta, chapters, transcript, sponsorSegments: [], goalPrompt: 'demo', budgetMinutes: 5 };
    for (const value of [undefined, false, 'true', 1]) {
      useTestAi({ watchPlanEnabled: value });
      expect((await send(request)).error).toMatch(/Show Plan/);
    }
    await send({ type: 'SETTINGS_SAVE', settings: { watchPlanEnabled: true } }, youtubeTab);
    await send({ type: 'SETTINGS_SAVE', settings: { watchPlanEnabled: 'yes' } });
    expect((await send(request)).error).toMatch(/Show Plan/);
    expect(h.aiReply).not.toHaveBeenCalled();
  });

  it('PLAN_WATCH_CUT (no AI key) returns focus / normal / suggest_skip and honours stored pins', async () => {
    h.local.chaptermind_settings = { watchPlanEnabled: true };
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
    h.local.chaptermind_settings = { watchPlanEnabled: true };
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

describe('Deep Scan delivery to the requesting tab', () => {
  const meta = captureMessage('reviewTab01').meta;
  const request = {
    type: 'DEEP_SKIP_SCAN', meta, tabId: 11, jobId: 'draft-one', sponsorSegments: [],
    transcript: [{ startSec: 0, durationSec: 7, text: 'Before we begin, a word from our sponsor.' }],
  };
  it('refuses a stale tab before any paid request', async () => {
    useTestAi();
    h.tabMessage.mockResolvedValueOnce({ ok: false });
    expect(await send(request)).toMatchObject({ ok: false });
    expect(h.aiReply).not.toHaveBeenCalled();
    expect(h.tabMessage).toHaveBeenCalledWith(11, { type: 'DEEP_SCAN_READY', videoId: meta.videoId });
  });

  it('sends one proposal even if the panel reopens and never applies it to the player', async () => {
    useTestAi();
    const ai = deferred<{ text: string; model: string; rateLimit: null }>();
    h.aiReply.mockImplementationOnce(async () => ai.promise);
    h.tabMessage.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
    const pending = send(request);
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalledTimes(1));
    expect(await send({ ...request, jobId: 'draft-two' })).toMatchObject({ ok: false });
    ai.resolve({ text: JSON.stringify({ segments: [{ startSec: 0, endSec: 7, category: 'filler' }] }),
      model: 'test-model', rateLimit: null });
    expect(await pending).toMatchObject({ ok: true, delivered: true });
    expect(h.aiReply).toHaveBeenCalledTimes(1);
    expect(h.tabMessage).toHaveBeenCalledTimes(2);
    expect(h.tabMessage).toHaveBeenLastCalledWith(11, {
      type: 'REVIEW_DEEP_SCAN', videoId: meta.videoId, draftId: 'draft-one',
      segments: [expect.objectContaining({ source: 'ai', startTime: 0, endTime: 7 })],
    });
    expect(h.db.has(meta.videoId)).toBe(false);
    expect((await send({ type: 'DEEP_SCAN_GET', videoId: meta.videoId })).saved).toBe(false);
  });

  it('leaves a kept scan untouched when a new one finds no ranges', async () => {
    useTestAi();
    const kept = { uuid: 'first', category: 'outro', startTime: 70, endTime: 75, source: 'ai', actionType: 'skip' };
    await send({ type: 'DEEP_SCAN_SAVE', videoId: meta.videoId, segments: [kept] });
    h.tabMessage.mockClear().mockResolvedValueOnce({ ok: true });
    h.aiReply.mockResolvedValueOnce({ text: '{"segments":[]}', model: 'test-model', rateLimit: null });
    expect(await send(request)).toMatchObject({ ok: true, delivered: false, segments: [] });
    expect(h.tabMessage).toHaveBeenCalledTimes(1);
    expect(await send({ type: 'DEEP_SCAN_GET', videoId: meta.videoId })).toMatchObject({ saved: true, segments: [kept] });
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

  it('changing Show Plan to off cancels the running provider call even if the panel is gone', async () => {
    useTestAi({ watchPlanEnabled: true });
    const ai = deferred<{ text: string; model: string; rateLimit: null }>();
    let signal: AbortSignal | undefined;
    h.aiReply.mockImplementation(async (...args: unknown[]) => {
      signal = (args[4] as { signal?: AbortSignal } | undefined)?.signal;
      return ai.promise;
    });
    const reply = send(cases[2]![1]);
    await vi.waitFor(() => expect(h.aiReply).toHaveBeenCalled());
    await send({ type: 'SETTINGS_SAVE', settings: { watchPlanEnabled: false } });
    expect(signal?.aborted).toBe(true);
    ai.resolve({ text: VALID_ANALYSIS, model: 'm', rateLimit: null });
    expect(await reply).toEqual({ ok: false, error: 'Cancelled by user.' });
    expect(h.db.has('panelJob001')).toBe(false);
  });

  for (const [type, msg] of cases) {
    it(`${type} with a jobId is cancelled: the AI call is aborted and nothing is applied`, async () => {
      useTestAi({ watchPlanEnabled: type === 'PLAN_WATCH_CUT' });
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

describe('web tabs require a separate, local opt-in', () => {
  const { meta, transcript } = captureMessage('webTabsTest');
  const start = {
    type: 'START_SUBSCRIPTION_BRIDGE', kind: 'analyze_video', provider: 'chatgpt',
    meta, transcript, sponsorSegments: [], tabId: 11,
  };
  const disable = () => send({ type: 'SET_WEB_TABS_ENABLED', enabled: false });
  const task = () => send({ type: 'GET_BRIDGE_TASK' }, chatgptTab);
  const capture = (taskId: unknown) => send({ type: 'IMPORT_BRIDGE_RESPONSE', taskId, rawText: VALID_ANALYSIS }, chatgptTab);

  it.each([undefined, false, 'true', 1])('fails closed with legacy preferences and webTabsEnabled=%s', async value => {
    h.webAccess = true; // Previous site grants are not opt-in.
    h.local.chaptermind_settings = {
      aiMode: 'subscription', bridgePillEnabled: true, autoReturnAfterBridgeCapture: true,
      subscriptionProvider: 'claude', ...(value === undefined ? {} : { webTabsEnabled: value }),
    };
    h.session.chaptermind_bridge_task = { chatgpt: {
      ...start, id: 'old', createdAt: Date.now(), chatTabId: 77, prompt: 'previous prompt',
    } };
    expect(await send({ type: 'SETTINGS_GET' })).toMatchObject({ settings: { webTabsEnabled: false } });
    for (const provider of ['claude', 'gemini', 'chatgpt']) {
      for (const kind of ['analyze_video', 'ask_kb']) {
        expect(await send({ ...start, provider, kind, question: 'test' })).toMatchObject({ ok: false, error: 'Web tabs are off.' });
      }
    }
    expect(await task()).toEqual({ task: null, bridgePillEnabled: false });
    expect(await capture('old')).toMatchObject({ ok: false });
    expect(await send({ ...start, type: 'PARSE_MANUAL_ANALYSIS', rawText: VALID_ANALYSIS })).toMatchObject({ ok: false });
    expect(await send({ type: 'CLEAR_BRIDGE_TASK', taskId: 'old' }, chatgptTab)).toMatchObject({ ok: false });
    for (const fn of [h.query, h.tabsCreate, h.tabsUpdate, h.tabMessage, h.register, h.inject, h.aiReply]) expect(fn).not.toHaveBeenCalled();
    expect(h.db.size).toBe(0);
  });

  it('refuses missing permissions, third-party senders, imports and stale form submissions', async () => {
    const request = { type: 'SET_WEB_TABS_ENABLED', enabled: true };
    expect(await send(request)).toMatchObject({ ok: false });
    h.webAccess = true;
    for (const sender of [youtubeTab, chatgptTab]) expect(await send(request, sender)).toMatchObject({ ok: false });
    for (const type of ['SETTINGS_SAVE', 'SETTINGS_IMPORT']) {
      expect(await send({ type, settings: { webTabsEnabled: true, aiMode: 'subscription' } }))
        .toMatchObject({ settings: { webTabsEnabled: false } });
    }
    expect(await send(start)).toMatchObject({ ok: false });
  });

  it('retires pending prompts, preserves provider settings and never replays after re-enabling', async () => {
    useTestAi({ apiModel: 'test-model', providerKeys: { gemini: 'fixture' }, subscriptionProvider: 'claude' });
    const before = (await send({ type: 'SETTINGS_GET' })).settings;
    await optIntoWebTabs();
    const { taskId } = await send(start);
    expect(await task()).toMatchObject({ task: { id: taskId } });
    expect(h.register).toHaveBeenCalledWith([expect.objectContaining({ matches: ['https://chatgpt.com/*'] })]);
    expect(h.inject).toHaveBeenCalledWith({ target: { tabId: 77 }, files: ['content-ai-bridge.js'] });
    expect((await disable()).settings).toEqual(before);
    expect(h.webAccess).toBe(false);
    expect(h.session.chaptermind_bridge_task).toBeUndefined();
    expect(h.tabMessage).toHaveBeenCalledWith(77, { type: 'DISMISS_WEB_TASK', taskId });
    expect(h.unregister).toHaveBeenCalledWith({ ids: ['chaptermind-web-chatgpt'] });
    expect(await capture(taskId)).toMatchObject({ ok: false });
    await optIntoWebTabs();
    expect(await task()).toMatchObject({ task: null });
    expect(await capture(taskId)).toMatchObject({ ok: false });
    expect(h.db.size).toBe(0);
    expect(h.tabsUpdate).not.toHaveBeenCalled();
  });

  it('cancels a handoff while the destination is being looked up', async () => {
    await optIntoWebTabs();
    let resume!: (tabs: chrome.tabs.Tab[]) => void;
    const pending = new Promise<chrome.tabs.Tab[]>(resolve => { resume = resolve; });
    h.query.mockImplementationOnce(() => pending);
    const started = send(start);
    await vi.waitFor(() => expect(h.query).toHaveBeenCalledWith({ url: 'https://chatgpt.com/*' }));
    const stopping = disable();
    await vi.waitFor(() => expect(h.local.chaptermind_settings).toMatchObject({ webTabsEnabled: false }));
    resume([]);
    await stopping;
    expect(await started).toMatchObject({ ok: false });
    expect(h.tabsCreate).not.toHaveBeenCalled();
    expect(h.inject).not.toHaveBeenCalled();
    expect(h.session.chaptermind_bridge_task).toBeUndefined();
  });

  it('does not inject or expose prompts when the capture button is hidden', async () => {
    await optIntoWebTabs();
    await send({ type: 'SETTINGS_SAVE', settings: { bridgePillEnabled: false } });
    expect(await send(start)).toMatchObject({ ok: true });
    expect(h.tabsCreate).toHaveBeenCalledOnce();
    expect(h.inject).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(await task()).toMatchObject({ task: null });
    expect(h.session.chaptermind_bridge_task).toBeUndefined();
  });

  it('aborts an in-flight Library lookup without fallback, even if access is granted again', async () => {
    h.db.set('v1', makeEntry());
    await optIntoWebTabs();
    let active: AbortSignal | undefined;
    h.fetch.mockImplementationOnce(async (_url, init) => {
      active = (init as RequestInit).signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        active?.addEventListener('abort', () => reject(new Error('Stopped')), { once: true });
      });
    });
    const pending = send({ ...start, kind: 'ask_kb', question: 'What did the speaker recommend?' });
    await vi.waitFor(() => expect(active).toBeDefined());
    await disable();
    await optIntoWebTabs();
    expect(active?.aborted).toBe(true);
    expect(await pending).toMatchObject({ ok: false });
    expect(h.tabsCreate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(await task()).toMatchObject({ task: null });
  });

  it('drops expired tasks and refuses capture or delivery after permission loss', async () => {
    await optIntoWebTabs();
    const { taskId } = await send(start);
    const pending = h.session.chaptermind_bridge_task as { chatgpt: { createdAt: number } };
    pending.chatgpt.createdAt -= 16 * 60 * 1000;
    expect(await task()).toMatchObject({ task: null });
    expect(await capture(taskId)).toMatchObject({ ok: false });
    expect(h.session.chaptermind_bridge_task).toBeUndefined();
    const newer = await send(start);
    h.webAccess = false;
    expect(await task()).not.toHaveProperty('task.prompt');
    expect(await capture(newer.taskId)).toMatchObject({ ok: false });
    expect(h.db.size).toBe(0);
    expect(h.tabsUpdate).not.toHaveBeenCalled();
  });

  it('handles a normal API failure without opening a chat or creating a task', async () => {
    useTestAi({ aiMode: 'subscription' });
    h.aiReply.mockRejectedValueOnce(new Error('Provider unavailable.'));
    expect(await send({ ...start, type: 'ANALYZE_VIDEO_API', youtubeChapters: [] })).toMatchObject({ ok: false });
    expect(h.aiReply).toHaveBeenCalled();
    expect(h.tabsCreate).not.toHaveBeenCalled();
    expect(h.session.chaptermind_bridge_task).toBeUndefined();
  });
});

describe('manual and bridge imports use the same validation + entry path as analyzeAndSave', () => {
  beforeEach(optIntoWebTabs);
  const manual = (videoId: string, rawText: string) => ({
    type: 'PARSE_MANUAL_ANALYSIS',
    rawText,
    meta: { ...captureMessage(videoId).meta, durationSec: 600 },
    transcript: captureMessage(videoId).transcript,
    sponsorSegments: [],
    providerLabel: 'subscription:e2e',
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
    expect(res).toEqual({ ok: true, chapterCount: 1 });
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

it('isolates reload positions by sender tab and video without Library or network writes', async () => {
  h.fetch.mockClear();
  const request = { type: 'PLAYBACK_CHECKPOINT', videoId: 'abcdefghijk' };
  await send({ ...request, seconds: 123.5 }, youtubeTab);
  expect(await send(request, youtubeTab)).toMatchObject({ seconds: 123.5 });
  expect(await send(request, { ...youtubeTab, tab: { id: 21 } })).toMatchObject({ seconds: null });
  expect(await send({ ...request, videoId: 'abcdefghijx' }, youtubeTab)).toMatchObject({ seconds: null });
  await send({ ...request, seconds: null }, youtubeTab);
  expect(await send(request, youtubeTab)).toMatchObject({ seconds: null });
  expect(h.db.size).toBe(0);
  expect(h.fetch).not.toHaveBeenCalled();
});
