import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHANNEL_ALARM, CHANNEL_MESSAGES, checkChannelFile, refreshFromWorker } from '../src/shared/channel-follow';
import { FILE_ISSUE_KEY, watchFileIssue } from '../src/shared/channel-file-state';
import { refreshChannelFile } from '../src/shared/channel-link';

vi.mock('../src/shared/channel-link', () => ({ refreshChannelFile: vi.fn() }));
const read = vi.mocked(refreshChannelFile);
const get = vi.fn();
const clear = vi.fn();
const create = vi.fn();
const message = vi.fn();
const close = vi.fn();
const local = { get: vi.fn(), set: vi.fn(), remove: vi.fn() };
const onChanged = { addListener: vi.fn(), removeListener: vi.fn() };

beforeEach(() => {
  vi.resetAllMocks();
  local.get.mockResolvedValue({});
  vi.stubGlobal('chrome', { storage: { local, onChanged }, alarms: { get, clear, create } });
  vi.stubGlobal('navigator', { locks: { request: async (_name: string, operation: () => Promise<unknown>) => operation() } });
  vi.stubGlobal('fetch', vi.fn());
  vi.stubGlobal('BroadcastChannel', class {
    constructor(name: string) { expect(name).toBe(CHANNEL_MESSAGES); }
    postMessage = message;
    close = close;
  });
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('does not schedule work, write or broadcast on an unlinked profile', async () => {
  read.mockResolvedValue('unlinked');
  await refreshFromWorker();
  expect(create).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(local.set).not.toHaveBeenCalled();
  expect(local.remove).not.toHaveBeenCalled();
  expect(message).not.toHaveBeenCalled();
});

it('checks only the local file, schedules once, and announces a changed snapshot without its contents', async () => {
  read.mockResolvedValueOnce('updated').mockResolvedValue('unchanged');
  await refreshFromWorker();
  expect(create).toHaveBeenCalledWith(CHANNEL_ALARM, { periodInMinutes: 1 });
  expect(message).toHaveBeenCalledWith({ type: 'channel-file', status: 'updated' });
  expect(close).toHaveBeenCalledOnce();
  get.mockResolvedValue({ name: CHANNEL_ALARM });
  await refreshFromWorker();
  expect(create).toHaveBeenCalledOnce();
  expect(message).toHaveBeenCalledOnce();
});

it.each(['permission', 'unavailable', 'invalid', 'policy', 'unlinked'] as const)('clears only its own alarm when %s', async state => {
  get.mockResolvedValue({ name: CHANNEL_ALARM });
  read.mockResolvedValue(state);
  expect(await checkChannelFile()).toBe(state);
  expect(clear).toHaveBeenCalledExactlyOnceWith(CHANNEL_ALARM);
  expect(create).not.toHaveBeenCalled();
});

it('reports manual checks when background scheduling fails', async () => {
  read.mockResolvedValue('unchanged');
  create.mockRejectedValue(new Error('alarms unavailable'));
  expect(await checkChannelFile()).toBe('manual');
  expect(local.set).toHaveBeenCalledExactlyOnceWith({ [FILE_ISSUE_KEY]: 'manual' });
});

it.each(['permission', 'unavailable', 'invalid'] as const)('persists only the %s reason across worker checks', async issue => {
  read.mockResolvedValue(issue);
  await refreshFromWorker();
  local.get.mockResolvedValue({ [FILE_ISSUE_KEY]: issue });
  await refreshFromWorker();
  expect(local.set).toHaveBeenCalledExactlyOnceWith({ [FILE_ISSUE_KEY]: issue });
  expect(create).not.toHaveBeenCalled();
});

it.each(['updated', 'unchanged', 'unlinked'] as const)('clears a stale issue on %s', async state => {
  local.get.mockResolvedValue({ [FILE_ISSUE_KEY]: 'permission' });
  read.mockResolvedValue(state);
  await refreshFromWorker();
  expect(local.remove).toHaveBeenCalledExactlyOnceWith(FILE_ISSUE_KEY);
  expect(local.set).not.toHaveBeenCalled();
});

it('does not mask a failed check if local storage is full', async () => {
  local.set.mockRejectedValue(new Error('quota'));
  read.mockResolvedValue('invalid');
  await refreshFromWorker();
  expect(message).toHaveBeenCalledWith({ type: 'channel-file', status: 'invalid' });
});

it('prefers newer changes to a late initial read and never renders arbitrary storage text', async () => {
  const node = { setAttribute: vi.fn() } as unknown as HTMLElement;
  local.get.mockResolvedValue({ [FILE_ISSUE_KEY]: 'invalid' });
  const unsubscribe = watchFileIssue(node);
  const listener = onChanged.addListener.mock.calls[0]![0];
  const change = (newValue?: string, area = 'local') => listener({ [FILE_ISSUE_KEY]: { newValue } }, area);
  change('permission');
  await Promise.resolve();
  expect(node.textContent).toContain('Follow file');
  change('invalid', 'sync');
  expect(node.textContent).toContain('Follow file');
  change('unavailable');
  expect(node.textContent).toContain('Check now');
  change('constructor');
  expect(node.hidden).toBe(true);
  change('manual');
  expect(node.hidden).toBe(false);
  change();
  expect(node.hidden).toBe(true);
  expect(node.textContent).toBe('');
  unsubscribe();
  expect(onChanged.removeListener).toHaveBeenCalledWith(listener);
  expect(read).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});
