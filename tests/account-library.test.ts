import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { searchKnowledgeBase } from '../src/shared/kb-storage';
import { fingerprint } from '../src/shared/account-providers';
import { formatSkipDiagnostic, mergeMoment, syncVideos, type Decision, type LibraryState, type SkipLogger } from '../src/sidepanel/library-sync';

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
  const capability: { value?: unknown } = {};
  const state: LibraryState = { items: {} };
  const refresh = vi.fn(async () => {});
  const persist = vi.fn(async () => {});
  const check = vi.fn(async () => {});
  const call = Object.assign(async (op: string, values: object = {}) => {
    const row = values as { after: string; video: string; entry: KnowledgeEntry; revision: number; sponsorBlockRanges?: number };
    if (op === 'index') return { sponsorBlockRanges: row.sponsorBlockRanges === 1 ? capability.value : undefined,
      items: [...remote.keys()].sort().filter(id => id > row.after).slice(0, 200)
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
  const sync = (decision?: Decision, scope: 'account' | 'profile' = 'profile', log?: SkipLogger) =>
    syncVideos(call, state, () => {}, persist, refresh, decision, scope, log);
  return { sync, remote, writes, reads, fail, state, refresh, persist, check, capability };
}

beforeEach(() => {
  store.clear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ title: 'Lecture', author_name: 'Lecturer' })));
});
afterEach(() => vi.unstubAllGlobals());

describe('account Library', () => {
  it('sends exact timings only after this signed-in account receives a numeric capability', async () => {
    const { remote, sync, writes, state, capability } = replica();
    const saved = { ...entry(), sponsorBlockRanges: [{ category:'intro' as const, startTime:1.75, endTime:5.25 }] };
    store.set(video, saved);
    state.accountLibrary = 'active';
    state.newAccountVideos = { [video]: await fingerprint(saved) };
    await sync(undefined, 'account');
    expect(writes).toEqual([video]);
    expect(remote.get(video)?.entry.sponsorBlockRanges).toBeUndefined();
    expect(store.get(video)).toEqual(saved);
    capability.value = true; // unknown protocol
    await sync(undefined, 'account');
    expect(writes).toEqual([video]);
    capability.value = 1;
    await sync(undefined, 'account');
    expect(writes).toEqual([video, video]);
    expect(remote.get(video)?.entry).toEqual(saved);
    await sync(undefined, 'account');
    expect(writes).toEqual([video, video]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps unsent timings across edits and a same-account pull while a legacy service is in use', async () => {
    const { remote, sync, writes, state, capability } = replica();
    const saved = { ...entry(), sponsorBlockRanges: [{ category:'selfpromo' as const, startTime:3.75, endTime:5.75 }] };
    state.accountLibrary = 'active';
    store.set(video, saved);
    await sync();
    const previous = remote.get(video)!.entry;
    remote.set(video, { revision:2, entry:{ ...previous, myTake:'On phone' } });
    expect((await sync()).conflicts).toEqual([]);
    expect(store.get(video)).toEqual({ ...saved, myTake:'On phone' });
    expect(writes).toEqual([video]);
    store.set(video, { ...store.get(video)!, category:'Tools' });
    await sync();
    expect(remote.get(video)?.entry.category).toBe('Tools');
    expect(remote.get(video)?.entry.sponsorBlockRanges).toBeUndefined();
    expect(store.get(video)?.sponsorBlockRanges).toEqual(saved.sponsorBlockRanges);
    capability.value = 1;
    await sync();
    expect(remote.get(video)?.entry).toEqual(store.get(video));
    remote.set(video, { revision:5, entry:{ ...previous, durationSec:251 } });
    await sync();
    expect(store.get(video)?.sponsorBlockRanges).toBeUndefined();
    expect(writes).toEqual([video,video,video]);
  });

  it('does not disclose timing from a paused profile, an unlinked guest video or the Trash path without support', async () => {
    const { remote, sync, state, capability } = replica();
    const saved = { ...entry(), sponsorBlockRanges: [{ category:'sponsor' as const, startTime:2, endTime:12 }] };
    capability.value = 1;
    state.accountLibrary = 'paused';
    store.set(video, saved);
    await sync();
    expect(remote.get(video)?.entry.sponsorBlockRanges).toBeUndefined();
    store.set(other, { ...saved, videoId:other });
    state.accountLibrary = 'active';
    await sync(undefined, 'account');
    expect(remote.has(other)).toBe(false);
    expect(remote.get(video)?.entry.sponsorBlockRanges).toEqual(saved.sponsorBlockRanges);
    const revision = remote.get(video)!.revision;
    state.items[video]!.trash = { at:3000, revision };
    store.delete(video);
    capability.value = undefined;
    await sync(undefined, 'account');
    expect(remote.get(video)?.entry.trashedAt).toBe(3000);
    expect(remote.get(video)?.entry.sponsorBlockRanges).toBeUndefined();
  });

  it('declines malformed account markers both ways and still syncs unaffected records', async () => {
    const { remote, sync, writes, state, capability } = replica();
    state.accountLibrary = 'active';
    capability.value = 1;
    const malformed = { category:'intro' as const, startTime:8, endTime:14, actionType:'skip' };
    remote.set(video, { revision:1, entry:{ ...entry(), sponsorBlockRanges:[malformed] } });
    store.set(other, entry(other));
    expect((await sync()).skipped).toBe(1);
    expect(store.has(video)).toBe(false);
    expect(writes).toEqual([other]);
    store.set(other, { ...entry(other), sponsorBlockRanges:[malformed] });
    expect((await sync()).skipped).toBe(2);
    expect(writes).toEqual([other]);
  });

  it('only uploads the exact signed-in save while a new profile is using account-only mode', async () => {
    const { remote, sync, writes, state } = replica();
    const saved = entry(), unconfirmed = entry(other);
    store.set(video, saved);
    store.set(other, { ...unconfirmed, myTake: 'Changed since sign-out' });
    state.newAccountVideos = { [video]: await fingerprint(saved), [other]: await fingerprint(unconfirmed) };
    expect(await sync(undefined, 'account')).toMatchObject({ count: 1, skipped: 1 });
    expect(writes).toEqual([video]);
    expect(remote.get(video)?.entry).toEqual(saved);
    expect(Object.keys(state.newAccountVideos)).toEqual([other]);
    await sync(undefined, 'account');
    expect(writes).toEqual([video]);
  });

  it('does not trust an unlinked legacy stamp as authorization to upload a guest edit', async () => {
    const { remote, sync, writes, state } = replica();
    const saved = entry();
    state.items[video] = { revision: 1, hash: await fingerprint(saved), unlinked: true };
    remote.set(video, { revision: 1, entry: saved });
    store.set(video, { ...saved, myTake: 'Local note' });
    expect((await sync(undefined, 'account')).conflicts).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(store.get(video)?.myTake).toBe('Local note');
  });

  it('hydrates account videos and sends their edits without uploading an unrelated guest entry', async () => {
    const { remote, sync, writes } = replica();
    const guest = { ...entry(other), myTake: 'Only in this profile' };
    store.set(other, guest);
    remote.set(video, { revision: 3, entry: { ...entry(), phoneAnalysis: phone } });
    expect(await sync(undefined, 'account')).toMatchObject({ count: 1, skipped: 0 });
    expect(store.get(video)?.phoneAnalysis).toEqual(phone);
    expect(writes).toEqual([]);
    store.set(video, { ...store.get(video)!, category: 'Account edit', updatedAt: 3000 });
    await sync(undefined, 'account');
    expect(writes).toEqual([video]);
    expect(remote.get(video)?.entry.category).toBe('Account edit');
    expect(remote.has(other)).toBe(false);
    expect(store.get(other)).toEqual(guest);
    await sync(undefined, 'account');
    expect(writes).toEqual([video]);
  });

  it('keeps an unlinked local record private when the account only has a bookmark for that ID', async () => {
    const { sync, writes } = replica([moment]);
    const local = { ...entry(), myTake: 'Offline note' };
    store.set(video, local);
    expect(await sync(undefined, 'account')).toMatchObject({ count: 0, skipped: 1 });
    expect(store.get(video)).toEqual(local);
    expect(writes).toEqual([]);
  });

  it('requires a decision for a matching ID with different content and rechecks intervening edits', async () => {
    const { sync, remote, writes } = replica([moment]);
    remote.set(video, { revision: 1, entry: mergeMoment(undefined, moment) });
    const local = { ...entry(), myTake: 'Only on this device' };
    store.set(video, local);
    const first = await sync(undefined, 'account');
    expect(first.conflicts).toHaveLength(1);
    store.set(video, { ...local, myTake: 'Later edit' });
    const second = await sync({ ...first.conflicts[0]!, keep: 'local' }, 'account');
    expect(second.conflicts).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(store.get(video)?.myTake).toBe('Later edit');
  });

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

  it('accepts a reset revision for identical data and syncs later edits normally', async () => {
    const { sync, state, remote, writes } = replica();
    const saved = entry();
    store.set(video, saved);
    state.items[video] = { revision: 4, hash: await fingerprint(saved) };
    remote.set(video, { revision: 1, entry: structuredClone(saved) });
    expect(await sync()).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(state.items[video]?.revision).toBe(1);
    expect(writes).toEqual([]);
    saved.myTake = 'New note';
    await sync();
    expect(remote.get(video)).toEqual({ revision: 2, entry: saved });
  });

  it('restores a missing account video only after approval of the current browser copy', async () => {
    const { sync, state, remote, writes, fail } = replica([moment]);
    const saved = entry();
    store.set(video, saved);
    state.items[video] = { revision: 4, hash: await fingerprint(saved), momentsThrough: moment.createdAt, momentIds: [moment.id] };
    const first = (await sync()).conflicts[0]!;
    expect(first).toMatchObject({ video, recovery: 'missing', revision: 0 });
    saved.myTake = 'New note';
    const current = (await sync({ ...first, keep: 'local' })).conflicts[0]!;
    expect(writes).toEqual([]);
    fail.set(video, 409);
    expect((await sync({ ...current, keep: 'local' })).skipped).toBe(1);
    expect(state.items[video]?.revision).toBe(4);
    fail.clear();
    await sync({ ...current, keep: 'local' });
    expect(remote.get(video)).toEqual({ revision: 1, entry: saved });
    expect(await sync()).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(writes).toEqual([video]);
  });

  it.each(['local', 'remote'] as const)('checks both copies before accepting %s after a rollback', async keep => {
    const { sync, state, remote, writes } = replica();
    const saved = entry();
    store.set(video, saved);
    state.items[video] = { revision: 4, hash: await fingerprint(saved) };
    remote.set(video, { revision: 2, entry: { ...saved, myTake: 'Earlier copy' } });
    const first = (await sync()).conflicts[0]!;
    expect(first.recovery).toBe('older');
    const changed = { ...saved, myTake: 'Different copy' };
    remote.set(video, { revision: 2, entry: changed });
    const current = (await sync({ ...first, keep })).conflicts[0]!;
    expect(writes).toEqual([]);
    expect(store.get(video)).toEqual(saved);
    expect(await sync({ ...current, keep })).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(store.get(video)).toEqual(keep === 'local' ? saved : changed);
    expect(remote.get(video)?.entry).toEqual(store.get(video));
    expect((await sync()).skipped).toBe(0);
    expect(writes).toEqual(keep === 'local' ? [video] : []);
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
  it('imports every save at the boundary timestamp even if a later page sorts before the first ID', async () => {
    const rows = [{ ...moment, id: 'm2' }];
    const { sync, writes } = replica(rows);
    await sync();
    rows.unshift({ ...moment, id: 'm1', seconds: 42, note: 'Same millisecond' });
    await sync();
    await sync();
    expect(store.get(video)?.keyTakeaways.map(k => k.timestampSec)).toEqual([0, 42]);
    expect(writes).toHaveLength(2);
  });

  it('retains a bookmark that happened to match an AI-generated takeaway', () => {
    const saved = mergeMoment({ ...entry(), keyTakeaways: [{ text: 'Opening', timestampSec: 0, source: 'analysis' }] }, moment);
    expect(saved.keyTakeaways).toEqual([{ text: 'Opening', timestampSec: 0, source: 'bookmark' }]);
    expect(mergeMoment(saved, moment)).toBe(saved);
  });

  it('moves a purged local copy into remote Trash by revision and retries after a failed write', async () => {
    const rows: Moment[] = [];
    const { sync, remote, state, writes, fail } = replica(rows);
    const original = { ...entry(), phoneAnalysis: phone, myTake: 'Retain account details' };
    store.set(video, original);
    await sync();
    const stamp = state.items[video]!;
    stamp.trash = { at: 3000, revision: stamp.revision };
    store.delete(video);
    fail.set(video, 409);
    expect((await sync()).skipped).toBe(1);
    expect(state.items[video]?.trash?.revision).toBe(1);
    fail.clear();
    await sync();
    expect(remote.get(video)?.entry).toEqual({ ...original, trashedAt: 3000, updatedAt: 3000 });
    expect(state.items[video]?.trash).toBeUndefined();
    rows.push({ ...moment, createdAt: 4000 });
    await sync();
    expect(store.has(video)).toBe(false);
    expect(writes).toHaveLength(2);
    // A brand new browser profile also receives this video in Trash, never active.
    state.items = {};
    expect((await sync()).count).toBe(0);
    expect(store.get(video)?.trashedAt).toBe(3000);
    expect(remote.get(video)!.entry.keyTakeaways).toEqual([]);
    const restored = store.get(video)!;
    delete restored.trashedAt;
    await sync();
    expect(restored.videoId).toBe(video);
    expect(remote.get(video)!.entry.keyTakeaways[0]?.text).toBe('Opening');
  });

  it('asks before applying a pending Trash action to a newer remote revision', async () => {
    const { sync, remote, state } = replica();
    store.set(video, entry());
    await sync();
    state.items[video]!.trash = { at: 3000, revision: 1 };
    store.delete(video);
    remote.set(video, { revision: 2, entry: { ...entry(), myTake: 'Changed on phone' } });
    const first = (await sync()).conflicts[0]!;
    expect(first.purged).toBe(true);
    expect(store.has(video)).toBe(false);
    expect(remote.get(video)!.entry.trashedAt).toBeUndefined();
    remote.get(video)!.revision++;
    const second = (await sync({ ...first, keep: 'local' })).conflicts[0]!;
    expect(second.revision).toBe(3);
    await sync({ ...second, keep: 'local' });
    expect(remote.get(video)?.entry).toMatchObject({ myTake: 'Changed on phone', trashedAt: 3000 });
    expect(store.has(video)).toBe(false);
  });

  it('does not infer a Trash request from a missing local row or an unbound local Trash flag', async () => {
    const { sync, remote, writes } = replica();
    store.set(video, entry());
    await sync();
    store.delete(video);
    await sync();
    expect(writes).toHaveLength(1);
    store.set(video, { ...entry(), trashedAt: 4000 });
    const next = await sync();
    expect(next.conflicts).toHaveLength(1);
    expect(remote.get(video)?.entry.trashedAt).toBeUndefined();
    await sync({ ...next.conflicts[0]!, keep: 'remote' });
    expect(store.get(video)?.trashedAt).toBeUndefined();
  });

  it('recognizes a completed trash write after interruption without resending or repopulating it', async () => {
    const { sync, remote, state, writes } = replica();
    store.set(video, entry());
    await sync();
    state.items[video]!.trash = { at: 3000, revision: 1 };
    store.delete(video);
    remote.set(video, { revision: 2, entry: { ...entry(), trashedAt: 3000 } });
    expect((await sync()).conflicts).toEqual([]);
    expect(state.items[video]?.purgedTrash).toBe(true);
    expect(store.has(video)).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it('surfaces an explicit review for an already-drifted newAccountVideos entry and honors both choices', async () => {
    const { remote, sync, writes, state } = replica();
    const initial = entry();
    const drifted = { ...initial, myTake: 'Edited before fix' };
    store.set(video, drifted);
    state.newAccountVideos = { [video]: await fingerprint(initial) };

    const first = await sync(undefined, 'account');
    expect(first.skipped).toBe(1);
    expect(first.skippedReasons).toEqual([{ reason: 'hash-mismatch', videoId: video }]);
    expect(first.conflicts).toHaveLength(1);
    expect(first.conflicts[0]).toMatchObject({ video, revision: 0, unconfirmed: true });
    expect(writes).toEqual([]);

    // An intervening edit invalidates the previous review decision
    const editedAgain = { ...drifted, myTake: 'Edited again before click' };
    store.set(video, editedAgain);
    const stale = await sync({ ...first.conflicts[0]!, keep: 'local' }, 'account');
    expect(writes).toEqual([]);
    expect(stale.conflicts).toHaveLength(1);

    // Approving with the current hash uploads cleanly
    const approved = await sync({ ...stale.conflicts[0]!, keep: 'local' }, 'account');
    expect(approved).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(writes).toEqual([video]);
    expect(remote.get(video)?.entry).toEqual(editedAgain);
    expect(state.newAccountVideos).toEqual({});

    // Dismissing keeps the entry local-only and clears the stale newAccountVideos key
    const secondInitial = entry(other);
    const secondDrifted = { ...secondInitial, myTake: 'Stay local' };
    store.set(other, secondDrifted);
    state.newAccountVideos = { [other]: await fingerprint(secondInitial) };
    const review = await sync(undefined, 'account');
    expect(review.conflicts).toHaveLength(1);
    const dismissed = await sync({ ...review.conflicts[0]!, keep: 'remote' }, 'account');
    expect(dismissed).toMatchObject({ count: 1, skipped: 0, conflicts: [] });
    expect(remote.has(other)).toBe(false);
    expect(store.get(other)).toEqual(secondDrifted);
    expect(state.newAccountVideos).toEqual({});
  });

  it('logs non-sensitive skip diagnostics for validVideo, 400, 409, 413, hash-mismatch, and revision-regression', async () => {
    const { sync, remote, fail, state } = replica();
    const logged: Array<{ level: string; message: string; videoId?: string }> = [];
    const onLog: SkipLogger = (level, message, videoId) => logged.push({ level, message, videoId });

    const sensitiveTitle = 'Secret Personal Title https://private.example/token=xyz123';
    store.set(video, { ...entry(video), title: sensitiveTitle, myTake: 'Private personal note' });
    store.set(other, { ...entry(other), title: sensitiveTitle });
    store.set('ccccccccccc', { ...entry('ccccccccccc'), title: sensitiveTitle });
    // Invalid local entry (bad updatedAt)
    store.set('ddddddddddd', { ...entry('ddddddddddd'), title: sensitiveTitle, updatedAt: -5 });
    // Invalid remote entry (mismatched videoId)
    remote.set('eeeeeeeeeee', { revision: 1, entry: entry(video) });
    // Revision regression
    store.set('fffffffffff', { ...entry('fffffffffff'), title: sensitiveTitle });
    state.items['fffffffffff'] = { revision: 3, hash: 'h' };
    remote.set('fffffffffff', { revision: 1, entry: entry('fffffffffff') });
    // Invalid ID key
    store.set('../bad-secret-id', entry('../bad-secret-id'));

    fail.set(video, 400);
    fail.set(other, 409);
    fail.set('ccccccccccc', 413);

    const res = await sync(undefined, 'profile', onLog);
    expect(res.skipped).toBe(7);
    expect(res.skippedReasons.map(r => r.reason)).toEqual(expect.arrayContaining([
      'sync-400',
      'sync-409',
      'sync-413',
      'invalid-local',
      'invalid-remote',
      'revision-regression',
      'invalid-id',
    ]));
    expect(logged).toHaveLength(1);
    const msg = logged[0]!.message;
    expect(msg).toContain('sync-400');
    expect(msg).toContain('sync-409');
    expect(msg).toContain('sync-413');
    expect(msg).toContain('invalid-local');
    expect(msg).toContain('invalid-remote');
    expect(msg).toContain('revision-regression');
    expect(msg).toContain('invalid-id');
    // Must NEVER leak titles, URLs, tokens, personal notes, or raw invalid IDs
    expect(msg).not.toContain('Secret');
    expect(msg).not.toContain('private.example');
    expect(msg).not.toContain('xyz123');
    expect(msg).not.toContain('Private personal note');
    expect(msg).not.toContain('../bad-secret-id');

    // Single skip includes safe videoId directly on the log record
    expect(formatSkipDiagnostic([{ reason: 'hash-mismatch', videoId: video }])).toEqual({
      message: 'Library sync skipped 1 video: hash-mismatch',
      videoId: video,
    });
    expect(formatSkipDiagnostic([])).toBeNull();
  });
});
