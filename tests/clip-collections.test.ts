import { describe, expect, it } from 'vitest';
import {
  CLIP_COLLECTION_LIMITS,
  addItem,
  collectionFilename,
  createCollection,
  deleteCollection,
  emptyClipCollections,
  removeItem,
  renameCollection,
  renderCollectionMarkdown,
  reorderItem,
  sanitizeClipCollections,
  type ClipCollectionsState,
  type ReduceResult,
} from '../src/shared/clip-collections';
import type { KnowledgeEntry } from '../src/shared/types';

function ok(r: ReduceResult): ClipCollectionsState {
  if (!r.ok) throw new Error(r.error);
  return r.state;
}

const VID = 'dQw4w9WgXcQ';

function withCollection(): ClipCollectionsState {
  return ok(createCollection(emptyClipCollections(), { id: 'c1', name: 'Study list', now: 1 }));
}

function withItems(count: number): ClipCollectionsState {
  let s = withCollection();
  for (let i = 0; i < count; i++) {
    s = ok(addItem(s, { collectionId: 'c1', itemId: `i${i}`, item: { videoId: VID, startSec: i * 10 }, now: 2 }));
  }
  return s;
}

describe('createCollection', () => {
  it('creates with trimmed name and timestamps, without mutating input', () => {
    const s0 = emptyClipCollections();
    const s = ok(createCollection(s0, { id: 'c1', name: '  My\nlist  ', now: 5 }));
    expect(s0.collections).toHaveLength(0);
    expect(s.collections[0]).toEqual({ id: 'c1', name: 'My list', createdAt: 5, updatedAt: 5, items: [] });
  });
  it('validates name, id and duplicates', () => {
    const s = withCollection();
    expect(createCollection(s, { id: 'c2', name: '   ', now: 1 }).ok).toBe(false);
    expect(createCollection(s, { id: 'c2', name: 42, now: 1 }).ok).toBe(false);
    expect(createCollection(s, { id: 'c2', name: 'x'.repeat(81), now: 1 }).ok).toBe(false);
    expect(createCollection(s, { id: 'bad id!', name: 'ok', now: 1 }).ok).toBe(false);
    expect(createCollection(s, { id: 'c1', name: 'dup', now: 1 }).ok).toBe(false);
  });
  it('caps the number of collections', () => {
    let s = emptyClipCollections();
    for (let i = 0; i < CLIP_COLLECTION_LIMITS.collections; i++) s = ok(createCollection(s, { id: `c${i}`, name: `n${i}`, now: 1 }));
    const r = createCollection(s, { id: 'over', name: 'over', now: 1 });
    expect(r.ok).toBe(false);
  });
});

describe('renameCollection / deleteCollection', () => {
  it('renames and bumps updatedAt', () => {
    const s = ok(renameCollection(withCollection(), { id: 'c1', name: 'Renamed', now: 9 }));
    expect(s.collections[0]!.name).toBe('Renamed');
    expect(s.collections[0]!.updatedAt).toBe(9);
    expect(s.collections[0]!.createdAt).toBe(1);
  });
  it('rename rejects unknown id and empty name', () => {
    expect(renameCollection(withCollection(), { id: 'nope', name: 'x', now: 1 }).ok).toBe(false);
    expect(renameCollection(withCollection(), { id: 'c1', name: '', now: 1 }).ok).toBe(false);
  });
  it('deletes; unknown id is an error', () => {
    expect(ok(deleteCollection(withCollection(), { id: 'c1' })).collections).toEqual([]);
    expect(deleteCollection(withCollection(), { id: 'zzz' }).ok).toBe(false);
  });
});

describe('addItem / removeItem', () => {
  it('adds a validated item', () => {
    const s = ok(
      addItem(withCollection(), {
        collectionId: 'c1',
        itemId: 'i1',
        item: { videoId: VID, startSec: 12.7, endSec: 30.2, note: ' hi\nthere ', clipId: 't:12' },
        now: 3,
      })
    );
    expect(s.collections[0]!.items).toEqual([{ id: 'i1', videoId: VID, startSec: 12, endSec: 31, note: 'hi there', clipId: 't:12' }]);
    expect(s.collections[0]!.updatedAt).toBe(3);
  });
  it('rejects invalid items', () => {
    const s = withCollection();
    const bad = [
      null,
      { videoId: '../x', startSec: 1 },
      { videoId: VID, startSec: -1 },
      { videoId: VID, startSec: Number.NaN },
      { videoId: VID, startSec: 10, endSec: 5 },
      { videoId: VID, startSec: 1, note: 5 },
      { videoId: VID, startSec: 1, note: 'x'.repeat(2000) },
    ];
    for (const item of bad) expect(addItem(s, { collectionId: 'c1', itemId: 'i', item, now: 1 }).ok).toBe(false);
    expect(addItem(s, { collectionId: 'nope', itemId: 'i', item: { videoId: VID, startSec: 1 }, now: 1 }).ok).toBe(false);
  });
  it('rejects duplicate clip and duplicate item id', () => {
    const s = withItems(1);
    expect(addItem(s, { collectionId: 'c1', itemId: 'new', item: { videoId: VID, startSec: 0 }, now: 1 }).ok).toBe(false);
    expect(addItem(s, { collectionId: 'c1', itemId: 'i0', item: { videoId: VID, startSec: 99 }, now: 1 }).ok).toBe(false);
  });
  it('caps items per collection', () => {
    const s = withItems(CLIP_COLLECTION_LIMITS.itemsPerCollection);
    const r = addItem(s, { collectionId: 'c1', itemId: 'over', item: { videoId: VID, startSec: 99999 }, now: 1 });
    expect(r.ok).toBe(false);
  });
  it('removes an item; unknown item is an error', () => {
    const s = ok(removeItem(withItems(3), { collectionId: 'c1', itemId: 'i1', now: 4 }));
    expect(s.collections[0]!.items.map((i) => i.id)).toEqual(['i0', 'i2']);
    expect(removeItem(s, { collectionId: 'c1', itemId: 'i1', now: 4 }).ok).toBe(false);
    expect(removeItem(s, { collectionId: 'x', itemId: 'i0', now: 4 }).ok).toBe(false);
  });
});

describe('reorderItem', () => {
  it('moves up and down, clamping to bounds', () => {
    const s = withItems(3);
    const ids = (st: ClipCollectionsState) => st.collections[0]!.items.map((i) => i.id);
    expect(ids(ok(reorderItem(s, { collectionId: 'c1', itemId: 'i2', toIndex: 0, now: 1 })))).toEqual(['i2', 'i0', 'i1']);
    expect(ids(ok(reorderItem(s, { collectionId: 'c1', itemId: 'i0', toIndex: 1, now: 1 })))).toEqual(['i1', 'i0', 'i2']);
    expect(ids(ok(reorderItem(s, { collectionId: 'c1', itemId: 'i0', toIndex: 99, now: 1 })))).toEqual(['i1', 'i2', 'i0']);
    expect(ids(ok(reorderItem(s, { collectionId: 'c1', itemId: 'i1', toIndex: -5, now: 1 })))).toEqual(['i1', 'i0', 'i2']);
  });
  it('same position returns the same state; invalid input rejected', () => {
    const s = withItems(2);
    const r = reorderItem(s, { collectionId: 'c1', itemId: 'i0', toIndex: 0, now: 1 });
    expect(r.ok && r.state).toBe(s);
    expect(reorderItem(s, { collectionId: 'c1', itemId: 'zz', toIndex: 0, now: 1 }).ok).toBe(false);
    expect(reorderItem(s, { collectionId: 'c1', itemId: 'i0', toIndex: 0.5, now: 1 }).ok).toBe(false);
    expect(reorderItem(s, { collectionId: 'no', itemId: 'i0', toIndex: 0, now: 1 }).ok).toBe(false);
  });
});

describe('sanitizeClipCollections', () => {
  it('drops invalid collections/items and dedupes ids', () => {
    const s = sanitizeClipCollections({
      collections: [
        { id: 'c1', name: 'A', createdAt: 1, updatedAt: 2, items: [{ id: 'i1', videoId: VID, startSec: 3 }, { id: 'i1', videoId: VID, startSec: 4 }, { id: 'i2', videoId: 'x y', startSec: 1 }] },
        { id: 'c1', name: 'Dup', items: [] },
        { id: 'c2', name: '', items: [] },
        'junk',
      ],
    });
    expect(s.collections).toHaveLength(1);
    expect(s.collections[0]!.items).toEqual([{ id: 'i1', videoId: VID, startSec: 3 }]);
    expect(sanitizeClipCollections(undefined)).toEqual(emptyClipCollections());
    expect(sanitizeClipCollections({ collections: 'x' })).toEqual(emptyClipCollections());
  });
  it('enforces caps on load', () => {
    const big = { collections: Array.from({ length: 80 }, (_, i) => ({ id: `c${i}`, name: `n${i}`, items: [] })) };
    expect(sanitizeClipCollections(big).collections).toHaveLength(CLIP_COLLECTION_LIMITS.collections);
  });
});

describe('renderCollectionMarkdown', () => {
  const entry = (o: Partial<KnowledgeEntry> = {}): KnowledgeEntry => ({
    videoId: VID,
    url: '',
    title: 'Never Gonna',
    channelName: 'Rick',
    channelUrl: '',
    durationSec: 200,
    savedAt: 1,
    updatedAt: 1,
    aiProviderUsed: 't',
    tldr: '',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [{ text: 'The chorus', timestampSec: 43 }],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...o,
  });

  it('renders numbered timestamped links with channel, clip text and note', () => {
    let s = withCollection();
    s = ok(addItem(s, { collectionId: 'c1', itemId: 'a', item: { videoId: VID, startSec: 42, endSec: 60, note: 'Great *bit*' }, now: 1 }));
    const md = renderCollectionMarkdown(s.collections[0]!, new Map([[VID, entry()]]));
    expect(md).toContain('# Study list');
    expect(md).toContain('1 clip');
    expect(md).toContain('1. [Never Gonna @ 0:42–1:00](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s)');
    expect(md).toContain('   - Channel: Rick');
    expect(md).toContain('   - Clip: The chorus');
    expect(md).toContain('   - Note: Great \\*bit\\*');
  });

  it('keeps the link and marks clips whose video was deleted or trashed', () => {
    let s = withCollection();
    s = ok(addItem(s, { collectionId: 'c1', itemId: 'a', item: { videoId: VID, startSec: 5 }, now: 1 }));
    s = ok(addItem(s, { collectionId: 'c1', itemId: 'b', item: { videoId: 'aaaaaaaaaaa', startSec: 7 }, now: 1 }));
    const md = renderCollectionMarkdown(s.collections[0]!, { aaaaaaaaaaa: entry({ videoId: 'aaaaaaaaaaa', trashedAt: 3 }) });
    expect(md).toContain('1. [YouTube video dQw4w9WgXcQ @ 0:05](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s) _(no longer in Library)_');
    expect(md).toContain('2. [Never Gonna @ 0:07](https://www.youtube.com/watch?v=aaaaaaaaaaa&t=7s) _(no longer in Library)_');
    expect(md).not.toContain('Channel:');
  });

  it('escapes injected titles and notes', () => {
    let s = ok(createCollection(emptyClipCollections(), { id: 'c1', name: '# [x](javascript:alert(1))', now: 1 }));
    s = ok(addItem(s, { collectionId: 'c1', itemId: 'a', item: { videoId: VID, startSec: 1, note: '<script>x</script> https://evil.example' }, now: 1 }));
    const md = renderCollectionMarkdown(s.collections[0]!, new Map([[VID, entry({ title: '](https://evil.example)' })]]));
    expect(md.split('\n')[0]).toBe('# \\# \\[x\\]\\(javascript:alert\\(1\\)\\)');
    expect(md).not.toMatch(/(^|[^\\])<script/);
    expect(md).not.toMatch(/\]\(https:\/\/evil/);
    expect(md).not.toContain('https://evil');
  });

  it('filename slug', () => {
    expect(collectionFilename({ id: 'c1', name: 'My  Study List!', createdAt: 0, updatedAt: 0, items: [] })).toBe('clips-my-study-list.md');
    expect(collectionFilename({ id: 'c1', name: '***', createdAt: 0, updatedAt: 0, items: [] })).toBe('clips-c1.md');
  });
});
