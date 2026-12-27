import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { currentOwner, bindLibrarySession, syncStateKey, syncOwnerKey } from '../src/shared/account-trash';
import { markSignedEdit, signedEdits } from '../src/shared/account-edits';
import { updateProtectedSpan, replaceProtectedSpans } from '../src/background/services/protected-spans-store';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { localTopics, topicsVersion, type Topics, type WatchState } from '../src/shared/account-watch';
import { PROTECTED_SPANS_STORAGE_KEY, type ProtectedSpan } from '../src/shared/protected-spans';
import { readPins, syncWatch } from '../src/sidepanel/watch-sync';

// Offline contracts for the signed-in edit boundary. No external service or browser profile.
const owner = 'user_watch_fixture', accountKey = 'chaptermind.account.v1:fixture';
const video = 'saved000001', storeKey = syncStateKey(owner);
const pin: ProtectedSpan = { id: '00-60', startSec: 0, endSec: 60 };
const oldTopics = localTopics(DEFAULT_SETTINGS);
const nextTopics = { ...oldTopics, topicsIgnore: [...oldTopics.topicsIgnore, 'older hardware'] };
let local: Record<string, unknown>, session: Record<string, unknown>, state: WatchState;
let topics: Topics, remote: Topics | null, revision: number, pins: ProtectedSpan[], log: string[];
const check = () => {};
const call = Object.assign(async (op: string, values: object = {}) => {
  log.push(op);
  if (op === 'watchIndex') return { topics: { settings: remote, revision: remote ? 1 : 0 },
    pins: pins.length ? [{ video, revision }] : [] };
  if (op === 'setTopics') { remote = (values as { settings: Topics }).settings; return { revision: 1 }; }
  if ((values as { video: string }).video !== video) throw Error('unapproved identifier');
  if (op === 'watchPins') return { revision, video, spans: pins };
  if (op !== 'setPins') throw Error('unexpected operation');
  pins = (values as { spans: ProtectedSpan[] }).spans;
  return { revision: ++revision };
}, { check: async () => {} });
const sync = async () => syncWatch(call, owner, state, check, {
  readPins, topics: async () => topics,
  savePins: (owner, previous, video, spans) => replaceProtectedSpans(owner, video, previous, spans),
  saveTopics: async (account, previous, fresh) => {
    if (account !== await currentOwner() || await topicsVersion(topics) !== previous) throw Error('stale');
    return topics = fresh;
  },
});

beforeEach(async () => {
  pins = []; revision = 0; topics = oldTopics; remote = null; log = [];
  state = { accountOnly: true, pins: {} };
  local = { [syncOwnerKey]: owner, [storeKey]: { enabled: false, accountLibrary: 'active', watch: state } };
  session = { [accountKey]: 'unit-only' };
  const area = (obj: Record<string, unknown>) => ({
    get: async () => structuredClone(obj),
    set: async (changes: object) => { Object.assign(obj, structuredClone(changes)); },
  });
  vi.stubGlobal('chrome', { storage: { local: area(local), session: area(session) },
    runtime: { sendMessage: async () => {} }, tabs: { query: async () => [] } });
  await bindLibrarySession(owner, Date.now() + 60_000, accountKey, 'unit-only');
});
afterEach(() => vi.unstubAllGlobals());

it('pulls account pins and topics on an untouched profile, then follows a removal', async () => {
  pins = [pin]; revision = 1; remote = nextTopics;
  expect(await sync()).toMatchObject({ pending: 0, changed: 2 });
  expect(topics).toEqual(remote);
  expect((await readPins()).stored[video]?.spans).toEqual([pin]);
  pins = []; revision++;
  expect(await sync()).toMatchObject({ pending: 0, changed: 1 });
  expect((await readPins()).stored[video]).toBeUndefined();
  expect(log.some(op => op.startsWith('set'))).toBe(false);
});

it('syncs a pin made by the signed-in editor and only a deliberate unpin of that revision', async () => {
  await updateProtectedSpan(video, pin, true);
  expect(await sync()).toMatchObject({ pending: 0, changed: 1 });
  expect(pins).toEqual([pin]);
  await updateProtectedSpan(video, pin, false);
  expect(await sync()).toMatchObject({ pending: 0, changed: 1 });
  expect(pins).toEqual([]);
  expect(log.filter(op => op === 'setPins')).toHaveLength(2);
});

it('keeps existing topics, unrelated pin identifiers and owner changes out of uploads', async () => {
  topics = nextTopics;
  local[PROTECTED_SPANS_STORAGE_KEY] = { preexist001: { updatedAt: 1, spans: [pin] } };
  local[syncOwnerKey] = 'other';
  await updateProtectedSpan(video, pin, true);
  local[syncOwnerKey] = owner;
  expect(await sync()).toMatchObject({ pending: 0, changed: 0, localOnly: 3 });
  expect(log).toEqual(['watchIndex']);
  expect(topics).toEqual(nextTopics);
});

it('does not send an older or edited-again record with an outstanding edit approval', async () => {
  const prior = await topicsVersion(topics), after = await topicsVersion(nextTopics);
  Object.assign(local, await markSignedEdit({ area: 'topics', id: 'topics', before: prior, after, empty: true }));
  expect(await (await signedEdits('topics', owner))('topics', after)).toBe(true);
  expect(await (await signedEdits('topics', 'other'))('topics', after)).toBe(false);
  expect(await (await signedEdits('topics', owner))('topics', prior)).toBe(false);
  topics = { ...nextTopics, hideIgnoredChapters: true };
  await sync();
  expect(log).toEqual(['watchIndex']);
  topics = nextTopics;
  expect(await sync()).toMatchObject({ pending: 0, changed: 1 });
  expect(remote).toEqual(nextTopics);
});

it('leaves guest edits and paused edits on the device', async () => {
  session[accountKey] = 'changed';
  await updateProtectedSpan(video, pin, true);
  session[accountKey] = 'unit-only';
  await sync();
  expect(log).toEqual(['watchIndex']);
  Object.assign(local[storeKey] as object, { accountLibrary: 'paused' });
  await updateProtectedSpan('another0001', pin, true);
  Object.assign(local[storeKey] as object, { accountLibrary: 'active' });
  await sync();
  expect(log).toEqual(['watchIndex','watchIndex']);
});
