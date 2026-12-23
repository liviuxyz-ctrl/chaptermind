import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { searchKnowledgeBase } from '../src/shared/kb-storage';
import { mergeMoment, syncVideos, type Decision, type LibraryState } from '../src/sidepanel/library-sync';

const store = vi.hoisted(() => new Map<string, KnowledgeEntry>());
vi.mock('../src/shared/kb-storage', async importOriginal => ({
  ...await importOriginal<typeof import('../src/shared/kb-storage')>(),
  getAllEntries: async () => structuredClone([...store.values()]),
  putSyncedEntry: async (entry: KnowledgeEntry, original: KnowledgeEntry | undefined, check: () => void) => {
    check();
    if (JSON.stringify(original) !== JSON.stringify(store.get(entry.videoId))) throw new Error('conflict');
    store.set(entry.videoId, structuredClone(entry));
  },
}));

const video = 'aaaaaaaaaaa';
const other = 'bbbbbbbbbbb';
const moment = { id: 'm1', videoId: video, createdAt: 1234, seconds: 0, note: 'Opening', spaceId: 'ideas' };
type Moment = Parameters<typeof mergeMoment>[1];
const chapter = { title: 'Neural networks', startTime: 53, endTime: 76, id: 'ai-0', source: 'ai' as const };
const phone = {
  summary: 'Phone summary', language: 'ro', chapters: [chapter],
  lines: [{ startSec: 65, durationSec: 4, text: 'Weights', translation: 'Ponderi' }],
};
function entry(id = video): KnowledgeEntry {
  return {
    ...mergeMoment(undefined, { ...moment, videoId: id }), title: 'Course', channelName: 'Lecture series',
    tldr: 'Introduction', durationSec: 300, keyTakeaways: [],
    cleanedTranscript: [{ startSec: 4, durationSec: 2, text: 'Welcome' }],
  };
}

function replica(moments: Moment[] = []) {
  const remote = new Map<string, { revision: number; entry: KnowledgeEntry }>();
  const writes: string[] = [];
  const reads: string[] = [];
  const fail = new Map<string, number>();
  const state: LibraryState = { items: {} };
  const refresh = vi.fn(async () => {});
  const persist = vi.fn(async () => {});
  const check = vi.fn(async () => {});
  const call = Object.assign(async (op: string, values: object = {}) => {
    const row = values as { after: string; video: string; entry: KnowledgeEntry; revision: number };
    if (op === 'index') return { items: [...remote.keys()].sort().filter(id => id > row.after).slice(0, 200)
      .map(id => ({ video: id, revision: remote.get(id)!.revision, channelName: 'Channel', title: 'Title' })) };
    if (op === 'moments') return { items: moments.filter(m => m.id > row.after).slice(0, 100) };
    if (op === 'read') {
      reads.push(row.video);
      return structuredClone(remote.get(row.video)!);
    }
    if (op !== 'write') throw new Error('unexpected operation');
    if (fail.has(row.video)) throw new Error('Sync ' + fail.get(row.video));
    if ((remote.get(row.video)?.revision ?? 0) !== row.revision) throw new Error('Sync 409');
    const revision = row.revision + 1;
    writes.push(row.video);
    remote.set(row.video, { revision, entry: structuredClone(row.entry) });
    return { revision };
  }, { check });
  const sync = (decision?: Decision) => syncVideos(call, state, () => {}, persist, refresh, decision);
  return { sync, remote, writes, reads, fail, state, refresh, persist, check };
}

beforeEach(() => {
  store.clear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ title: 'Lecture', author_name: 'Lecturer' })));
});
afterEach(() => vi.unstubAllGlobals());

describe('account Library', () => {
  it('hydrates a bookmark-only video, keeps second zero and does not upload the same save twice', async () => {
    const { sync, remote, writes, reads, refresh } = replica([moment]);
    expect(await sync()).toMatchObject({ count: 1, skipped: 0 });
    const saved = store.get(video)!;
    expect(saved).toMatchObject({ title: 'Lecture', channelName: 'Lecturer', spaceId: 'ideas',
      savedAt: moment.createdAt, updatedAt: moment.createdAt, keyTakeaways: [{ text: 'Opening', timestampSec: 0 }] });
    expect(saved).toEqual(remote.get(video)!.entry);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
    await sync();
    expect(writes).toEqual([video]);
    expect(reads).toEqual([]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('merges moments, sends browser edits, then brings back analysis, chapters and translated timestamps', async () => {
    const moments = [moment, { ...moment, id: 'm2', createdAt: 1300, note: 'Review', seconds: 42 }];
    const { sync, remote, reads, writes } = replica(moments);
    store.set(video, entry());
    await sync();
    store.get(video)!.tags.push('review');
    await sync();
    const saved = remote.get(video)!;
    expect(saved.entry.tags).toEqual(['review']);
    expect(saved.entry.updatedAt).toBe(1300);
    expect(saved.entry.keyTakeaways.map(k => k.timestampSec)).toEqual([0, 42]);
    saved.entry.phoneAnalysis = phone;
    saved.revision++;
    await sync();
    const pulled = store.get(video)!;
    expect(pulled.phoneAnalysis).toEqual(phone);
    expect(pulled.cleanedTranscript).toEqual(entry().cleanedTranscript);
    expect(searchKnowledgeBase([pulled], 'ponderi')[0]).toMatchObject({ bestTimestampSec: 65, matchSnippet: 'Ponderi' });
    expect(searchKnowledgeBase([pulled], 'neural networks')[0]?.bestTimestampSec).toBe(53);
    expect(searchKnowledgeBase([pulled], 'lecture series')).toHaveLength(1);
    await sync();
    expect(reads).toEqual([video]);
    expect(writes).toEqual([video, video]);
  });

  it('retains the rich entry in either direction when the other side only created a bookmark', async () => {
    const full = { ...entry(), phoneAnalysis: phone, tags: ['learning'] };
    const bookmark = mergeMoment(undefined, moment);
    for (const local of [full, bookmark]) {
      const { sync, remote } = replica([moment]);
      store.set(video, local);
      remote.set(video, { revision: 1, entry: local === full ? bookmark : full });
      expect((await sync()).conflicts).toEqual([]);
      expect(store.get(video)).toMatchObject({ ...full, keyTakeaways: bookmark.keyTakeaways });
      expect(remote.get(video)!.entry).toEqual(store.get(video));
    }
  });

  it('keeps an existing video title and channel if Android has only the ID', async () => {
    const { sync, remote } = replica();
    store.set(video, entry());
    await sync();
    remote.set(video, { revision: 2, entry: { ...entry(), title: video, channelName: '', phoneAnalysis: phone } });
    await sync();
    expect(store.get(video)).toMatchObject({ title: 'Course', channelName: 'Lecture series', phoneAnalysis: phone });
    expect(fetch).not.toHaveBeenCalled();
    expect(remote.get(video)?.entry.title).toBe('Course');
  });

  it('does not silently replace divergent edits or let a stale decision overwrite a new revision', async () => {
    const { sync, remote } = replica();
    store.set(video, { ...entry(), myTake: 'From browser' });
    store.set(other, entry(other));
    remote.set(video, { revision: 2, entry: { ...entry(), myTake: 'From phone' } });
    const first = await sync();
    expect(first.conflicts).toHaveLength(1);
    expect(remote.get(other)?.entry).toEqual(entry(other));
    remote.get(video)!.revision++;
    const second = await sync({ ...first.conflicts[0]!, keep: 'local' });
    expect(second.conflicts).toHaveLength(1);
    expect(remote.get(video)?.entry.myTake).toBe('From phone');
    expect(store.get(video)?.myTake).toBe('From browser');
    expect((await sync({ ...second.conflicts[0]!, keep: 'remote' })).conflicts).toEqual([]);
    expect(store.get(video)?.myTake).toBe('From phone');
  });

  it('preserves transient edits made during an incoming update', async () => {
    const { sync, remote, check } = replica();
    store.set(video, entry());
    await sync();
    remote.set(video, { revision: 2, entry: { ...entry(), myTake: 'From phone' } });
    check.mockImplementationOnce(async () => { store.get(video)!.myTake = 'Typing'; });
    expect((await sync()).skipped).toBe(1);
    expect(store.get(video)?.myTake).toBe('Typing');
    expect((await sync()).conflicts).toHaveLength(1);
  });

  it('keeps other videos moving after a revision race, oversize record or bad payload', async () => {
    const { sync, remote, fail } = replica();
    for (const id of [video, other, 'ccccccccccc']) store.set(id, entry(id));
    fail.set(video, 409);
    fail.set(other, 413);
    remote.set('ddddddddddd', { revision: 1, entry: entry(video) });
    remote.set('eeeeeeeeeee', { revision: 1, entry: { ...entry('eeeeeeeeeee'),
      phoneAnalysis: { ...phone, lines: [{ ...phone.lines[0]!, startSec: -10 }] } } });
    expect(await sync()).toMatchObject({ count: 1, skipped: 4 });
    expect(remote.get('ccccccccccc')!.entry).toEqual(entry('ccccccccccc'));
    expect(store.has('ddddddddddd')).toBe(false);
    expect(store.has('eeeeeeeeeee')).toBe(false);
  });

  it('does not repopulate deleted moments, local purges or missing server revisions', async () => {
    const { sync, remote, writes } = replica([moment]);
    await sync();
    store.get(video)!.keyTakeaways = [];
    await sync();
    expect(store.get(video)?.keyTakeaways).toEqual([]);
    expect(remote.get(video)?.entry.keyTakeaways).toEqual([]);
    store.delete(video);
    await sync();
    expect(store.has(video)).toBe(false);
    remote.delete(video);
    store.set(video, entry());
    expect((await sync()).skipped).toBe(1);
    expect(writes).toHaveLength(2);
  });

  it('rejects repeated cursor values and malformed IDs before any local or account write', async () => {
    for (const value of [[moment, moment], [{ ...moment, videoId: '../invalid' }]]) {
      const { sync, writes } = replica(value);
      await expect(sync()).rejects.toThrow('invalid moments');
      expect(writes).toHaveLength(0);
      expect(store.size).toBe(0);
    }
  });

  it('paginates through both account lists and skips unchanged data on a second pass', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => ({ ...moment, id: String(i).padStart(3, '0'), videoId: String(i).padStart(11, '0') }));
    const { sync, reads, writes, remote } = replica(rows);
    for (const row of rows) remote.set(row.videoId, { revision: 1, entry: entry(row.videoId) });
    expect((await sync()).count).toBe(205);
    expect((await sync()).count).toBe(205);
    expect(reads).toHaveLength(205);
    expect(writes).toHaveLength(205);
  });
});
