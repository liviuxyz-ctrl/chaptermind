import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { bindSync, refreshAccountClips, refreshAccountLibrary } from '../src/sidepanel/account-sync';
import { bindLibrarySession, syncStateKey } from '../src/shared/account-trash';
import { CLIP_COLLECTIONS_STORAGE_KEY } from '../src/shared/clip-collections';

const events = vi.hoisted(() => ({
  sessions: vi.fn(),
  operations: vi.fn(),
  confirm: vi.fn(),
  sendMessage: vi.fn(async (_msg: unknown): Promise<unknown> => ({ settings: DEFAULT_SETTINGS })),
  entries: [] as unknown[],
}));
vi.mock('../src/sidepanel/components/confirm-dialog', () => ({ confirmAction: events.confirm }));
vi.mock('../src/sidepanel/account', () => ({ librarySession: events.sessions }));
vi.mock('../src/sidepanel/messaging', () => ({ sendMessage: (msg: unknown) => events.sendMessage(msg) }));
vi.mock('../src/shared/kb-storage', () => ({
  getAllEntries: async () => structuredClone(events.entries),
  putSyncedEntry: async () => {},
}));

const account = { id: 'alice', email: 'alice@example.org', expires: Date.now() + 60000 };
const elements = Object.fromEntries(['library-unavailable', 'library-reconnect',
  'account-sync', 'account-enable', 'account-retry', 'account-progress', 'account-ai-toggle',
  'library-progress', 'account-library-toggle', 'library-account-action', 'account-conflicts', 'account-collections', 'account-collections-info'].map(id => [id, {
    textContent: '', hidden: false, disabled: false, onclick: () => {}, children: [] as unknown[],
    classList: { toggle() {} },
    replaceChildren() { this.children = []; },
    append(...nodes: unknown[]) { this.children.push(...nodes); },
  }]));
let saved: Record<string, unknown>;
let bind: ReturnType<typeof bindSync>;
function resumeSharedProfile() {
  saved['cm.sync.active-owner'] = account.id;
  saved[syncStateKey(account.id)] = { enabled: true, accountLibrary: 'active', shareAI: true, items: {},
    watch: { pins: {} }, ...(!saved[CLIP_COLLECTIONS_STORAGE_KEY] ? { clips: { enabled: true, stamps: [] } } : {}) };
  bind(account);
}

beforeEach(() => {
  events.confirm.mockReset().mockResolvedValue(true);
  events.sendMessage.mockReset().mockResolvedValue({ settings: DEFAULT_SETTINGS });
  events.entries = [];
  vi.useFakeTimers();
  saved = {};
  vi.stubGlobal('document', {
    getElementById: (id: string) => elements[id],
    querySelector: (query: string) => elements[query.slice(1)],
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      textContent: '',
      className: '',
      type: '',
      onclick: null as null | (() => void),
      children: [] as unknown[],
      append(...nodes: unknown[]) { this.children.push(...nodes); },
    }),
  });
  vi.stubGlobal('navigator', { locks: { request: async (_key: string, fn: () => Promise<void>) => fn() } });
  const sessionKey = 'chaptermind.account.v1:fixture';
  const session = { [sessionKey]: 'synthetic-only' };
  const storage = (record: Record<string, unknown>) => ({
    get: async () => structuredClone(record),
    set: async (change: object) => { Object.assign(record, structuredClone(change)); },
  });
  vi.stubGlobal('chrome', { storage: { local: storage(saved), session: storage(session) } });
  let clip: { id: string; revision: number; collection: unknown } | undefined;
  events.operations.mockReset().mockImplementation(async (op: string, input: { id: string; collection?: unknown }) => {
    if (op === 'providers') throw new Error('Sync 503');
    if (op === 'index' || op === 'moments') return { items: [] };
    if (op === 'watchIndex' && !(saved[syncStateKey(account.id)] as { enabled?: boolean })?.enabled)
      return { topics: { revision: 0, settings: null }, pins: [] };
    if (op === 'clipIndex') return { collections: clip ? [{ id: clip.id, revision: clip.revision }] : [] };
    if (op === 'clipRead') return clip ?? { id: input.id, collection: null, revision: 0 };
    if (op === 'clipWrite') {
      clip = { id: input.id, collection: input.collection, revision: (clip?.revision ?? 0) + 1 };
      return { revision: clip.revision };
    }
    throw new Error('unexpected operation');
  });
  events.sessions.mockReset().mockImplementation(async (owner: string) => {
    await bindLibrarySession(owner, Date.now() + 60000, sessionKey, session[sessionKey]);
    return Object.assign(events.operations, { check: async () => {} });
  });
  bind = bindSync(async () => {}, async () => {});
});

it('distinguishes an unreachable account from a signed-out Library and clears stale retry actions', () => {
  const state = vi.fn(), retry = vi.fn();
  const show = bindSync(async () => {}, async () => {}, state);
  show(null, { state: 'offline', retry });
  expect(elements['library-unavailable']!.hidden).toBe(false);
  expect(state).toHaveBeenLastCalledWith('offline');
  elements['library-reconnect']!.onclick();
  expect(retry).toHaveBeenCalledOnce();
  show(null, { state: 'switched' });
  expect(state).toHaveBeenLastCalledWith('switched');
  expect(elements['library-unavailable']!.hidden).toBe(true);
  expect(elements['library-reconnect']!.onclick).toBeNull();
  show(null);
  expect(state).toHaveBeenLastCalledWith('guest');
  expect(events.sessions).not.toHaveBeenCalled();
});

afterEach(() => {
  bind(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('opens the account Library automatically without enabling providers or sharing profile data', async () => {
  bind(account);
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith(account.id, expect.objectContaining({ check: expect.any(Function) }));
  const refresh = ['index', 'moments', 'watchIndex', 'clipIndex'];
  expect(events.operations.mock.calls.map(([op]) => op)).toEqual([...refresh, ...refresh]);
  expect(elements['account-progress']!.textContent).toContain('Topics & pins');
  expect(elements['account-collections']!.textContent).toBe('Pause collection sync');
  expect(saved[syncStateKey(account.id)]).toMatchObject({
    watch: { accountOnly: true, pins: {} }, clips: { accountOnly: true, enabled: true, stamps: [] },
  });
  expect(elements['account-enable']!.textContent).toBe('Include local data and AI keys');
  expect(elements['account-progress']!.textContent).toContain('Account Library only');
  expect(elements['library-account-action']!.textContent).toBe('Refresh');
  expect(elements['account-library-toggle']!.textContent).toBe('Pause Library');
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false, accountLibrary: 'active' });
  elements['account-library-toggle']!.onclick();
  await refreshAccountLibrary();
  events.sessions.mockClear();
  bind(null);
  bind(account);
  await refreshAccountLibrary();
  await vi.advanceTimersByTimeAsync(90000);
  expect(events.sessions).not.toHaveBeenCalled();
  expect(elements['library-account-action']!.textContent).toBe('Resume Library');
  elements['library-account-action']!.onclick();
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith(account.id, expect.objectContaining({ check: expect.any(Function) }));
  expect(events.operations.mock.calls.every(([op]) => refresh.includes(op))).toBe(true);
});

it('allows just the signed-in Library and AI without activating local profile sharing', async () => {
  bind(account);
  await refreshAccountLibrary();
  expect(elements['account-ai-toggle']!.textContent).toBe('Sync AI connections');
  events.operations.mockClear();
  await elements['account-ai-toggle']!.onclick();
  await refreshAccountLibrary();
  expect([...new Set(events.operations.mock.calls.map(([op]) => op))]).toEqual(['providers','index','moments','watchIndex','clipIndex']);
  // A transient vault failure must not lose the enrollment intent or enable other sync.
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false, shareAI: true, enrollingAI: true });
  expect(elements['account-ai-toggle']!.textContent).toBe('Pause AI sync');
  events.operations.mockClear();
  await elements['account-ai-toggle']!.onclick();
  await refreshAccountLibrary();
  expect(new Set(events.operations.mock.calls.map(([op]) => op))).toEqual(new Set(['index','moments','watchIndex','clipIndex']));
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false, shareAI: false, enrollingAI: false });
});

it('does not look up private clip or pin identifiers on a new account and honors collection pause', async () => {
  const snapshot = { version: 1, collections: [{ id: 'keeplocal', name: 'Private', createdAt: 1, updatedAt: 1, items: [] }] };
  saved[CLIP_COLLECTIONS_STORAGE_KEY] = structuredClone(snapshot);
  saved.chaptermind_protected_spans = { oldprivate1: { updatedAt: 1, spans: [{ id: 'p', startSec: 1, endSec: 10 }] } };
  bind(account);
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.every(([op]) => ['index','moments','clipIndex','watchIndex'].includes(op))).toBe(true);
  expect(saved[CLIP_COLLECTIONS_STORAGE_KEY]).toEqual(snapshot);
  expect(elements['account-progress']!.textContent).toContain('Browser-only topics or pins');
  expect(elements['account-progress']!.textContent).toContain('browser-only list');
  elements['account-collections']!.onclick();
  await refreshAccountLibrary();
  expect(elements['account-collections']!.textContent).toBe('Resume collection sync');
  events.operations.mockClear();
  bind(null);
  bind(account);
  await refreshAccountClips();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.map(([op]) => op)).not.toContain('clipIndex');
  elements['account-collections']!.onclick();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.map(([op]) => op)).toContain('clipIndex');
  expect(events.operations.mock.calls.map(([op]) => op)).not.toContain('clipRead');
  expect(saved[CLIP_COLLECTIONS_STORAGE_KEY]).toEqual(snapshot);
});

it('does not resume provider sharing on a Library-only resume or with another owner', async () => {
  bind(account);
  await refreshAccountLibrary();
  await elements['account-ai-toggle']!.onclick();
  await refreshAccountLibrary();
  elements['account-library-toggle']!.onclick();
  await refreshAccountLibrary();
  expect(elements['account-ai-toggle']!.hidden).toBe(true);
  events.operations.mockClear();
  elements['account-library-toggle']!.onclick();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.some(([op]) => op === 'providers')).toBe(false);
  bind({ ...account, id: 'bob' });
  await refreshAccountLibrary();
  expect(elements['account-ai-toggle']!.textContent).toBe('Sync AI connections');
  expect(events.operations.mock.calls.some(([op]) => op === 'providers')).toBe(false);
});

it('honors an older pause and does not restart providers on Library-only resume', async () => {
  saved['cm.sync.active-owner'] = account.id;
  saved[syncStateKey(account.id)] = { enabled: false, items: {}, watch: { pins: {} }, clips: { enabled: true, stamps: [] } };
  bind(account);
  await refreshAccountLibrary();
  expect(events.sessions).not.toHaveBeenCalled();
  elements['library-account-action']!.onclick();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.map(([op]) => op)).toEqual(['index', 'moments', 'index', 'moments']);
  expect(elements['account-collections']!.hidden).toBe(true);
});

it('switches cleanly to another account in Account-only mode without sharing providers or local data, and honors Pause', async () => {
  resumeSharedProfile();
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith(account.id, expect.objectContaining({ check: expect.any(Function) }));
  expect(elements['account-enable']!.textContent).toBe('Pause sync');
  bind(null);
  events.sessions.mockClear();
  events.operations.mockClear();
  bind({ ...account, id: 'bob' });
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith('bob', expect.objectContaining({ check: expect.any(Function) }));
  expect(events.operations.mock.calls.some(([op]) => op === 'providers')).toBe(false);
  expect(saved['cm.sync.active-owner']).toBe('bob');
  expect(saved[syncStateKey('bob')]).toMatchObject({ enabled: false, shareAI: false, accountLibrary: 'active' });
  bind(account);
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith(account.id, expect.objectContaining({ check: expect.any(Function) }));
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false, shareAI: false, accountLibrary: 'active' });
  elements['account-library-toggle']!.onclick();
  await refreshAccountLibrary();
  events.sessions.mockClear();
  await vi.advanceTimersByTimeAsync(90000);
  expect(events.sessions).not.toHaveBeenCalled();
});

it('reports a partial state and keeps the Library moving while AI is unavailable', async () => {
  resumeSharedProfile();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.map(([op]) => op)).toEqual([
    'providers', 'index', 'moments', 'watchIndex', 'clipIndex',
    'providers', 'index', 'moments', 'watchIndex', 'clipIndex',
  ]);
  expect(elements['library-progress']!.textContent).toContain('Partial sync');
  expect(elements['account-progress']!.textContent).toContain('AI sync pending');
  expect(elements['account-progress']!.textContent).toContain('Topics and pins pending');
  expect(elements['account-progress']!.textContent).toContain('0 collections');
  expect(elements['account-retry']!.hidden).toBe(false);
  bind(null);
  await vi.advanceTimersByTimeAsync(90000);
  expect(events.sessions).toHaveBeenCalledTimes(2);
  expect(elements['library-progress']!.textContent).toBe('');
});

it('coalesces repeated manual refreshes during a slow request, then refreshes on its own', async () => {
  resumeSharedProfile();
  await Promise.all([refreshAccountLibrary(), refreshAccountLibrary(), refreshAccountLibrary()]);
  expect(events.sessions).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(45000);
  expect(events.sessions).toHaveBeenCalledTimes(3);
});

it('keeps pre-existing lists local until expressly included and stops refreshing on pause', async () => {
  saved[CLIP_COLLECTIONS_STORAGE_KEY] = { version: 1, collections: [
    { id: 'existing', name: 'Existing', createdAt: 1, updatedAt: 2, items: [] },
  ] };
  resumeSharedProfile();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.some(([op]) => op === 'clipIndex')).toBe(false);
  expect(elements['account-collections']!.textContent).toBe('Include clip collections');
  expect(elements['account-collections-info']!.textContent).toContain('existing and future');
  events.sessions.mockClear();
  await refreshAccountClips();
  expect(events.sessions).not.toHaveBeenCalled();
  elements['account-collections']!.onclick();
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.filter(([op]) => op === 'clipWrite')).toHaveLength(1);
  expect(elements['account-collections']!.textContent).toBe('Pause collection sync');
  elements['account-collections']!.onclick();
  await refreshAccountLibrary();
  events.operations.mockClear();
  await refreshAccountClips();
  expect(events.operations).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(45000);
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.some(([op]) => op === 'clipIndex')).toBe(false);
  expect(events.operations.mock.calls.some(([op]) => op === 'index')).toBe(true);
});

it('does not silently enable collections on a previously opted-in Library profile', async () => {
  saved[syncStateKey(account.id)] = { enabled: true, items: {}, watch: { pins: {} } };
  bind(account);
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.some(([op]) => op === 'clipIndex')).toBe(false);
  expect(elements['account-collections']!.textContent).toBe('Include clip collections');
});

it('allows switching between multiple accounts in one browser profile while keeping each in safe Account-only mode', async () => {
  resumeSharedProfile();
  await refreshAccountLibrary();
  bind(null);
  events.operations.mockClear();
  saved[syncStateKey('bob')] = { enabled: true, shareAI: true, items: {}, watch: { pins: {} }, clips: { enabled: true, stamps: [] } };
  bind({ ...account, id: 'bob' });
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.some(([op]) => op === 'providers')).toBe(false);
  expect(saved['cm.sync.active-owner']).toBe('bob');
  expect(saved[syncStateKey('bob')]).toMatchObject({ enabled: false, shareAI: false, accountLibrary: 'active' });
  expect(elements['account-enable']!.hidden).toBe(false);
  expect(elements['account-progress']!.textContent).toContain('Account Library only');
  bind(account);
  await refreshAccountLibrary();
  expect(saved['cm.sync.active-owner']).toBe(account.id);
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false, shareAI: false, accountLibrary: 'active' });
  expect(elements['account-progress']!.textContent).toContain('Account Library only');
});

it('asks for confirmation with the signed-in destination before including any local data', async () => {
  bind(account);
  await refreshAccountLibrary();
  events.confirm.mockResolvedValueOnce(false);
  await elements['account-enable']!.onclick();
  await refreshAccountLibrary();
  expect(events.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining(account.email) }));
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false });
  expect(events.operations.mock.calls.some(([op]) => op === 'providers')).toBe(false);
  await elements['account-enable']!.onclick();
  await refreshAccountLibrary();
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: true, shareAI: true });
});

it('discards a pending opt-in when an account changes mid-dialog', async () => {
  bind(account);
  await refreshAccountLibrary();
  events.operations.mockClear();
  events.confirm.mockImplementationOnce(async () => { bind({ ...account, id: 'other' }); return true; });
  await elements['account-enable']!.onclick();
  await refreshAccountLibrary();
  expect(saved['cm.sync.active-owner']).toBe('other');
  expect(saved[syncStateKey('other')]).toMatchObject({ enabled: false, accountLibrary: 'active' });
  expect(saved[syncStateKey(account.id)]).toMatchObject({ enabled: false });
  expect(events.operations.mock.calls.some(([op]) => op === 'providers')).toBe(false);
});

it('shows review actions for drifted newAccountVideos and deduplicates skip diagnostic logs across refreshes', async () => {
  const videoId = 'drifted0001';
  events.entries = [{
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: 'Drifted Video',
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 120,
    savedAt: 1000,
    updatedAt: 2000,
    aiProviderUsed: 'openai:gpt-4.1-mini',
    tldr: 'Summary',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [],
  }];
  saved['cm.sync.active-owner'] = account.id;
  saved[syncStateKey(account.id)] = {
    enabled: false,
    accountLibrary: 'active',
    items: {},
    newAccountVideos: { [videoId]: 'stale-hash-from-before-fix' },
  };
  bind(account);
  await refreshAccountLibrary();
  // Two passes ran (initial + manual refresh), but the identical skip diagnostic was logged only once.
  const logCalls = events.sendMessage.mock.calls.filter(
    ([msg]) => (msg as { type?: string })?.type === 'LOGS_APPEND'
  );
  expect(logCalls).toHaveLength(1);
  expect(logCalls[0]![0]).toMatchObject({
    type: 'LOGS_APPEND',
    scope: 'system',
    level: 'warn',
    message: 'Library sync skipped 1 video: hash-mismatch',
    videoId,
  });
  expect(elements['account-progress']!.textContent).toContain('1 to review in Account');
  const reviewCard = elements['account-conflicts']!.children[0] as { children: Array<{ textContent: string; onclick?: () => void }> };
  expect(reviewCard.children.map(c => c.textContent)).toContain('Sync to account');
  expect(reviewCard.children.map(c => c.textContent)).toContain('Keep on this device only');
});
