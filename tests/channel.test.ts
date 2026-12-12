import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { importChannel, loadChannel, saveDecision, verifySnapshot, type ChannelSnapshot } from '../src/shared/channel';
import { revisionOf } from '../src/shared/discovery/protocol';

const channel = 'UC' + 'a'.repeat(22);
const first = 'cmPilot0001';
const second = 'cmPilot0002';
const early = '2026-12-10T00:00:00.000Z';
const late = '2026-12-10T00:30:00.000Z';
const source = 'cm.discovery.source.v1';
const file = (data: unknown) => new File([JSON.stringify(data)], 'channel.json');
const undo = async (space = 'dev') => saveDecision(space, '', '', 'undo', (await loadChannel(space))!.undoToken ?? '');

async function snapshot(full = false, channelId = channel): Promise<ChannelSnapshot> {
  const events: ChannelSnapshot['events'] = [];
  for (const [i, itemId] of (full ? [first, second, first] : [first]).entries()) {
    const row = {
      seq: i + 1, generation: 1, publisherId: channelId, feedId: 'youtube:' + channelId, itemId,
      title: ['Original', 'Second', 'Correction'][i]!, kind: 'video' as const, description: 'Offline',
      publishedAt: early, observedAt: i ? late : early, canonicalUrl: 'https://www.youtube.com/watch?v=' + itemId,
    };
    events.push({ ...row, revision: await revisionOf(row) });
  }
  return { schema: 'chaptermind.channel.v1', channelId, observedAt: full ? late : early, events };
}

let db: Record<string, unknown>;
let packaged: unknown;
beforeEach(() => {
  db = {};
  packaged = null;
  let queue = Promise.resolve();
  vi.stubGlobal('navigator', { locks: { request(name: string, work: () => Promise<void>) {
    expect(name).toBe('cm.discovery.commit.v1');
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  } } });
  vi.stubGlobal('chrome', {
    runtime: { getURL: (name: string) => 'chrome-extension://fixture/' + name },
    storage: { local: {
      setAccessLevel: async () => {},
      get: async (key: string) => ({ [key]: structuredClone(db[key]) }),
      set: async (values: Record<string, unknown>) => { Object.assign(db, structuredClone(values)); },
    } },
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    expect(url).toBe('chrome-extension://fixture/discovery-snapshot.json');
    expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    return new Response(JSON.stringify(packaged));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('starts empty and rejects invalid encoding, oversized files and unexpected fields before persistence', async () => {
  expect(await loadChannel('dev')).toBeNull();
  const data = await snapshot();
  for (const bad of [new File([new Uint8Array([255])], 'bad'), new File([' '.repeat(65537)], 'large'),
    file({ ...data, runId: 'abcdef' }), file({ ...data, events: [] })]) {
    await expect(importChannel(bad)).rejects.toThrow();
  }
  expect(db).toEqual({});
});

it('checks content digest, identity, exact watch URL and sequence even for rehashed data', async () => {
  for (const change of [{ publisherId: 'UC' + 'b'.repeat(22) }, { canonicalUrl: 'https://example.invalid/' },
    { seq: 2 }, { generation: 2 }, { observedAt: late }, { title: ' trailing ' }, { extra: 'unexpected' }]) {
    const data = await snapshot();
    const row = data.events[0]!;
    Object.assign(row, change);
    row.revision = await revisionOf(row);
    await expect(verifySnapshot(data)).rejects.toThrow();
  }
  const data = await snapshot();
  data.events[0]!.description = 'Changed';
  await expect(importChannel(file(data))).rejects.toThrow();
  expect(db).toEqual({});
});

it('extends a packaged prefix, rejects forks, rollback and channel changes, and replays idempotently', async () => {
  const initial = await snapshot();
  packaged = initial;
  const full = await snapshot(true);
  expect(await importChannel(file(full))).toBe(true);
  const write = vi.spyOn(chrome.storage.local, 'set');
  expect(await importChannel(file(full))).toBe(false);
  expect(write).not.toHaveBeenCalled();
  const fork = structuredClone(full);
  fork.events[0]!.title = 'Different history';
  fork.events[0]!.revision = await revisionOf(fork.events[0]!);
  for (const bad of [initial, { ...initial, observedAt: late }, fork, await snapshot(true, 'UC' + 'b'.repeat(22))]) {
    await expect(importChannel(file(bad))).rejects.toThrow();
  }
  expect(db[source]).toEqual(full);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await loadChannel('dev'))?.items.map(i => i.title).sort()).toEqual(['Correction', 'Second']);
});

it('serializes competing decisions, scopes flags by Space and unwinds one action at a time', async () => {
  const data = await snapshot();
  await importChannel(file(data));
  const decide = (action: 'useful' | 'known') => saveDecision('dev', first, data.events[0]!.revision, action, 1);
  const claims = await Promise.allSettled([decide('useful'), decide('useful')]);
  expect(claims.map(c => c.status)).toEqual(['fulfilled', 'rejected']);
  await decide('known');
  await expect(decide('known')).rejects.toThrow();
  await expect(undo('finance')).rejects.toThrow();
  expect(await loadChannel('finance')).toMatchObject({ canUndo: false, items: [{ known: false, useful: false }] });
  await importChannel(file(data));
  expect(await loadChannel('dev')).toMatchObject({ canUndo: true, items: [{ known: true, useful: true }] });
  await undo();
  expect(await loadChannel('dev')).toMatchObject({ items: [{ known: false, useful: true }] });
  await undo();
  expect(await loadChannel('dev')).toMatchObject({ canUndo: false, items: [{ known: false, useful: false }] });
  expect(db[source]).toEqual(data);
});

it('resurfaces corrected items and rejects stale or missing subjects and corrupt saved content', async () => {
  const initial = await snapshot();
  await importChannel(file(initial));
  const rev = initial.events[0]!.revision;
  await expect(saveDecision('dev', second, rev, 'known', 1)).rejects.toThrow();
  await saveDecision('dev', first, rev, 'known', 1);
  const full = await snapshot(true);
  await importChannel(file(full));
  await expect(saveDecision('dev', first, rev, 'useful', 1)).rejects.toThrow();
  expect((await loadChannel('dev'))?.items.find(i => i.itemId === first)).toMatchObject({
    known: false, useful: false, title: 'Correction',
  });
  db[source] = { ...full, events: [] };
  await expect(loadChannel('dev')).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects stale undo after a newer action, including an identical re-vote and concurrent undo', async () => {
  const data = await snapshot();
  await importChannel(file(data));
  const rev = data.events[0]!.revision;
  const vote = (action: 'useful' | 'known') => saveDecision('dev', first, rev, action, 1);
  const token = async () => (await loadChannel('dev'))!.undoToken!;
  const pop = (expected: string, space = 'dev') => saveDecision(space, '', '', 'undo', expected);
  await vote('useful');
  const stale = await token();
  await vote('known');
  await expect(pop(stale)).rejects.toThrow();
  const top = await token();
  const results = await Promise.allSettled([pop(top), pop(top)]);
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
  await vote('known');
  await expect(pop(top)).rejects.toThrow();
  await saveDecision('finance', first, rev, 'known', 1);
  await expect(pop(await token(), 'finance')).rejects.toThrow();
  expect(await loadChannel('dev')).toMatchObject({items: [{known: true, useful: true}]});
  expect(await loadChannel('finance')).toMatchObject({items: [{known: true, useful: false}]});
});

it('rejects a stale vote when a title reverts to the original digest in a later event', async () => {
  const data = await snapshot();
  await importChannel(file(data));
  const original = data.events[0]!;
  const changed = {...original, title:'Correction', seq:2, observedAt:late};
  changed.revision = await revisionOf(changed);
  data.events.push(changed, {...original, seq:3, observedAt:late});
  data.observedAt = late;
  await importChannel(file(data));
  await expect(saveDecision('dev', first, original.revision, 'known', 1)).rejects.toThrow();
  await saveDecision('dev', first, original.revision, 'known', 3);
  expect(await loadChannel('dev')).toMatchObject({items:[{known:true}]});
});

it('keeps legacy decisions undoable after restart and rejects a stale undo across a correction', async () => {
  const data = await snapshot();
  await importChannel(file(data));
  const key = 'cm.discovery.decisions.v1.' + JSON.stringify(['dev', channel]);
  db[key] = [{itemId: first, revision: data.events[0]!.revision, action: 'useful'}];
  const old = (await loadChannel('dev'))!.undoToken!;
  db = structuredClone(db);
  expect((await loadChannel('dev'))!.undoToken).toBe(old);
  const tampered = structuredClone(data);
  tampered.events[0]!.title = 'Tampered';
  await expect(importChannel(file(tampered))).rejects.toThrow();
  expect(await loadChannel('dev')).toMatchObject({items: [{title: 'Original', useful: true}]});
  await importChannel(file(await snapshot(true)));
  await expect(saveDecision('dev', '', '', 'undo', old)).rejects.toThrow();
  await undo();
  expect(db[key]).toEqual([]);
});

it('retains a verified v1 rollback prefix, Space decisions and the missed count across imports', async () => {
  const prior = await snapshot();
  const full = await snapshot(true);
  await importChannel(file(prior));
  await saveDecision('dev', first, prior.events[0]!.revision, 'useful', 1);
  const two = { ...full, events: full.events.slice(0, 2) };
  await importChannel(file(two));
  const recovered = { ...two, schema: 'chaptermind.channel.v2', missedSlots: 2, lastMissedAfterSeq: 1 };
  expect(await importChannel(file(recovered))).toBe(true);
  expect(await importChannel(file(recovered))).toBe(false);
  expect(db[source]).toEqual(two);
  const dev = await loadChannel('dev');
  expect(dev?.missedSlots).toBe(2);
  expect(dev?.items.map(i => i.useful)).toEqual([true, false]);
  expect((await loadChannel('other'))?.items.map(i => i.useful)).toEqual([false, false]);
  await saveDecision('dev', second, full.events[1]!.revision, 'known', 2);
  for (const bad of [full, { ...recovered, missedSlots: 1 }, { ...recovered, lastMissedAfterSeq: 0 },
    { ...recovered, lastMissedAfterSeq: 2 }, { ...recovered, missedSlots: 3, lastMissedAfterSeq: 1 }]) {
    await expect(importChannel(file(bad))).rejects.toThrow();
  }
  expect((await loadChannel('dev'))?.items[1]!.known).toBe(true);
  expect(await importChannel(file({ ...recovered, events: full.events }))).toBe(true);
  expect((await loadChannel('dev'))?.items[1]!.known).toBe(true);
  await undo();
  expect((await loadChannel('dev'))?.items[1]!.known).toBe(false);
});

it('validates the missed marker and refuses a fork written by an older client', async () => {
  const prior = await snapshot();
  await importChannel(file(prior));
  expect((await loadChannel('dev'))?.missedSlots).toBe(0);
  const data = { ...prior, schema: 'chaptermind.channel.v2', missedSlots: 1, lastMissedAfterSeq: 0 };
  for (const patch of [{ missedSlots: 0 }, { missedSlots: -1 }, { missedSlots: 1.5 },
    { missedSlots: Number.MAX_SAFE_INTEGER + 1 }, { lastMissedAfterSeq: -1 }, { lastMissedAfterSeq: 2 },
    { lastMissedAfterSeq: undefined }, { lastMissedAfterSeq: null }, { schema: prior.schema },
    { historyGap: true }, { missedSlots: '1' }]) {
    await expect(importChannel(file({ ...data, ...patch }))).rejects.toThrow();
  }
  await importChannel(file(data));
  expect((await loadChannel('dev'))?.missedSlots).toBe(1);
  db[source] = await snapshot(true);
  await expect(loadChannel('dev')).rejects.toThrow();
  await expect(saveDecision('dev', first, prior.events[0]!.revision, 'known', 1)).rejects.toThrow();
  expect(db['cm.discovery.source.v2']).toEqual(data);
});

it('keeps new snapshots private while the policy is pending, missing, or unconfirmed', async () => {
  const local = chrome.storage.local;
  const data = await snapshot();
  const write = vi.spyOn(local, 'set');
  const policy = vi.fn();
  Object.assign(local, { setAccessLevel: undefined });
  await expect(importChannel(file(data))).rejects.toThrow(/trusted storage/);
  Object.assign(local, { setAccessLevel: policy });
  await expect(importChannel(file(data))).rejects.toThrow(/trusted storage/);
  let release!: () => void;
  policy.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
  const importing = importChannel(file(data));
  await vi.waitFor(() => expect(policy).toHaveBeenCalledTimes(2));
  expect(policy).toHaveBeenLastCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  expect(write).not.toHaveBeenCalled();
  release();
  expect(await importing).toBe(true);
  expect(write).toHaveBeenCalledOnce();
});

it('rechecks protection for updates, decisions and Undo, keeping existing data readable', async () => {
  const data = await snapshot();
  const revision = data.events[0]!.revision;
  await importChannel(file(data));
  await saveDecision('dev', first, revision, 'useful', 1);
  const old = structuredClone(db);
  const write = vi.spyOn(chrome.storage.local, 'set');
  const policy = vi.fn().mockRejectedValue(new Error('private details'));
  Object.assign(chrome.storage.local, { setAccessLevel: policy });
  await expect(importChannel(file(await snapshot(true)))).rejects.toThrow(/trusted storage/);
  await expect(saveDecision('dev', first, revision, 'known', 1)).rejects.toThrow(/trusted storage/);
  await expect(undo()).rejects.toThrow(/trusted storage/);
  expect(policy).toHaveBeenCalledTimes(3);
  expect(write).not.toHaveBeenCalled();
  expect(db).toEqual(old);
  expect((await loadChannel('dev'))?.items[0]?.useful).toBe(true);
  policy.mockResolvedValue(undefined);
  await undo();
  expect((await loadChannel('dev'))?.canUndo).toBe(false);
});

it('releases the commit lock on timeout and ignores a late policy reply', async () => {
  const data = await snapshot();
  const write = vi.spyOn(chrome.storage.local, 'set');
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const policy = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => {
    release = resolve;
    entered();
  })).mockResolvedValue(undefined);
  Object.assign(chrome.storage.local, { setAccessLevel: policy });
  vi.useFakeTimers();
  try {
    const failed = expect(importChannel(file(data))).rejects.toThrow(/trusted storage/);
    await waiting;
    await vi.advanceTimersByTimeAsync(5000);
    await failed;
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).not.toHaveBeenCalled();
    expect(await importChannel(file(data))).toBe(true);
    expect(write).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('describes the exact Space decision through hidden items, peer edits and corrections', async () => {
  const data = await snapshot();
  const revision = data.events[0]!.revision;
  await importChannel(file(data));
  await saveDecision('dev', first, revision, 'useful', 1);
  const prior = (await loadChannel('dev'))!;
  expect(prior.undoDescription).toBe('Undo will remove “Useful” from “Original”.');
  await saveDecision('dev', first, revision, 'known', 1);
  const current = (await loadChannel('dev'))!;
  expect(current.items[0]?.known).toBe(true);
  expect(current.undoDescription).toBe('Undo will remove “Already known” from “Original”.');
  expect((await loadChannel('finance'))!.undoDescription).toBe('');
  await expect(saveDecision('dev', '', '', 'undo', prior.undoToken!)).rejects.toThrow();
  await importChannel(file(await snapshot(true)));
  expect((await loadChannel('dev'))!.undoDescription).toBe('Undo will remove “Already known” from an earlier version of “Original”.');
  await undo();
  expect((await loadChannel('dev'))!.undoDescription).toBe('Undo will remove “Useful” from an earlier version of “Original”.');
  await undo();
  expect((await loadChannel('dev'))!.undoDescription).toBe('');
});

it('does not substitute the current title or an identifier for an unavailable revision', async () => {
  await importChannel(file(await snapshot()));
  const key = 'cm.discovery.decisions.v1.' + JSON.stringify(['dev', channel]);
  db[key] = [{itemId: first, revision: 'f'.repeat(64), action: 'known'}];
  expect((await loadChannel('dev'))!.undoDescription)
    .toBe('Undo will remove “Already known” from a listing whose original title is unavailable.');
  await undo();
  expect(db[key]).toEqual([]);
});
