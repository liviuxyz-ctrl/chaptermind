/**
 * End-to-end regression tests for pre-sync edits in account-only Library mode:
 * drives the real background router handlers (saveEntry, updateEntry, changeLibraryTrash,
 * deep-scan-store, bulk import) and verifies syncVideos(..., 'account') with a real FIFO
 * non-reentrant navigator.locks implementation.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type KnowledgeEntry } from '../src/shared/types';
import { bindLibrarySession, syncOwnerKey, syncStateKey, type LibraryState } from '../src/shared/account-trash';
import { fingerprint } from '../src/shared/account-providers';
import { syncVideos } from '../src/sidepanel/library-sync';
import { evaluateSenderPolicy } from '../src/shared/sender-policy';

const RUNTIME_ID = 'cmtestunsyncedid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;
const OWNER = 'acct-owner-1';
const ACCOUNT_KEY = 'chaptermind.account.v1:https://auth.example.org:client_test';
const STATE_KEY = syncStateKey(OWNER);

const h = vi.hoisted(() => ({
  db: new Map<string, KnowledgeEntry>(),
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  aiReply: vi.fn(async () => ({
    text: JSON.stringify({
      tldr: 'Concise summary',
      chapters: [{ title: 'Intro', startSec: 0, endSec: 60, summary: 'Start' }],
      detectedSponsors: [],
      keyTakeaways: [{ text: 'Key point', timestampSec: 10 }],
      entities: [],
      tags: ['initial-tag'],
    }),
    model: 'test-model',
    rateLimit: null,
  })),
}));

vi.mock('../src/shared/ai-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/ai-client')>();
  return {
    ...actual,
    callAiProviderDetailed: () => h.aiReply(),
  };
});

vi.mock('../src/shared/kb-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/kb-storage')>();
  return {
    ...actual,
    getEntry: async (id: string) => {
      const found = h.db.get(id);
      return found ? structuredClone(found) : null;
    },
    getAllEntries: async () => structuredClone([...h.db.values()]),
    putEntry: async (entry: KnowledgeEntry, original?: KnowledgeEntry | null) => {
      if (original !== undefined && JSON.stringify(original ?? undefined) !== JSON.stringify(h.db.get(entry.videoId))) {
        throw new Error('conflict');
      }
      h.db.set(entry.videoId, structuredClone(entry));
    },
    putSyncedEntry: async (entry: KnowledgeEntry, original: KnowledgeEntry | undefined, check: () => void) => {
      check();
      if (JSON.stringify(original) !== JSON.stringify(h.db.get(entry.videoId))) {
        throw new Error('conflict');
      }
      h.db.set(entry.videoId, structuredClone(entry));
    },
    deleteEntry: async (id: string, original?: KnowledgeEntry) => {
      if (original && JSON.stringify(original) !== JSON.stringify(h.db.get(id))) {
        throw new Error('conflict');
      }
      h.db.delete(id);
    },
  };
});

vi.mock('../src/shared/rag-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/rag-client')>();
  return {
    ...actual,
    indexEntryToRag: vi.fn(async () => ({ skipped: false, chunkCount: 1 })),
    deleteVideoFromRag: vi.fn(async () => {}),
  };
});

type Listener = (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
let listener: Listener;

function makeStorageArea(store: Record<string, unknown>) {
  return {
    get: async (key?: string | string[]) => {
      if (typeof key === 'string') return key in store ? { [key]: structuredClone(store[key]) } : {};
      if (Array.isArray(key)) {
        const out: Record<string, unknown> = {};
        for (const k of key) if (k in store) out[k] = structuredClone(store[k]);
        return out;
      }
      return structuredClone(store);
    },
    getKeys: async () => Object.keys(store),
    set: async (items: Record<string, unknown>) => {
      Object.assign(store, structuredClone(items));
    },
    remove: async (key: string) => {
      delete store[key];
    },
  };
}

/** Real FIFO non-reentrant lock: nested lock requests on the same name will deadlock (caught by timeout). */
function makeNonReentrantLocks() {
  const queues = new Map<string, Promise<void>>();
  return {
    request: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const tail = new Promise<void>((r) => { release = r; });
      queues.set(name, prev.then(() => tail));
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

function send(msg: unknown, fromYoutube = false): Promise<Record<string, unknown>> {
  const sender = fromYoutube
    ? { id: RUNTIME_ID, url: 'https://www.youtube.com/watch?v=vid00000001', origin: 'https://www.youtube.com', tab: { id: 1 } }
    : { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
  return new Promise((resolve) => {
    listener(msg, sender, (r) => resolve(r as Record<string, unknown>));
  });
}

function makeMeta(videoId: string) {
  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: `Video ${videoId}`,
    channelName: 'Channel',
    channelUrl: 'https://www.youtube.com/@channel',
    durationSec: 600,
    description: '',
  };
}

function makeEntry(videoId: string, overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: `Title ${videoId}`,
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 600,
    savedAt: 1000,
    updatedAt: 1000,
    aiProviderUsed: 'openai:gpt-4.1-mini',
    tldr: 'Summary',
    chapters: [{ id: 'c1', title: 'Intro', startTime: 0, endTime: 60, source: 'ai' }],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: ['alpha'],
    cleanedTranscript: [{ startSec: 0, durationSec: 5, text: 'Hello' }],
    ...overrides,
  };
}

function makeReplica() {
  const remote = new Map<string, { revision: number; entry: KnowledgeEntry }>();
  const writes: string[] = [];
  const call = Object.assign(
    async (op: string, values: object = {}) => {
      const row = values as { after: string; video: string; entry: KnowledgeEntry; revision: number };
      if (op === 'index') {
        return {
          items: [...remote.keys()]
            .sort()
            .filter((id) => id > row.after)
            .slice(0, 200)
            .map((id) => ({ video: id, revision: remote.get(id)!.revision, channelName: 'Channel', title: 'Title' })),
        };
      }
      if (op === 'moments') return { items: [] };
      if (op === 'read') return structuredClone(remote.get(row.video)!);
      if (op !== 'write') throw new Error('unexpected op');
      if ((remote.get(row.video)?.revision ?? 0) !== row.revision) throw new Error('Sync 409');
      const revision = row.revision + 1;
      writes.push(row.video);
      remote.set(row.video, { revision, entry: structuredClone(row.entry) });
      return { revision };
    },
    { check: async () => {} }
  );

  const runAccountSync = async (log?: (level: 'warn', msg: string, videoId?: string) => void) => {
    const state = structuredClone(h.local[STATE_KEY] as LibraryState & { enabled: boolean });
    const persist = async () => {
      h.local[STATE_KEY] = structuredClone(state);
    };
    const result = await syncVideos(call, state, () => {}, persist, async () => {}, undefined, 'account', log);
    return { ...result, state };
  };

  return { remote, writes, runAccountSync };
}

beforeAll(async () => {
  const noopEvent = { addListener: () => {} };
  vi.stubGlobal('navigator', { locks: makeNonReentrantLocks() });
  vi.stubGlobal('chrome', {
    runtime: {
      id: RUNTIME_ID,
      getURL: (p: string) => `${EXT_ORIGIN}${p}`,
      sendMessage: async () => undefined,
      onMessage: { addListener: (fn: Listener) => { listener = fn; } },
      onInstalled: noopEvent,
      onStartup: noopEvent,
      getPlatformInfo: () => {},
      lastError: undefined,
    },
    storage: { local: makeStorageArea(h.local), session: makeStorageArea(h.session) },
    permissions: { contains: async () => true, remove: async () => true },
    scripting: {
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async () => {},
      unregisterContentScripts: async () => {},
      executeScript: async () => [],
    },
    tabs: {
      query: async () => [],
      get: async () => ({ status: 'complete' }),
      sendMessage: async () => undefined,
      create: async () => ({ id: 1 }),
      update: async () => ({}),
    },
    alarms: { create: async () => {}, get: async () => undefined, clear: async () => true, onAlarm: noopEvent },
    contextMenus: { create: () => {}, removeAll: (cb?: () => void) => cb?.(), onClicked: noopEvent },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
  });
  await import('../src/background/index');
});

beforeEach(async () => {
  h.db.clear();
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.local.chaptermind_settings = {
    ...DEFAULT_SETTINGS,
    apiProvider: 'openai',
    apiKey: 'sk-test-unit',
    providerKeys: { openai: 'sk-test-unit' },
    autoTrackWatchProgress: true,
    ragEnabled: false,
    ragEndpointUrl: '',
  };
  h.local[syncOwnerKey] = OWNER;
  h.local[STATE_KEY] = { enabled: false, accountLibrary: 'active', items: {} };
  h.session[ACCOUNT_KEY] = 'bearer-session-1';
  await bindLibrarySession(OWNER, Date.now() + 60_000, ACCOUNT_KEY, 'bearer-session-1');
});

describe('account-mode pre-sync edits keep newAccountVideos hash in sync', () => {
  it('uploads the latest version cleanly after chained watch progress, watch status, tags, category, stance, space, cards, and Deep Scan edits before first sync', async () => {
    const videoId = 'vid00000001';
    const analyzed = await send({
      type: 'ANALYZE_VIDEO_API',
      meta: makeMeta(videoId),
      transcript: [{ startSec: 0, durationSec: 10, text: 'Hello world' }],
      youtubeChapters: [],
      sponsorSegments: [],
    });
    expect(analyzed.ok).toBe(true);

    // Chained updates BEFORE the first sync runs:
    // 1. Watch progress ticks (from YouTube content script)
    expect((await send({ type: 'KB_UPDATE_WATCH_PROGRESS', videoId, currentTimeSec: 120, durationSec: 600 }, true)).changed).toBe(true);
    expect((await send({ type: 'KB_UPDATE_WATCH_PROGRESS', videoId, currentTimeSec: 240, durationSec: 600 }, true)).changed).toBe(true);

    // 2. Watch status toggle
    expect((await send({ type: 'KB_SET_WATCH_STATUS', videoId, watchStatus: 'want' })).ok).toBe(true);

    // 3. Category, tags, stance/notes, space
    expect((await send({ type: 'KB_SET_CATEGORY', videoId, category: 'AI & Tech / Agents' })).ok).toBe(true);
    expect((await send({ type: 'KB_SET_TAGS', videoId, tags: ['initial-tag', 'sync-fix'] })).ok).toBe(true);
    expect((await send({ type: 'KB_SET_STANCE', videoId, stance: 'adopt', myTake: 'Apply this pattern' })).ok).toBe(true);
    expect((await send({ type: 'KB_SET_SPACE', videoId, spaceId: 'dev' })).ok).toBe(true);

    // 4. Knowledge card save & delete
    expect((await send({
      type: 'KB_SAVE_CARD',
      videoId,
      card: { id: 'card_1', kind: 't1', title: 'Rule 1', body: 'Keep hashes aligned' },
    })).ok).toBe(true);
    expect((await send({
      type: 'KB_SAVE_CARD',
      videoId,
      card: { id: 'card_2', kind: 't2', title: 'Temp', body: 'Will delete' },
    })).ok).toBe(true);
    expect((await send({ type: 'KB_DELETE_CARD', videoId, cardId: 'card_2' })).ok).toBe(true);

    // 5. Deep Scan save and clear
    const scanSegs = [{
      uuid: 'ai-scan-10-30',
      category: 'sponsor' as const,
      actionType: 'skip' as const,
      startTime: 10,
      endTime: 30,
      source: 'ai' as const,
    }];
    expect((await send({ type: 'DEEP_SCAN_SAVE', videoId, segments: scanSegs })).ok).toBe(true);
    expect((await send({ type: 'DEEP_SCAN_CLEAR', videoId })).ok).toBe(true);
    expect((await send({ type: 'DEEP_SCAN_SAVE', videoId, segments: scanSegs })).ok).toBe(true);

    // Verify stored hash matches the latest entry before sync
    const latest = h.db.get(videoId)!;
    const stateBefore = h.local[STATE_KEY] as LibraryState;
    expect(stateBefore.newAccountVideos?.[videoId]).toBe(await fingerprint(latest));

    // First account sync runs and uploads the latest version cleanly
    const { remote, writes, runAccountSync } = makeReplica();
    const result = await runAccountSync();
    expect(result).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(writes).toEqual([videoId]);
    const uploaded = remote.get(videoId)?.entry;
    expect(uploaded).toMatchObject({
      videoId,
      watchedSec: 240,
      watchedPercent: 40,
      watchStatus: 'want',
      category: 'AI & Tech / Agents',
      tags: ['initial-tag', 'sync-fix'],
      stance: 'adopt',
      myTake: 'Apply this pattern',
      spaceId: 'dev',
      knowledgeCards: [{ id: 'card_1', title: 'Rule 1', body: 'Keep hashes aligned' }],
    });
    expect(uploaded?.aiSponsors).toHaveLength(1);
    expect(result.state.newAccountVideos?.[videoId]).toBeUndefined();
    expect(result.state.items[videoId]?.revision).toBe(1);
  });

  it('handles Trash and Restore before first sync without deadlocking on syncLock, and Delete clears newAccountVideos', async () => {
    const videoId = 'vid00000002';
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: makeMeta(videoId), timestampSec: 15, text: 'Note' });
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[videoId]).toBeTruthy();

    // Trash & Restore acquire syncLock in changeLibraryTrash; must never deadlock!
    expect((await send({ type: 'KB_TRASH', videoId })).ok).toBe(true);
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[videoId]).toBe(
      await fingerprint(h.db.get(videoId)!)
    );

    // While trashed and unsynced, sync does not upload it
    const { remote, writes, runAccountSync } = makeReplica();
    expect(await runAccountSync()).toMatchObject({ count: 0, skipped: 0, conflicts: [] });
    expect(writes).toEqual([]);

    // Restore advances hash so next sync uploads it
    expect((await send({ type: 'KB_RESTORE', videoId })).ok).toBe(true);
    expect(await runAccountSync()).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(remote.has(videoId)).toBe(true);

    // Separate video: permanent delete before first sync removes newAccountVideos entry
    const videoToDelete = 'vid00000003';
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: makeMeta(videoToDelete), timestampSec: 5, text: 'Temp' });
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[videoToDelete]).toBeTruthy();
    await send({ type: 'KB_TRASH', videoId: videoToDelete });
    expect((await send({ type: 'KB_DELETE', videoId: videoToDelete })).ok).toBe(true);
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[videoToDelete]).toBeUndefined();
  });

  it('never promotes unlinked local videos, bulk imports, or imported overwrites into account sync', async () => {
    // 1. Pre-existing unlinked local video
    const unlinkedId = 'unlinked001';
    h.db.set(unlinkedId, makeEntry(unlinkedId));

    // Edit the unlinked video through every writer path
    await send({ type: 'KB_UPDATE_WATCH_PROGRESS', videoId: unlinkedId, currentTimeSec: 90, durationSec: 600 }, true);
    await send({ type: 'KB_SET_WATCH_STATUS', videoId: unlinkedId, watchStatus: 'want' });
    await send({ type: 'KB_SET_TAGS', videoId: unlinkedId, tags: ['alpha', 'edited'] });
    await send({ type: 'KB_SET_CATEGORY', videoId: unlinkedId, category: 'Private' });
    await send({ type: 'KB_SET_STANCE', videoId: unlinkedId, stance: 'disagree', myTake: 'Local only' });
    await send({ type: 'DEEP_SCAN_SAVE', videoId: unlinkedId, segments: [{ uuid: 's1', category: 'filler', actionType: 'skip', startTime: 1, endTime: 5, source: 'ai' }] });
    await send({ type: 'KB_TRASH', videoId: unlinkedId });
    await send({ type: 'KB_RESTORE', videoId: unlinkedId });

    // 2. Bulk file/repo import + follow-up edit
    const importedId = 'imported001';
    await send({ type: 'KB_IMPORT_BULK', entries: [makeEntry(importedId)] });
    await send({ type: 'KB_SET_TAGS', videoId: importedId, tags: ['alpha', 'post-import'] });

    // 3. New account video overwritten by a bulk import before sync, then edited
    const overwrittenId = 'overwrit001';
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: makeMeta(overwrittenId), timestampSec: 12, text: 'Original' });
    const createdHash = (h.local[STATE_KEY] as LibraryState).newAccountVideos?.[overwrittenId];
    expect(createdHash).toBeTruthy();
    await send({ type: 'KB_IMPORT_BULK', entries: [makeEntry(overwrittenId, { myTake: 'From file backup' })] });
    await send({ type: 'KB_SET_CATEGORY', videoId: overwrittenId, category: 'After Import' });

    // Hash for overwrittenId must stay at the original pre-import hash (never launder the import!)
    const state = h.local[STATE_KEY] as LibraryState;
    expect(Object.keys(state.newAccountVideos ?? {})).toEqual([overwrittenId]);
    expect(state.newAccountVideos?.[overwrittenId]).toBe(createdHash);

    const { remote, writes, runAccountSync } = makeReplica();
    const res = await runAccountSync();
    expect(writes).toEqual([]);
    expect(remote.size).toBe(0);
    expect(res.skipped).toBe(1);
    expect(res.skippedReasons).toEqual([{ reason: 'hash-mismatch', videoId: overwrittenId }]);
  });

  it('never advances newAccountVideos across signed-out edits, paused mode, or account switches', async () => {
    const signedOutId = 'signout0001';
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: makeMeta(signedOutId), timestampSec: 10, text: 'Signed in' });
    const initialHash = (h.local[STATE_KEY] as LibraryState).newAccountVideos?.[signedOutId];

    // Sign out, edit while signed out, then sign back in and edit again
    delete h.session[ACCOUNT_KEY];
    await send({ type: 'KB_SET_CATEGORY', videoId: signedOutId, category: 'Offline Guest Edit' });
    h.session[ACCOUNT_KEY] = 'bearer-session-1';
    await send({ type: 'KB_SET_TAGS', videoId: signedOutId, tags: ['clip-highlight', 'after-signin'] });
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[signedOutId]).toBe(initialHash);

    // Paused accountLibrary edit
    const pausedId = 'paused00001';
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: makeMeta(pausedId), timestampSec: 10, text: 'Active' });
    const pausedInitialHash = (h.local[STATE_KEY] as LibraryState).newAccountVideos?.[pausedId];
    (h.local[STATE_KEY] as LibraryState & { enabled: boolean }).accountLibrary = 'paused';
    await send({ type: 'KB_SET_CATEGORY', videoId: pausedId, category: 'Edited while paused' });
    (h.local[STATE_KEY] as LibraryState & { enabled: boolean }).accountLibrary = 'active';
    await send({ type: 'KB_SET_TAGS', videoId: pausedId, tags: ['clip-highlight', 'after-resume'] });
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[pausedId]).toBe(pausedInitialHash);

    // Different account owner in profile
    const foreignId = 'foreign0001';
    await send({ type: 'SAVE_CLIP_HIGHLIGHT', meta: makeMeta(foreignId), timestampSec: 10, text: 'Mine' });
    const foreignInitialHash = (h.local[STATE_KEY] as LibraryState).newAccountVideos?.[foreignId];
    h.local[syncOwnerKey] = 'other-owner';
    await send({ type: 'KB_SET_CATEGORY', videoId: foreignId, category: 'Other owner edit' });
    h.local[syncOwnerKey] = OWNER;
    expect((h.local[STATE_KEY] as LibraryState).newAccountVideos?.[foreignId]).toBe(foreignInitialHash);

    const { remote, writes, runAccountSync } = makeReplica();
    const res = await runAccountSync();
    expect(writes).toEqual([]);
    expect(remote.size).toBe(0);
    expect(res.skipped).toBe(3);
  });

  it('restricts LOGS_APPEND to extension pages and sanitizes invalid videoIds', async () => {
    const ytSender = {
      id: RUNTIME_ID,
      url: 'https://www.youtube.com/watch?v=vid00000001',
      origin: 'https://www.youtube.com',
      tab: { id: 2 },
    };
    const panelSender = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
    expect(
      evaluateSenderPolicy({ type: 'LOGS_APPEND', scope: 'system', level: 'warn', message: 'test' }, ytSender, RUNTIME_ID, EXT_ORIGIN).action
    ).toBe('reject');
    expect(
      evaluateSenderPolicy({ type: 'LOGS_APPEND', scope: 'system', level: 'warn', message: 'test' }, panelSender, RUNTIME_ID, EXT_ORIGIN).action
    ).toBe('handle');

    await send({
      type: 'LOGS_APPEND',
      scope: 'system',
      level: 'warn',
      message: 'Library sync skipped 1 video: sync-413',
      videoId: 'aaaaaaaaaaa',
    });
    await send({
      type: 'LOGS_APPEND',
      scope: 'system',
      level: 'warn',
      message: 'Library sync skipped 1 video: invalid-id',
      videoId: '../bad/secret-token',
    });

    let logs: Array<{ message: string; videoId?: string }> = [];
    await vi.waitFor(async () => {
      const res = (await send({ type: 'LOGS_GET' })) as { logs: Array<{ message: string; videoId?: string }> };
      logs = res.logs;
      expect(logs).toHaveLength(2);
    });
    expect(logs[0]).toMatchObject({ message: 'Library sync skipped 1 video: invalid-id' });
    expect(logs[0]?.videoId).toBeUndefined();
    expect(logs[1]).toMatchObject({ message: 'Library sync skipped 1 video: sync-413', videoId: 'aaaaaaaaaaa' });
  });
});
