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
const undo = (space = 'dev') => saveDecision(space, '', '', 'undo');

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
  const decide = (action: 'useful' | 'known') => saveDecision('dev', first, data.events[0]!.revision, action);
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
  await expect(saveDecision('dev', second, rev, 'known')).rejects.toThrow();
  await saveDecision('dev', first, rev, 'known');
  const full = await snapshot(true);
  await importChannel(file(full));
  await expect(saveDecision('dev', first, rev, 'useful')).rejects.toThrow();
  expect((await loadChannel('dev'))?.items.find(i => i.itemId === first)).toMatchObject({
    known: false, useful: false, title: 'Correction',
  });
  db[source] = { ...full, events: [] };
  await expect(loadChannel('dev')).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
