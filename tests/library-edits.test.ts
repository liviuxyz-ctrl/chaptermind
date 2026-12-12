import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPACES_STORAGE_KEY } from '../src/shared/spaces';
import type { KnowledgeEntry } from '../src/shared/types';
import { libraryHandlers as handlers } from '../src/background/handlers/library';

const entries = new Map<string, Partial<KnowledgeEntry>>();
const persist = vi.fn(async (entry: KnowledgeEntry) => {
  entries.set(entry.videoId, structuredClone(entry));
});

vi.mock('../src/shared/kb-storage', async (original) => ({
  ...await original<typeof import('../src/shared/kb-storage')>(),
  commitImport: async (before: Map<string, KnowledgeEntry>, writes: KnowledgeEntry[]) => {
    for (const [id, row] of before) expect(entries.get(id)).toEqual(row);
    for (const row of writes) await persist(row);
  },
  getAllEntries: async () => structuredClone([...entries.values()]),
  getEntry: async (id: string) => structuredClone(entries.get(id) ?? null),
  putEntry: (entry: KnowledgeEntry) => persist(entry),
}));
vi.mock('../src/background/services/entry-version', () => ({ versionForEntry: async () => 'reviewed' }));
vi.mock('../src/background/services/kb-sync', () => ({
  commitLibraryWrite: (write: () => Promise<void>) => write(),
  kbSync: { saveEntries: (_writes: KnowledgeEntry[], _settings: unknown, commit: () => Promise<void>) => commit() },
  saveEntry: (entry: KnowledgeEntry) => persist(entry),
  removeEntry: async (id: string) => { await Promise.resolve(); entries.delete(id); },
}));
vi.mock('../src/background/services/settings-store', () => ({ loadSettings: async () => ({}) }));
vi.mock('../src/background/services/logs', () => ({ addActivityLog: () => {} }));
vi.mock('../src/background/services/github', () => ({ maybeAutoPushGithub: async () => {} }));
vi.mock('../src/background/services/queue', () => ({ broadcastQueueUpdated: async () => {} }));

const videoId = 'sampleA';
const card = (id: string) => handlers.KB_SAVE_CARD({
  type: 'KB_SAVE_CARD', videoId, card: { id, kind: 't1', title: id, body: 'Example' },
});
const note = () => handlers.KB_SET_STANCE({ type: 'KB_SET_STANCE', videoId, myTake: 'Keep this' });
const category = (id = videoId) => handlers.KB_SET_CATEGORY({
  type: 'KB_SET_CATEGORY', videoId: id, category: 'Research',
});

describe('concurrent Chrome Library edits', () => {
  beforeEach(() => {
    entries.clear();
    for (const id of [videoId, 'sampleB']) entries.set(id, { videoId: id, title: 'Unchanged' });
    persist.mockClear();
  });

  const editTag = (action: 'add' | 'remove', tag: string) =>
    handlers.KB_EDIT_TAG({ type: 'KB_EDIT_TAG', videoId, action, tag });

  it.each([
    { tags: ['c++', 'c#', 'c'], remove: 'c++', remaining: ['c#', 'c'] },
    { tags: ['c#', 'c'], remove: 'c++', remaining: ['c#', 'c'] },
    { tags: ['東京', 'rust'], remove: '東京', remaining: ['rust'] },
    { tags: ['AI', 'ai'], remove: 'AI', remaining: ['ai'] },
  ])('removes only the clicked tag $remove from $tags, including stale clicks', async ({ tags, remove, remaining }) => {
    entries.set(videoId, { videoId, tags });
    expect((await editTag('remove', remove)).ok).toBe(true);
    expect(entries.get(videoId)?.tags).toEqual(remaining);
    expect(persist).toHaveBeenCalledTimes(tags.includes(remove) ? 1 : 0);
  });

  const removeEverywhere = (tag: string, expectedVideoIds: string[]) =>
    handlers.KB_DELETE_TAG_GLOBAL({ type: 'KB_DELETE_TAG_GLOBAL', tag, expectedVideoIds });

  it.each([
    { name: 'added', actual: [videoId, 'sampleB'], expected: [videoId] },
    { name: 'removed', actual: [videoId], expected: [videoId, 'sampleB'] },
    { name: 'swapped', actual: ['sampleB'], expected: [videoId] },
    { name: 'duplicate', actual: [videoId, 'sampleB'], expected: [videoId, videoId] },
    { name: 'empty', actual: [videoId], expected: [] },
  ])('refuses a $name global tag selection without any writes', async ({ actual, expected }) => {
    for (const id of actual) entries.set(id, { videoId: id, tags: ['review'] });
    expect(await removeEverywhere('review', expected)).toMatchObject({ ok: false, updatedCount: 0 });
    expect(persist).not.toHaveBeenCalled();
  });

  it('checks membership after a concurrent addition finishes under the edit lock', async () => {
    entries.set('sampleB', { videoId: 'sampleB', tags: ['review'] });
    let started!: () => void;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { started = resolve; });
    persist.mockImplementationOnce(async row => {
      started();
      await pending;
      entries.set(row.videoId, row);
    });
    const add = editTag('add', 'review');
    await writing;
    const remove = removeEverywhere('review', ['sampleB']);
    release();
    expect((await add).ok).toBe(true);
    expect(await remove).toMatchObject({ ok: false, updatedCount: 0 });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(entries.get('sampleB')?.tags).toEqual(['review']);
  });

  it('removes a literal all beyond fourteen labels and leaves Trash unchanged', async () => {
    const tags = Array.from({ length: 15 }, (_, i) => 'a' + i);
    entries.set(videoId, { videoId, tags: [...tags, 'all', 'ALL'], myTake: 'Keep me' });
    entries.set('sampleB', { videoId: 'sampleB', tags: ['all'], trashedAt: 123 });
    expect(await removeEverywhere('all', [videoId])).toEqual({ ok: true, updatedCount: 1 });
    expect(entries.get(videoId)).toMatchObject({ tags: [...tags, 'ALL'], myTake: 'Keep me' });
    expect(entries.get('sampleB')?.tags).toEqual(['all']);
  });

  it('deletes only the selected literal tag globally and tolerates a stale per-video removal', async () => {
    entries.set(videoId, { videoId, tags: ['c++', 'c#', '東京'] });
    entries.set('sampleB', { videoId: 'sampleB', tags: ['c#', '東京'] });
    expect((await removeEverywhere('c++', [videoId])).updatedCount).toBe(1);
    expect((await editTag('remove', 'c++')).ok).toBe(true);
    expect((await removeEverywhere('c++', [videoId])).updatedCount).toBe(0);
    expect((await removeEverywhere('東京', ['sampleB', videoId])).updatedCount).toBe(2);
    for (const entry of entries.values()) expect(entry.tags).toEqual(['c#']);
    expect(persist).toHaveBeenCalledTimes(3);
  });

  it.each(['C++', 'C#', 'c++', 'c#', 'c東京'])('allows c alongside a distinct stored %s', async label => {
    entries.set(videoId, { videoId, tags: [label] });
    expect((await editTag('add', 'c')).ok).toBe(true);
    expect(entries.get(videoId)?.tags).toEqual([label, 'c']);
    expect((await editTag('remove', label)).ok).toBe(true);
    expect(entries.get(videoId)?.tags).toEqual(['c']);
  });

  it('keeps new programming language and Unicode tags distinct even across stale panels', async () => {
    const edits = await Promise.all(['C', '#C++', 'C#', '東京', 'c++', ' C# '].map(tag => editTag('add', tag)));
    expect(edits.every(r => r.ok)).toBe(true);
    expect(entries.get(videoId)?.tags).toEqual(['c', 'c++', 'c#', '東京']);
    expect(persist).toHaveBeenCalledTimes(4);
  });

  it.each(['', '###', 'too/ambiguous', 'x'.repeat(41)])('refuses invalid additions instead of silently rewriting %s', async tag => {
    expect((await editTag('add', tag)).ok).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });

  it('rejects invalid tag replacements as a unit and keeps language names distinct', async () => {
    const replace = (tags: string[]) => handlers.KB_SET_TAGS({ type: 'KB_SET_TAGS', videoId, tags });
    expect((await replace(['C++', 'c#', 'C', '東京'])).ok).toBe(true);
    expect((await replace(['good', 'bad/label'])).ok).toBe(false);
    expect((await replace(Array.from({ length: 21 }, (_, i) => 't' + i))).ok).toBe(false);
    expect(entries.get(videoId)?.tags).toEqual(['c++', 'c#', 'c', '東京']);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('merges tag edits from stale panels without dropping a concurrent note or reviving removed tags', async () => {
    entries.set(videoId, { videoId, tags: ['old', 'keep'] });
    const results = await Promise.all([
      editTag('add', '#New Tag'), editTag('remove', 'old'), note(), editTag('add', 'another'),
    ]);
    expect(results.every(r => r.ok)).toBe(true);
    expect(entries.get(videoId)).toMatchObject({
      tags: ['keep', 'new-tag', 'another'], tagsOrigin: 'viewer', myTake: 'Keep this',
    });
    expect((await editTag('add', 'NEW TAG')).ok).toBe(true);
    expect((await editTag('remove', 'old')).ok).toBe(true);
    expect(persist).toHaveBeenCalledTimes(4);
  });

  it('checks the tag limit on the latest entry and permits retry after removal', async () => {
    const tags = Array.from({ length: 19 }, (_, i) => 'tag' + i);
    entries.set(videoId, { videoId, tags });
    const [first, second] = await Promise.all([editTag('add', 'last'), editTag('add', 'extra')]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: expect.stringContaining('20 tags') });
    expect(entries.get(videoId)?.tags).toEqual([...tags, 'last']);
    expect((await editTag('remove', 'last')).ok).toBe(true);
    expect((await editTag('add', 'extra')).ok).toBe(true);
    expect(entries.get(videoId)?.tags).toEqual([...tags, 'extra']);
  });

  it('records an intentional empty list and refuses a late edit to a trashed or missing video', async () => {
    entries.set(videoId, { videoId, tags: ['only'] });
    expect((await editTag('remove', 'only')).ok).toBe(true);
    expect(entries.get(videoId)).toMatchObject({ tags: [], tagsOrigin: 'viewer' });
    entries.set(videoId, { videoId, tags: [], trashedAt: 123 });
    expect((await editTag('add', 'late')).ok).toBe(false);
    entries.delete(videoId);
    expect((await editTag('add', 'late')).ok).toBe(false);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('keeps both cards, a note, a category and watch status from separate messages', async () => {
    const results = await Promise.all([
      category(), note(), card('one'), card('two'),
      handlers.KB_SET_WATCH_STATUS({ type: 'KB_SET_WATCH_STATUS', videoId, watchStatus: 'watched' }),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(entries.get(videoId)).toMatchObject({
      title: 'Unchanged', myTake: 'Keep this', category: 'Research', watchStatus: 'watched',
      knowledgeCards: [{ id: 'two' }, { id: 'one' }],
    });
  });

  it('releases the video on a failed commit and never reports that write as successful', async () => {
    persist.mockRejectedValueOnce(new Error('quota'));
    const [failed, saved] = await Promise.allSettled([note(), category()]);
    expect(failed).toMatchObject({ status: 'rejected', reason: new Error('quota') });
    expect(saved).toMatchObject({ status: 'fulfilled', value: { ok: true } });
    expect(entries.get(videoId)).toMatchObject({ videoId, title: 'Unchanged', category: 'Research' });
    expect(entries.get(videoId)?.myTake).toBeUndefined();
  });

  it('lets an unrelated video finish while one write is blocked, then reads the committed note', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    persist.mockImplementationOnce(async entry => {
      await pending;
      entries.set(entry.videoId, entry);
    });
    const first = note();
    const second = card('later');
    try {
      await category('sampleB');
      expect(entries.get('sampleB')?.category).toBe('Research');
      expect(entries.get(videoId)?.knowledgeCards).toBeUndefined();
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(entries.get(videoId)).toMatchObject({ myTake: 'Keep this', knowledgeCards: [{ id: 'later' }] });
  });

  it('cannot resurrect a deleted entry from an overlapping card save', async () => {
    entries.set(videoId, { videoId, trashedAt: Date.now() });
    const [deleted, saved] = await Promise.all([
      handlers.KB_DELETE({ type: 'KB_DELETE', videoId, trashVersion: 'reviewed' }), card('late'),
    ]);
    expect(deleted.ok).toBe(true);
    expect(saved.ok).toBe(false);
    expect(entries.has(videoId)).toBe(false);
  });

  it('clears only the note and preserves a newer stance', async () => {
    await note();
    await handlers.KB_SET_STANCE({ type: 'KB_SET_STANCE', videoId, stance: 'caveat' });
    expect(entries.get(videoId)?.myTake).toBe('Keep this');
    const result = await handlers.KB_SET_STANCE({
      type: 'KB_SET_STANCE', videoId, expectedMyTake: 'Keep this', myTake: '',
    });
    expect(result.ok).toBe(true);
    expect(entries.get(videoId)?.myTake).toBeUndefined();
    expect(entries.get(videoId)?.stance).toBe('caveat');
  });

  it('rejects stale drafts and overlong notes without changing the saved text', async () => {
    const save = (myTake: string, expectedMyTake: string) => handlers.KB_SET_STANCE({
      type: 'KB_SET_STANCE', videoId, myTake, expectedMyTake,
    });
    const text = 'n'.repeat(600);
    const [first, stale] = await Promise.all([save(text, ''), save('older tab', '')]);
    expect(first.ok).toBe(true);
    expect(stale.ok).toBe(false);
    expect((await save(text + 'x', text)).ok).toBe(false);
    expect(entries.get(videoId)?.myTake).toBe(text);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it.each(['category', 'tag'])('serializes bulk %s updates with a note on the same video', async kind => {
    entries.set(videoId, { videoId, tags: ['old', 'keep'] });
    let started!: () => void;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { started = resolve; });
    persist.mockImplementationOnce(async entry => {
      started();
      await pending;
      entries.set(entry.videoId, entry);
    });
    const bulk = kind === 'category'
      ? handlers.KB_BULK_SET_CATEGORY({ type: 'KB_BULK_SET_CATEGORY', videoIds: [videoId, 'missing'], category: 'Work' })
      : removeEverywhere('old', [videoId]);
    await writing;
    const saved = note();
    const other = category('sampleB');
    try {
      // Only a global tag selection needs the exclusive Library gate.
      if (kind === 'category') await other;
    } finally {
      release();
    }
    expect((await other).ok).toBe(true);
    expect(await bulk).toMatchObject({ ok: true, updatedCount: 1 });
    expect((await saved).ok).toBe(true);
    const fields = kind === 'category' ? { category: 'Work' } : { tags: ['keep'], tagsOrigin: 'viewer' };
    expect(entries.get(videoId)).toMatchObject({ ...fields, myTake: 'Keep this' });
  });
});

describe('Space assignments from a rendered Library', () => {
  const move = (spaceId: string, expectedSpaceId: string | null = 'removed') =>
    handlers.KB_SET_SPACE({ type: 'KB_SET_SPACE', videoId, spaceId, expectedSpaceId });
  const directory = vi.fn();
  beforeEach(() => {
    entries.clear();
    entries.set(videoId, { videoId, spaceId: 'removed', myTake: 'Keep me' });
    persist.mockClear();
    directory.mockReset().mockResolvedValue({});
    vi.stubGlobal('chrome', { storage: { local: { get: directory } } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['removed', 'all', '', ' dev ', 'dev'.padEnd(60)])('rejects an invalid destination %j without writing', async id => {
    expect((await move(id)).ok).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });

  it('uses the stored directory and never falls back from a broken or changed one', async () => {
    const dev = { id: 'dev', name: 'Development' };
    for (const raw of [[], null, [null], [{ ...dev, id: ' dev ' }], [dev, dev], [{ id: 'finance', name: 'Finance' }]]) {
      directory.mockResolvedValueOnce({ [SPACES_STORAGE_KEY]: raw });
      expect((await move('dev')).ok).toBe(false);
    }
    directory.mockRejectedValueOnce(new Error('offline'));
    await expect(move('dev')).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
  });

  it('recovers an orphan only on explicit selection and rejects a stale second editor', async () => {
    expect((await move('dev')).ok).toBe(true);
    expect((await move('finance')).ok).toBe(false);
    expect(entries.get(videoId)).toMatchObject({ spaceId: 'dev', myTake: 'Keep me' });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('accepts a normalized recovery precondition without serializing an invalid object', async () => {
    entries.set(videoId, { videoId, spaceId: { stale: true } as unknown as string, myTake: 'Preserved' });
    expect((await move('finance', 'dev')).ok).toBe(false);
    expect((await move('dev', null)).ok).toBe(true);
    expect(entries.get(videoId)).toMatchObject({ spaceId: 'dev', myTake: 'Preserved' });
    expect((await move('finance', null)).ok).toBe(false);
  });

  it('allows explicit assignment from legacy entries and protects trashed videos', async () => {
    entries.set(videoId, { videoId, category: 'Stocks' });
    expect((await move('dev', null)).ok).toBe(true);
    entries.set(videoId, { ...entries.get(videoId), trashedAt: 123 });
    expect((await move('finance', 'dev')).ok).toBe(false);
    expect(persist).toHaveBeenCalledTimes(1);
  });
});
