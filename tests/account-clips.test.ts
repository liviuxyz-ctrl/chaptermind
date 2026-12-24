import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkedCollection, clipHash, clipIndex, clipRead, clipReceipt, clipStamps, localCollections, removalsKey, saveClipEdit,
  reviewedClipVersion, type ClipState,
} from '../src/shared/account-clips';
import { bindLibrarySession, syncOwnerKey, syncStateKey } from '../src/shared/account-trash';
import {
  CLIP_COLLECTIONS_STORAGE_KEY as storageKey, type ClipCollection, type ClipCollectionsState,
} from '../src/shared/clip-collections';
import { syncClips, type ClipDecision } from '../src/sidepanel/clip-sync';

const owner = 'user_clip_fixture';
const accountKey = 'chaptermind.account.v1:fixture';
const stateKey = syncStateKey(owner);
const example = (id = 'c', name = 'Ideas'): ClipCollection => ({
  id, name, createdAt: 123, updatedAt: 456,
  items: [
    { id: 'b', videoId: 'saved000001', startSec: 25, endSec: 51, clipId: 'clip-a', note: 'Știință și idei' },
    { id: 'a', videoId: 'saved000002', startSec: 0, note: 'A second idea' },
  ],
});

describe('account clip wire format', () => {
  it('uses stable key order and preserves clip order and fields', async () => {
    const source = example();
    const reordered = { ...source, items: [...source.items].reverse() };
    expect(checkedCollection(source)).toEqual(source);
    expect(await clipHash(source)).not.toBe(await clipHash(reordered));
    expect(await clipHash(source)).toBe(await clipHash({ items: source.items, name: source.name, updatedAt: 456, createdAt: 123, id: source.id }));
    expect(await clipHash(null)).toBe('');
    expect(localCollections(undefined)).toEqual([]);
  });

  it('does not silently repair malformed or oversized existing data', () => {
    const source = example(), first = source.items[0]!;
    for (const bad of [null, [], { ...source, url: 'https://other.invalid' }, { ...source, id: 'bad.id' },
      { ...source, name: '' }, { ...source, name: 'two  spaces' }, { ...source, name: 'bad\nline' },
      { ...source, name: 'a'.repeat(81) }, { ...source, createdAt: -1 }, { ...source, updatedAt: 1.1 },
      { ...source, items: [first, first] }, { ...source, items: [first, { ...first, id: 'other' }] },
      { ...source, items: Array.from({ length: 201 }, (_, i) => ({ ...first, id: String(i), startSec: i })) }])
      expect(() => checkedCollection(bad)).toThrow();
    for (const patch of [{ videoId: 'short' }, { startSec: '2' }, { startSec: .1 }, { startSec: -1 },
      { startSec: 345601 }, { endSec: 25 }, { endSec: 345601 }, { clipId: '' }, { clipId: 'c'.repeat(129) },
      { note: ' '.repeat(2) }, { note: 'a'.repeat(501) }, { note: 'a\u202eb' }, { note: '\ud800' },
      { note: null }, { title: 'unsupported' }, { data: 'unsolicited' }])
      expect(() => checkedCollection({ ...source, items: [{ ...first, ...patch }] })).toThrow();
    expect(() => localCollections({ version: 1, collections: [source, source] })).toThrow();
    expect(() => localCollections({ version: 2, collections: [source] })).toThrow();
    expect(() => localCollections({ version: 1, collections: Array.from({ length: 51 }, (_, n) => example('c' + n)) })).toThrow();
  });

  it('binds menu actions to all rendered fields and still supports older local collections', async () => {
    const source = example();
    const version = await reviewedClipVersion(source);
    const [a, b] = source.items;
    expect(await reviewedClipVersion(structuredClone(source))).toBe(version);
    expect(await reviewedClipVersion({ ...source, items: [b!, a!] })).not.toBe(version);
    expect(await reviewedClipVersion({ ...source, name: 'New name' })).not.toBe(version);
    for (const change of [{ id: 'new' }, { videoId: 'old' }, { note: 'Changed' }, { clipId: 'other' },
      { startSec: 24 }, { endSec: 50 }]) {
      expect(await reviewedClipVersion({ ...source, items: [{ ...a!, ...change }, b!] })).not.toBe(version);
    }
  });

  it('requires matching IDs and revisions in index, read, stamp and write acknowledgments', () => {
    const source = example();
    const active = { id: 'c', revision: 1, collection: source };
    expect(clipRead(active, 'c', 1).collection).toEqual(source);
    expect(clipRead({ id: 'c', revision: 0, collection: null }, 'c')).toEqual({ revision: 0, collection: null });
    expect(clipRead({ id: 'c', revision: 5, collection: null }, 'c').revision).toBe(5);
    expect(clipReceipt({ revision: 6 }, 5)).toBe(6);
    expect(() => clipRead(active, 'd', 1)).toThrow();
    expect(() => clipRead(active, 'c')).toThrow();
    expect(() => clipRead(active, 'c', 2)).toThrow();
    expect(() => clipRead({ ...active, collection: null }, 'c', 1)).toThrow();
    expect(() => clipRead({ ...active, collection: example('d') }, 'c', 1)).toThrow();
    expect(() => clipRead({ ...active, raw: true }, 'c', 1)).toThrow();
    expect(() => clipReceipt({ revision: 7 }, 5)).toThrow();
    expect(() => clipReceipt({ revision: 6, extra: true }, 5)).toThrow();
    expect(() => clipStamps({ enabled: true, stamps: [{ id: 'c', revision: 1, hash: 'unknown' }] })).toThrow();
    expect(clipIndex({ collections: [{ id: '__proto__', revision: 2 }] }).get('__proto__')).toBe(2);
    const entry = { id: 'c', revision: 2 };
    for (const input of [{}, { collections: [entry, entry] }, { collections: [{ ...entry, name: 'private' }] },
      { collections: [active] }, { collections: [{ id: '', revision: 2 }] }, { collections: [], owner },
      ...[0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER].map(revision => ({ collections: [{ id: 'c', revision }] }))])
      expect(() => clipIndex(input)).toThrow();
  });
});

describe('account clip reconciliation', () => {
  type RecordCopy = { collection: ClipCollection | null; revision: number };
  let local: Record<string, unknown>, session: Record<string, unknown>, state: ClipState;
  let database: Map<string, RecordCopy>, sent: Array<{ op: string; args: object }>;
  let offline: boolean, failSave: boolean, stale: boolean, lose: boolean;
  let afterRead: (() => void | Promise<void>) | undefined;
  let beforeWrite: (() => void | Promise<void>) | undefined;
  const store = (...collections: ClipCollection[]) => { local[storageKey] = { version: 1, collections }; };
  const rows = () => localCollections(local[storageKey]);
  const erase = async (id: string) => {
    const prior = local[storageKey] as ClipCollectionsState;
    await saveClipEdit(prior, { version: 1, collections: prior.collections.filter(row => row.id !== id) });
  };
  const set = (id: string, revision: number, collection: ClipCollection | null) =>
    database.set(id, { revision, collection: structuredClone(collection) });
  const calls = () => sent.map(item => item.op);
  const check = () => { if (stale) throw new Error('changed'); };
  const call = Object.assign(async (op: string, args: object = {}) => {
    sent.push({ op, args: structuredClone(args) });
    if (offline) throw new Error('offline');
    if (op === 'clipIndex') return { collections: [...database].filter(([, row]) => row.collection)
      .map(([id, row]) => ({ id, revision: row.revision })) };
    const { id, revision, collection } = args as RecordCopy & { id: string };
    if (op === 'clipRead') {
      const row = database.get(id) ?? { revision: 0, collection: null };
      await afterRead?.();
      return { id, ...structuredClone(row) };
    }
    if (op !== 'clipWrite') throw new Error('unexpected operation');
    await beforeWrite?.();
    if (revision !== (database.get(id)?.revision ?? 0)) throw new Error('Sync 409');
    set(id, revision + 1, collection);
    if (lose) throw new Error('lost receipt');
    return { revision: revision + 1 };
  }, { check: async () => check() });
  const run = (choice?: ClipDecision) => syncClips(call, owner, state, check, async changes => {
    if (failSave) throw new Error('quota');
    await chrome.storage.local.set({ ...changes, [stateKey]: { enabled: true, clips: state } });
  }, choice);

  beforeEach(async () => {
    database = new Map();
    state = { enabled: true, stamps: [] };
    local = { [syncOwnerKey]: owner, [stateKey]: { enabled: true, clips: state } };
    store();
    session = { [accountKey]: 'synthetic-only' };
    offline = failSave = stale = lose = false;
    beforeWrite = afterRead = undefined;
    sent = [];
    const area = (target: Record<string, unknown>) => ({
      get: async () => structuredClone(target),
      set: async (change: object) => { Object.assign(target, structuredClone(change)); },
    });
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, work: () => Promise<void>) => work() } });
    vi.stubGlobal('chrome', { storage: { local: area(local), session: area(session) } });
    await bindLibrarySession(owner, Date.now() + 60_000, accountKey, 'synthetic-only');
  });
  afterEach(() => vi.unstubAllGlobals());

  function accountOnly() {
    state.accountOnly = true;
    local[stateKey] = {
      enabled: false, accountLibrary: 'active', clips: state,
      items: { saved000001: { revision: 1 }, saved000002: { revision: 1 } },
    };
    return () => syncClips(call, owner, state, check, async changes => {
      Object.assign(local, changes);
      Object.assign(local[stateKey] as object, { clips: structuredClone(state) });
    });
  }

  it('receives and edits a shared collection without attaching existing local collections', async () => {
    const refresh = accountOnly();
    const privateList = example('personal');
    store(privateList);
    set('c', 1, example());
    expect(await refresh()).toMatchObject({ count: 1, localOnly: 1, pending: 0 });
    expect(rows()).toEqual([privateList, example()]);
    const before = local[storageKey] as ClipCollectionsState;
    const edited = { ...example(), items: [...example().items].reverse() };
    await saveClipEdit(before, { version: 1, collections: [before.collections[0]!, edited] });
    expect(await refresh()).toMatchObject({ count: 1, localOnly: 1, pending: 0, conflicts: [] });
    expect(database.get('c')).toEqual({ revision: 2, collection: edited });
    expect(JSON.stringify(sent)).not.toContain('personal');
    await erase('c');
    await refresh();
    expect(database.get('c')).toEqual({ revision: 3, collection: null });
    expect(rows()).toEqual([privateList]);
  });

  it('shares a new list across multiple edits before refresh but never an unlinked video', async () => {
    const refresh = accountOnly();
    const save = async (item: ClipCollection) => saveClipEdit(local[storageKey] as ClipCollectionsState,
      { version: 1, collections: [item] });
    await save({ ...example(), items: [] });
    await save(example());
    await save(example('c', 'Renamed'));
    expect(await refresh()).toMatchObject({ count: 1, localOnly: 0, pending: 0 });
    expect(database.get('c')!.collection!.name).toBe('Renamed');
    await save({ ...example(), items: [{ id: 'guest', videoId: 'private0001', startSec: 1 }] });
    expect((await refresh()).conflicts).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('private0001');
    expect(database.get('c')!.revision).toBe(1);
  });

  it('does not silently upload guest changes even after a later signed-in edit', async () => {
    const refresh = accountOnly();
    set('c', 1, example());
    await refresh();
    session[accountKey] = 'changed';
    await saveClipEdit(local[storageKey] as ClipCollectionsState, { version: 1, collections: [example('c','Guest')] });
    session[accountKey] = 'synthetic-only';
    await saveClipEdit(local[storageKey] as ClipCollectionsState, { version: 1, collections: [example('c','Reviewed later')] });
    expect((await refresh()).conflicts).toHaveLength(1);
    expect(calls()).not.toContain('clipWrite');
    expect(database.get('c')).toEqual({ revision: 1, collection: example() });
  });

  it('does not share existing local clips if a label changes or a signed-in video is added', async () => {
    const refresh = accountOnly();
    store({ ...example(), items: [] });
    await saveClipEdit(local[storageKey] as ClipCollectionsState, { version: 1, collections: [example()] });
    expect(await refresh()).toMatchObject({ count: 0, localOnly: 1, pending: 0 });
    expect(calls()).toEqual(['clipIndex']);
    expect(rows()).toEqual([example()]);
  });

  it('uploads exact clips, sends just an index for unchanged revisions, then receives mobile edits', async () => {
    store(example());
    expect(await run()).toMatchObject({ count: 1, pending: 0, conflicts: [] });
    expect(database.get('c')).toEqual({ revision: 1, collection: example() });
    expect(sent[2]).toEqual({ op: 'clipWrite', args: { id: 'c', revision: 0, collection: example() } });
    expect(JSON.stringify(state)).not.toContain('Știință');
    sent = [];
    await run();
    expect(calls()).toEqual(['clipIndex']);
    const mobile = example('c', 'Updated on Android');
    mobile.items.reverse();
    set('c', 2, mobile);
    await run();
    expect(rows()).toEqual([mobile]);
    expect(calls()).toEqual(['clipIndex', 'clipIndex', 'clipRead']);
  });

  it('merges remote lists without removing unrelated browser lists or polluting object prototypes', async () => {
    store(example('constructor'));
    set('__proto__', 2, example('__proto__'));
    expect(await run()).toMatchObject({ count: 2, pending: 0 });
    expect(rows().map(item => item.id)).toEqual(['constructor', '__proto__']);
    expect(database.get('constructor')?.revision).toBe(1);
    expect(state.stamps).toHaveLength(2);
  });

  it('propagates a confirmed removal once and rechecks an omitted tombstone before forgetting the stamp', async () => {
    store(example());
    await run();
    await erase('c');
    expect(local[removalsKey(owner)]).toMatchObject([{ id: 'c', confirmed: true }]);
    expect(JSON.stringify(local[removalsKey(owner)])).not.toContain('Știință');
    sent = [];
    lose = true;
    expect((await run()).pending).toBe(1);
    expect(database.get('c')).toEqual({ revision: 2, collection: null });
    lose = false;
    await run();
    expect(calls().filter(op => op === 'clipWrite')).toHaveLength(1);
    expect(state.stamps).toEqual([]);
    expect(local[removalsKey(owner)]).toEqual([]);
  });

  it('does not infer deletion after browser data is missing or offline identity cannot be verified', async () => {
    store(example());
    await run();
    store();
    expect((await run()).conflicts).toHaveLength(1);
    store(example());
    delete session[accountKey];
    await erase('c');
    expect(local[removalsKey(owner)]).toMatchObject([{ confirmed: false }]);
    session[accountKey] = 'synthetic-only';
    expect((await run()).conflicts).toHaveLength(1);
    expect(database.get('c')!.revision).toBe(1);
  });

  it('does not revive a previously deleted collection without an exact reviewed decision', async () => {
    set('c', 4, null);
    store(example());
    const conflict = (await run()).conflicts[0]!;
    expect(conflict.remote).toBeNull();
    expect(calls()).not.toContain('clipWrite');
    set('c', 5, null);
    expect((await run({ ...conflict, keep: 'local' })).conflicts).toHaveLength(1);
    expect(calls()).not.toContain('clipWrite');
    const fresh = (await run()).conflicts[0]!;
    await run({ ...fresh, keep: 'local' });
    expect(database.get('c')).toEqual({ revision: 6, collection: example() });
    set('c', 7, null);
    await run();
    expect(rows()).toEqual([]);
    expect(state.stamps).toEqual([]);
  });

  it('requires review for divergent edits and ignores stale choices on each side', async () => {
    store(example());
    await run();
    store(example('c', 'Browser'));
    set('c', 2, example('c', 'Phone'));
    const conflict = (await run()).conflicts[0]!;
    expect(conflict.local?.name).toBe('Browser');
    expect(conflict.remote?.name).toBe('Phone');
    store(example('c', 'Another edit'));
    const next = await run({ ...conflict, keep: 'remote' });
    expect(next.conflicts).toHaveLength(1);
    expect(rows()[0]!.name).toBe('Another edit');
    set('c', 3, example('c', 'Latest'));
    const last = await run({ ...next.conflicts[0]!, keep: 'local' });
    expect(last.conflicts).toHaveLength(1);
    await run({ ...last.conflicts[0]!, keep: 'remote' });
    expect(rows()).toEqual([example('c', 'Latest')]);
    expect(database.get('c')!.revision).toBe(3);
  });

  it('keeps a concurrent background edit while pulling and surfaces the conflict on retry', async () => {
    store(example());
    await run();
    set('c', 2, example('c', 'Phone'));
    afterRead = () => store(example('c', 'While downloading'), example('other'));
    expect((await run()).pending).toBe(1);
    expect(rows().map(c => c.name)).toEqual(['While downloading', 'Ideas']);
    afterRead = undefined;
    expect((await run()).conflicts).toHaveLength(1);
    expect(database.get('other')?.revision).toBe(1);
  });

  it('never sends a snapshot that became stale before dispatch', async () => {
    store(example());
    afterRead = () => store(example('c', 'Later'));
    expect((await run()).pending).toBe(1);
    expect(calls()).not.toContain('clipWrite');
    expect(rows()[0]!.name).toBe('Later');
  });

  it('records only the exact sent copy if another edit arrives before acknowledgment', async () => {
    store(example());
    beforeWrite = () => store(example('c', 'Changed in flight'));
    expect((await run()).pending).toBe(1);
    expect(database.get('c')!.collection!.name).toBe('Ideas');
    expect(state.stamps[0]!.hash).toBe(await clipHash(example()));
    beforeWrite = undefined;
    expect((await run()).conflicts).toHaveLength(0);
    expect(database.get('c')!.collection!.name).toBe('Changed in flight');
  });

  it('keeps an explicit local deletion made during the very first upload', async () => {
    store(example());
    beforeWrite = () => erase('c');
    expect((await run()).pending).toBe(1);
    expect(rows()).toEqual([]);
    beforeWrite = undefined;
    await run();
    expect(database.get('c')).toEqual({ revision: 2, collection: null });
    expect(rows()).toEqual([]);
  });

  it('retries offline saves and reconciles a lost reply without a second write', async () => {
    store(example());
    offline = true;
    await expect(run()).rejects.toThrow('offline');
    expect(state.stamps).toEqual([]);
    offline = false;
    lose = true;
    expect((await run()).pending).toBe(1);
    expect(database.size).toBe(1);
    lose = false;
    await run();
    expect(calls().filter(op => op === 'clipWrite')).toHaveLength(1);
    expect(state.stamps[0]?.revision).toBe(1);
  });

  it('rechecks a 409 and never replaces an unreviewed competing save', async () => {
    store(example());
    beforeWrite = () => { set('c', 1, example('c', 'Other')); };
    expect((await run()).pending).toBe(1);
    beforeWrite = undefined;
    expect((await run()).conflicts).toHaveLength(1);
    expect(database.get('c')!.collection!.name).toBe('Other');
    expect(rows()[0]!.name).toBe('Ideas');
  });

  it('stops the batch after a service outage, keeps successful receipts and retries only pending saves', async () => {
    store(example('one'), example('two'), example('three'));
    afterRead = () => { if (database.has('one')) throw new Error('Sync 503'); };
    expect(await run()).toMatchObject({ count: 1, pending: 2 });
    expect(calls()).toEqual(['clipIndex', 'clipRead', 'clipWrite', 'clipRead']);
    expect(state.stamps.map(row => row.id)).toEqual(['one']);
    sent = [];
    afterRead = undefined;
    expect(await run()).toMatchObject({ count: 3, pending: 0 });
    expect(calls()).toEqual(['clipIndex', 'clipRead', 'clipWrite', 'clipRead', 'clipWrite']);
    expect(database.get('one')?.revision).toBe(1);
  });

  it('never transfers or applies account data after logout, account switch, opt-out or stale generation', async () => {
    store(example());
    session[accountKey] = 'new-session';
    await expect(run()).rejects.toThrow();
    session[accountKey] = 'synthetic-only';
    local[syncOwnerKey] = 'another';
    await expect(run()).rejects.toThrow();
    local[syncOwnerKey] = owner;
    local[stateKey] = { enabled: false, clips: state };
    await expect(run()).rejects.toThrow();
    local[stateKey] = { enabled: true, clips: { enabled: false, stamps: [] } };
    await expect(run()).rejects.toThrow();
    expect(calls()).toEqual([]);
    local[stateKey] = { enabled: true, clips: state };
    store();
    set('c', 1, example());
    afterRead = () => { stale = true; };
    await expect(run()).rejects.toThrow('changed');
    expect(rows()).toEqual([]);
    stale = false;
    afterRead = () => { delete session[accountKey]; };
    await expect(run()).rejects.toThrow();
    expect(rows()).toEqual([]);
  });

  it('preserves both copies if local space is exhausted or malformed', async () => {
    set('c', 1, example());
    failSave = true;
    await expect(run()).rejects.toThrow('quota');
    expect(rows()).toEqual([]);
    expect(state.stamps).toEqual([]);
    failSave = false;
    local[storageKey] = { version: 1, collections: [{ ...example(), newerField: 'keep' }] };
    await expect(run()).rejects.toThrow();
    expect(local[storageKey]).toMatchObject({ collections: [{ newerField: 'keep' }] });
    store();
    await run();
    expect(state.stamps[0]?.revision).toBe(1);
  });

  it('does not silently evict either side at the 50-list limit', async () => {
    const shared = Array.from({ length: 49 }, (_, n) => example('c' + n));
    store(...shared, example('onlyLocal'));
    for (const list of shared) set(list.id, 1, list);
    set('onlyRemote', 1, example('onlyRemote'));
    expect(await run()).toMatchObject({ count: 49, capacity: 2, conflicts: [] });
    expect(rows().some(c => c.id === 'onlyLocal')).toBe(true);
    expect(database.get('onlyRemote')?.revision).toBe(1);
    expect(calls()).not.toContain('clipWrite');
    await erase('c0');
    expect(await run()).toMatchObject({ count: 50, capacity: 0 });
    expect(database.get('onlyLocal')?.revision).toBe(1);
    expect(rows().some(c => c.id === 'onlyRemote')).toBe(true);
  });
});
