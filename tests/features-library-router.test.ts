/**
 * F3 digest and F5 clip collections through the real service-worker router (src/background/index.ts),
 * with a mocked chrome.* and an in-memory Library (same harness as background-router.test.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { CLIP_COLLECTIONS_STORAGE_KEY } from '../src/shared/clip-collections';
import { resolveDigestPeriod } from '../src/shared/digest';

const RUNTIME_ID = 'cmtestextensionid';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const h = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  local: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  broadcasts: [] as Array<Record<string, unknown>>,
  fetch: vi.fn(async (..._args: unknown[]) => new Response('not found', { status: 404 })),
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

type Listener = (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
let listener: Listener;

function makeStorageArea(store: Record<string, unknown>) {
  return {
    // Yield between read and write so unserialised read-modify-write would lose updates.
    get: async (key: string) => {
      await new Promise((r) => setTimeout(r, 0));
      return key in store ? { [key]: structuredClone(store[key]) } : {};
    },
    set: async (items: Record<string, unknown>) => {
      await new Promise((r) => setTimeout(r, 0));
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
      sendMessage: async (m: Record<string, unknown>) => {
        h.broadcasts.push(m);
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
      create: async () => ({ id: 1 }),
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = Record<string, any>;
function send(msg: Record<string, unknown>, sender: unknown = panel): Promise<Reply> {
  return new Promise((resolve) => {
    const asyncReply = listener(msg, sender, (r) => resolve(r as Reply));
    if (!asyncReply) setTimeout(() => resolve({ __noReply: true }), 0);
  });
}

function makeEntry(o: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'dQw4w9WgXcQ',
    url: '',
    title: 'Sample Video',
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 300,
    savedAt: Date.now(),
    updatedAt: Date.now(),
    aiProviderUsed: 'test',
    tldr: 'Summary',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [{ text: 'Key point', timestampSec: 30 }],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...o,
  };
}

beforeEach(() => {
  h.db.clear();
  for (const k of Object.keys(h.local)) delete h.local[k];
  for (const k of Object.keys(h.session)) delete h.session[k];
  h.broadcasts.length = 0;
});

const ALL_TYPES = [
  'DIGEST_BUILD',
  'CLIP_COLLECTIONS_GET',
  'CLIP_COLLECTION_SAVE',
  'CLIP_COLLECTION_DELETE',
  'CLIP_COLLECTION_ITEM_ADD',
  'CLIP_COLLECTION_ITEM_REMOVE',
  'CLIP_COLLECTION_REORDER',
  'CLIP_COLLECTION_EXPORT',
];

describe('sender policy', () => {
  it.each(ALL_TYPES)('%s is rejected from a YouTube content script', async (type) => {
    const r = await send({ type, name: 'x', id: 'c1' }, youtubeTab);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not allowed/);
    expect(h.local[CLIP_COLLECTIONS_STORAGE_KEY]).toBeUndefined();
  });

  it('CLIP_COLLECTIONS_UPDATED is a broadcast the worker ignores', async () => {
    const r = await send({ type: 'CLIP_COLLECTIONS_UPDATED', collections: [] });
    expect(r.__noReply).toBe(true);
  });
});

describe('DIGEST_BUILD', () => {
  it('builds this week by default with markdown and excludes trashed / older saves', async () => {
    h.db.set('dQw4w9WgXcQ', makeEntry({ category: 'Learning' }));
    h.db.set('aaaaaaaaaaa', makeEntry({ videoId: 'aaaaaaaaaaa', title: 'Trashed', trashedAt: Date.now() }));
    h.db.set('bbbbbbbbbbb', makeEntry({ videoId: 'bbbbbbbbbbb', title: 'Old', savedAt: Date.now() - 40 * 86_400_000 }));
    const r = await send({ type: 'DIGEST_BUILD' });
    expect(r.ok).toBe(true);
    expect(r.digest.period.preset).toBe('this_week');
    expect(r.digest.totals.videos).toBe(1);
    expect(r.digest.groups[0].category).toBe('Learning');
    expect(r.markdown).toContain('[Sample Video](https://www.youtube.com/watch?v=dQw4w9WgXcQ)');
    expect(r.markdown).toContain('[0:30](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s) Key point');
    expect(r.filename).toMatch(/^chaptermind-digest-\d{4}-\d{2}-\d{2}\.md$/);
    expect(r.markdown).not.toContain('Trashed');
  });

  it('honours presets and week start', async () => {
    const r = await send({ type: 'DIGEST_BUILD', preset: 'last_week', weekStartsOn: 0 });
    const expected = resolveDigestPeriod('last_week', Date.now(), 0);
    expect(r.digest.period.from).toBe(expected.from);
    expect(r.digest.period.to).toBe(expected.to);
    const r30 = await send({ type: 'DIGEST_BUILD', preset: 'last_30_days' });
    expect(r30.digest.period.preset).toBe('last_30_days');
  });

  it('accepts an explicit range and rejects invalid ones', async () => {
    h.db.set('dQw4w9WgXcQ', makeEntry({ savedAt: 5_000 }));
    const r = await send({ type: 'DIGEST_BUILD', from: 1_000, to: 10_000 });
    expect(r.ok).toBe(true);
    expect(r.digest.totals.videos).toBe(1);
    expect((await send({ type: 'DIGEST_BUILD', from: 10, to: 5 })).ok).toBe(false);
    expect((await send({ type: 'DIGEST_BUILD', from: 0, to: 1e15 })).ok).toBe(false);
    expect((await send({ type: 'DIGEST_BUILD', preset: 'forever' })).ok).toBe(false);
  });
});

describe('clip collections', () => {
  async function create(name = 'Study'): Promise<string> {
    const r = await send({ type: 'CLIP_COLLECTION_SAVE', name });
    expect(r.ok).toBe(true);
    return r.collection.id as string;
  }

  it('create, rename, get, delete with broadcasts', async () => {
    const id = await create();
    expect(h.broadcasts.at(-1)).toMatchObject({ type: 'CLIP_COLLECTIONS_UPDATED' });
    const renamed = await send({ type: 'CLIP_COLLECTION_SAVE', id, name: 'Renamed' });
    expect(renamed.collection.name).toBe('Renamed');
    const got = await send({ type: 'CLIP_COLLECTIONS_GET' });
    expect(got.collections.map((c: Reply) => c.name)).toEqual(['Renamed']);
    const del = await send({ type: 'CLIP_COLLECTION_DELETE', id });
    expect(del.ok).toBe(true);
    expect(del.collections).toEqual([]);
    expect(h.broadcasts.filter((b) => b.type === 'CLIP_COLLECTIONS_UPDATED')).toHaveLength(3);
  });

  it('validation errors do not write or broadcast', async () => {
    const r = await send({ type: 'CLIP_COLLECTION_SAVE', name: '   ' });
    expect(r.ok).toBe(false);
    expect((await send({ type: 'CLIP_COLLECTION_SAVE', id: 'missing', name: 'x' })).ok).toBe(false);
    expect((await send({ type: 'CLIP_COLLECTION_DELETE', id: 'missing' })).ok).toBe(false);
    expect(h.local[CLIP_COLLECTIONS_STORAGE_KEY]).toBeUndefined();
    expect(h.broadcasts).toHaveLength(0);
  });

  it('add, reorder, remove items and export markdown', async () => {
    const id = await create('Team notes');
    h.db.set('dQw4w9WgXcQ', makeEntry());
    const a = await send({ type: 'CLIP_COLLECTION_ITEM_ADD', collectionId: id, item: { videoId: 'dQw4w9WgXcQ', startSec: 30, note: 'Watch this' } });
    const b = await send({ type: 'CLIP_COLLECTION_ITEM_ADD', collectionId: id, item: { videoId: 'zzzzzzzzzzz', startSec: 5 } });
    expect(a.ok && b.ok).toBe(true);
    const items = b.collection.items as Reply[];
    expect(items).toHaveLength(2);
    const re = await send({ type: 'CLIP_COLLECTION_REORDER', collectionId: id, itemId: items[1]!.id, toIndex: 0 });
    expect(re.collection.items.map((i: Reply) => i.videoId)).toEqual(['zzzzzzzzzzz', 'dQw4w9WgXcQ']);
    const ex = await send({ type: 'CLIP_COLLECTION_EXPORT', id });
    expect(ex.ok).toBe(true);
    expect(ex.filename).toBe('clips-team-notes.md');
    expect(ex.markdown).toContain('1. [YouTube video zzzzzzzzzzz @ 0:05](https://www.youtube.com/watch?v=zzzzzzzzzzz&t=5s) _(no longer in Library)_');
    expect(ex.markdown).toContain('2. [Sample Video @ 0:30](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s)');
    expect(ex.markdown).toContain('   - Note: Watch this');
    const rm = await send({ type: 'CLIP_COLLECTION_ITEM_REMOVE', collectionId: id, itemId: items[0]!.id });
    expect(rm.collection.items).toHaveLength(1);
    expect((await send({ type: 'CLIP_COLLECTION_EXPORT', id: 'nope' })).ok).toBe(false);
    expect((await send({ type: 'CLIP_COLLECTION_ITEM_ADD', collectionId: id, item: { videoId: 'bad id', startSec: 1 } })).ok).toBe(false);
  });

  it('concurrent edits are serialised and none are lost', async () => {
    const id = await create();
    const adds = Array.from({ length: 12 }, (_, i) =>
      send({ type: 'CLIP_COLLECTION_ITEM_ADD', collectionId: id, item: { videoId: 'dQw4w9WgXcQ', startSec: i * 10 } })
    );
    const creates = Array.from({ length: 4 }, (_, i) => send({ type: 'CLIP_COLLECTION_SAVE', name: `List ${i}` }));
    const results = await Promise.all([...adds, ...creates]);
    expect(results.every((r) => r.ok)).toBe(true);
    const got = await send({ type: 'CLIP_COLLECTIONS_GET' });
    expect(got.collections).toHaveLength(5);
    expect(got.collections[0].items).toHaveLength(12);
  });

  it('ignores corrupt stored data', async () => {
    h.local[CLIP_COLLECTIONS_STORAGE_KEY] = { collections: [{ id: 'bad id', name: 'x' }, 'junk'] };
    const got = await send({ type: 'CLIP_COLLECTIONS_GET' });
    expect(got).toEqual({ ok: true, collections: [] });
  });
});
