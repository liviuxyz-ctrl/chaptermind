import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitBackup, linkedBackup, reviewBackup } from '../src/sidepanel/backup-import';
import { importIssue } from '../src/sidepanel/backup-import-panel';
import { syncOwnerKey, syncStateKey } from '../src/shared/profile-boundary';

const impl = vi.hoisted(() => ({ session: vi.fn(), backup: vi.fn(), local: vi.fn(), entry: vi.fn() }));
vi.mock('../src/sidepanel/account', () => ({ librarySession: impl.session, managedBackup: impl.backup }));
vi.mock('../src/shared/kb-storage', () => ({ getAllEntries: impl.local, getEntry: impl.entry }));
const owner = 'personal';
const one = 'Restore_001', two = 'Restore_002', three = 'Restore_003', four = 'Restore_004';
const topics = { topicsCare: ['Models'], topicsIgnore: [], topicsAllow: [], hideIgnoredChapters: false };
const state = () => ({ items: {}, accountLibrary: 'active' });
const head = 'a'.repeat(40);
const repo = { index: { version: 2, videos: [{ videoId: one }] }, repository: 'sample/chaptermind-kb', orphaned: 4, head };
const record = id => ({
  videoId: id, url: 'https://youtu.be/' + id, title: 'Video ' + id, channelName: 'Example',
  channelUrl: '', durationSec: 131, savedAt: 1, updatedAt: 2, aiProviderUsed: '', tldr: 'Summary',
  tags: [], chapters: [], entities: [], cleanedTranscript: [], keyTakeaways: [], aiSponsors: [],
  sponsorBlockCount: 0, sponsorTimeStrippedSec: 0,
});
const source = (...ids) => ({
  label: 'GitHub ZIP', index: { active: ids.map(videoId => ({ videoId })), trash: new Set(), topics },
  orphaned: 4, read: vi.fn(async id => record(id)),
});
const check = () => {};
const progress = vi.fn();
let local, remote, bookmarks, preferences, call, live;
const run = (review, ids, addTopics = false, guard = check) =>
  commitBackup(owner, review, new Set(ids), addTopics, guard, progress);
const scan = input => reviewBackup(owner, input, check, progress);
const writes = () => call.mock.calls.filter(([op]) => op === 'write' || op === 'setTopics');

beforeEach(() => {
  vi.resetAllMocks();
  live = true;
  local = { [syncOwnerKey]: owner, [syncStateKey(owner)]: state() };
  remote = new Map();
  bookmarks = [];
  preferences = null;
  vi.stubGlobal('navigator', { locks: { request: async (_key, fn) => fn() } });
  vi.stubGlobal('chrome', { storage: { local: { get: async () => structuredClone(local) } } });
  impl.local.mockResolvedValue([]);
  impl.entry.mockResolvedValue(null);
  call = vi.fn(async (op, payload) => {
    if (op === 'index') return { items: [...remote.keys()].sort().map(video => ({ video, revision: 1 })), sponsorBlockRanges: 1 };
    if (op === 'moments') return { items: bookmarks };
    if (op === 'watchIndex') return { topics: { revision: preferences ? 1 : 0, settings: preferences }, pins: [] };
    if (op === 'write') {
      expect(payload.revision).toBe(0);
      if (remote.has(payload.video)) throw new Error('Sync 409');
      remote.set(payload.video, structuredClone(payload.entry));
      return { revision: 1 };
    }
    if (op === 'read') return { revision: 1, entry: remote.get(payload.video) };
    if (op === 'setTopics') {
      expect(payload.revision).toBe(0);
      if (preferences) throw new Error('Sync 409');
      preferences = payload.settings;
      return { revision: 1 };
    }
    throw new Error('unexpected operation');
  });
  call.check = async () => { if (!live) throw new Error('Account changed'); };
  impl.session.mockImplementation(async id => { expect(id).toBe(owner); return call; });
});
afterEach(() => vi.unstubAllGlobals());

describe('read-only review and missing-only import', () => {
  it('previews without writes and reads back only the selected entry', async () => {
    const plan = await scan(source(one, two));
    expect(plan.newEntries).toHaveLength(2);
    expect(writes()).toHaveLength(0);
    expect(await run(plan, [two])).toEqual({ created: 1, conflicts: 0, topics: false });
    expect(call).toHaveBeenCalledWith('read', { video: two });
    expect([...remote.keys()]).toEqual([two]);
    expect(preferences).toBeNull();
    const next = await scan(source(one, two));
    expect(next.existing).toBe(1);
    expect(next.newEntries.map(e => e.videoId)).toEqual([one]);
  });
  it('never requests an existing video, local Trash, prior purge or bookmark-only entry', async () => {
    remote.set(one, { ...record(one), trashedAt: 12 });
    bookmarks = [{ id: 'm1', videoId: two, createdAt: 1, seconds: 4 }];
    impl.local.mockResolvedValue([{ ...record(three), trashedAt: 8 }]);
    local[syncStateKey(owner)].items[four] = { revision: 1, purgedTrash: true };
    const input = source(one, two, three, four);
    const plan = await scan(input);
    expect(plan.existing).toBe(4);
    expect(input.read).not.toHaveBeenCalled();
    await expect(run(plan, [one])).rejects.toThrow();
    expect(writes()).toHaveLength(0);
  });
  it('does not replace settings and adds missing topic rules only by explicit selection', async () => {
    const plan = await scan(source());
    expect(await run(plan, [], true)).toEqual({ created: 0, topics: true, conflicts: 0 });
    expect(preferences).toEqual(topics);
    expect(await scan(source())).toMatchObject({ topicsSkipped: true, topics: undefined });
  });
  it('keeps new account, Library and topic changes between review and save', async () => {
    const plan = await scan(source(one, two, three));
    preferences = { ...topics, topicsCare: ['Other'] };
    remote.set(one, { ...record(one), myTake: 'Concurrent edit' });
    impl.local.mockResolvedValue([record(two)]);
    impl.entry.mockResolvedValue(record(three));
    expect(await run(plan, [one, two, three], true)).toEqual({ created: 0, topics: false, conflicts: 4 });
    expect(remote.get(one).myTake).toBe('Concurrent edit');
    expect(writes()).toHaveLength(0);
  });
  it('treats a competing create as a conflict and never retries as an overwrite', async () => {
    const plan = await scan(source(one));
    impl.entry.mockImplementation(async () => { remote.set(one, { ...record(one), myTake: 'Other device' }); return null; });
    expect(await run(plan, [one])).toEqual({ created: 0, conflicts: 1, topics: false });
    expect(remote.get(one).myTake).toBe('Other device');
    expect(writes()).toHaveLength(1);
  });
  it('retains a verified partial import and retries only missing items after interruption', async () => {
    const plan = await scan(source(one, two));
    impl.entry.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('Offline'));
    await expect(run(plan, [one, two])).rejects.toThrow('Offline');
    const next = await scan(source(one, two));
    expect(next.newEntries.map(e => e.videoId)).toEqual([two]);
    await run(next, [two]);
    expect(writes().map(([, request]) => request.video)).toEqual([one, two]);
  });
  it('refuses to report an unverified write as successful', async () => {
    const plan = await scan(source(one));
    const delegate = call.getMockImplementation();
    call.mockImplementation(async (op, value) => op === 'read'
      ? { revision: 1, entry: { ...record(one), title: 'Edited' } } : delegate(op, value));
    await expect(run(plan, [one])).rejects.toThrow('verify');
  });
  it('cannot change target, import in a mixed profile or continue after sign-out', async () => {
    const plan = await scan(source(one));
    await expect(commitBackup('work', plan, new Set([one]), false, check, progress)).rejects.toThrow('session');
    local[syncStateKey('work')] = state();
    await expect(run(plan, [one])).rejects.toThrow('session');
    delete local[syncStateKey('work')];
    local[syncStateKey(owner)].accountLibrary = 'paused';
    await expect(run(plan, [one])).rejects.toThrow('paused');
    live = false;
    await expect(run(plan, [one])).rejects.toThrow('Account changed');
    expect(writes()).toHaveLength(0);
  });
  it('excludes a bad entry without changing a valid sibling', async () => {
    const input = source(one, two);
    input.read.mockResolvedValueOnce({ ...record(one), apiKey: 'invalid' });
    const plan = await scan(input);
    expect(plan.invalid).toBe(1);
    expect(plan.newEntries.map(e => e.videoId)).toEqual([two]);
    expect(writes()).toHaveLength(0);
  });
});

describe('linked repository', () => {
  it('pins the source and refuses a changed commit at the final confirmation', async () => {
    impl.backup.mockResolvedValueOnce(repo).mockResolvedValueOnce({ entry: record(one) })
      .mockResolvedValueOnce({ ...repo, head: 'b'.repeat(40) });
    const plan = await scan(await linkedBackup(owner));
    expect(impl.backup).toHaveBeenNthCalledWith(2, owner, { op: 'legacy-read', name: 'chaptermind-kb', head, video: one });
    await expect(run(plan, [one])).rejects.toThrow('changed');
    expect(writes()).toHaveLength(0);
  });
  it.each(['limited', 'session', 'unsafe', 'approval', 'changed'])('stops at a %s response', async code => {
    impl.backup.mockResolvedValueOnce(repo).mockRejectedValueOnce(new Error(code));
    await expect(scan(await linkedBackup(owner))).rejects.toThrow(code);
    expect(writes()).toHaveLength(0);
  });
  it('rejects unknown repository paths, untrusted errors and wrong commit IDs', async () => {
    impl.backup.mockResolvedValueOnce({ ...repo, repository: 'other/path' }).mockResolvedValueOnce({ ...repo, head: 'main' });
    await expect(linkedBackup(owner)).rejects.toThrow();
    await expect(linkedBackup(owner)).rejects.toThrow();
    expect(importIssue(new Error('private data'))).not.toContain('private data');
    expect(importIssue(new Error('disabled'))).toContain('ZIP');
  });
});
