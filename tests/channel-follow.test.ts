import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHANNEL_ALARM, CHANNEL_MESSAGES, checkChannelFile, refreshFromWorker } from '../src/shared/channel-follow';
import { refreshChannelFile } from '../src/shared/channel-link';

vi.mock('../src/shared/channel-link', () => ({ refreshChannelFile: vi.fn() }));
const read = vi.mocked(refreshChannelFile);
const get = vi.fn();
const clear = vi.fn();
const create = vi.fn();
const message = vi.fn();
const close = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('chrome', { alarms: { get, clear, create } });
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

it.each(['permission', 'unavailable', 'invalid', 'unlinked'] as const)('clears only its own alarm when %s', async state => {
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
});
