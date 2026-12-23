import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { bindSync, refreshAccountLibrary } from '../src/sidepanel/account-sync';

const events = vi.hoisted(() => ({ sessions: vi.fn(), operations: vi.fn() }));
vi.mock('../src/sidepanel/account', () => ({ librarySession: events.sessions }));
vi.mock('../src/sidepanel/messaging', () => ({ sendMessage: async () => ({ settings: DEFAULT_SETTINGS }) }));
vi.mock('../src/shared/kb-storage', () => ({ getAllEntries: async () => [] }));

const account = { id: 'alice', email: 'alice@example.org', expires: Date.now() + 60000 };
const elements = Object.fromEntries(['account-sync', 'account-enable', 'account-retry', 'account-progress',
  'library-progress', 'account-conflicts'].map(id => [id, {
    textContent: '', hidden: false, disabled: false, onclick: () => {}, classList: { toggle() {} }, replaceChildren() {},
  }]));
let saved: Record<string, unknown>;
let bind: ReturnType<typeof bindSync>;
beforeEach(() => {
  vi.useFakeTimers();
  saved = {};
  vi.stubGlobal('document', {
    getElementById: (id: string) => elements[id],
    querySelector: (query: string) => elements[query.slice(1)],
  });
  vi.stubGlobal('navigator', { locks: { request: async (_key: string, fn: () => Promise<void>) => fn() } });
  vi.stubGlobal('chrome', { storage: { local: { get: async () => structuredClone(saved),
    set: async (change: object) => { Object.assign(saved, structuredClone(change)); } } } });
  events.operations.mockReset().mockImplementation(async (op: string) => {
    if (op === 'providers') throw new Error('Sync 503');
    if (op === 'index' || op === 'moments') return { items: [] };
    throw new Error('unexpected operation');
  });
  events.sessions.mockReset().mockResolvedValue(Object.assign(events.operations, { check: async () => {} }));
  bind = bindSync(async () => {}, async () => {});
});

afterEach(() => {
  bind(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('stays local until enabled, resumes only for the same owner, and honors Pause', async () => {
  bind(account);
  await refreshAccountLibrary();
  expect(events.sessions).not.toHaveBeenCalled();
  expect(elements['account-enable']!.textContent).toBe('Enable account sync');
  bind(account, true);
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith(account.id);
  expect(elements['account-enable']!.textContent).toBe('Pause sync');
  bind(null);
  events.sessions.mockClear();
  saved['cm.sync.1.bob'] = { enabled: true, items: {} };
  bind({ ...account, id: 'bob' });
  await refreshAccountLibrary();
  expect(events.sessions).not.toHaveBeenCalled();
  bind(account);
  await refreshAccountLibrary();
  expect(events.sessions).toHaveBeenCalledWith(account.id);
  elements['account-enable']!.onclick();
  await refreshAccountLibrary();
  events.sessions.mockClear();
  await vi.advanceTimersByTimeAsync(90000);
  expect(events.sessions).not.toHaveBeenCalled();
});

it('reports a partial state and keeps the Library moving while AI is unavailable', async () => {
  bind(account, true);
  await refreshAccountLibrary();
  expect(events.operations.mock.calls.map(([op]) => op)).toEqual([
    'providers', 'index', 'moments', 'watchIndex', 'providers', 'index', 'moments', 'watchIndex',
  ]);
  expect(elements['library-progress']!.textContent).toContain('Partial sync');
  expect(elements['account-progress']!.textContent).toContain('AI sync pending');
  expect(elements['account-progress']!.textContent).toContain('Topics and pins pending');
  expect(elements['account-retry']!.hidden).toBe(false);
  bind(null);
  await vi.advanceTimersByTimeAsync(90000);
  expect(events.sessions).toHaveBeenCalledTimes(2);
  expect(elements['library-progress']!.textContent).toBe('');
});

it('coalesces repeated manual refreshes during a slow request, then refreshes on its own', async () => {
  bind(account, true);
  await Promise.all([refreshAccountLibrary(), refreshAccountLibrary(), refreshAccountLibrary()]);
  expect(events.sessions).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(45000);
  expect(events.sessions).toHaveBeenCalledTimes(3);
});
