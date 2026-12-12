import { ChannelPolicyError } from '../src/shared/channel-policy';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pickChannelFile, refreshChannelFile, supportsChannelLink, unlinkChannelFile } from '../src/shared/channel-link';

const commit = vi.hoisted(() => vi.fn(async (_file: File) => true));
vi.mock('../src/shared/channel', () => ({ importChannel: commit }));

function handle() {
  const file = new File(['{}'], 'channel.json');
  return {
    kind: 'file', getFile: vi.fn(async () => file), queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(), createWritable: vi.fn(),
  };
}

const picker = vi.fn<() => Promise<ReturnType<typeof handle>[]>>();
let row: unknown;
let abortWrite: boolean;
beforeEach(() => {
  row = undefined;
  abortWrite = false;
  picker.mockReset();
  commit.mockReset();
  vi.stubGlobal('window', { showOpenFilePicker: picker });
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected request'); }));
  // Model IndexedDB's request vs transaction completion distinctly. Handles keep their methods.
  vi.stubGlobal('indexedDB', { open() {
    const db = {
      close() {},
      transaction() {
        let next: unknown;
        const tx = {
          objectStore: () => ({
            get: () => ({ result: row }),
            put: (value: unknown) => { next = value; return {}; },
          }),
          onabort() {}, oncomplete() {},
        };
        queueMicrotask(() => {
          if (next && abortWrite) return tx.onabort();
          if (next) row = next;
          tx.oncomplete();
        });
        return tx;
      },
    };
    const request = { result: db, onsuccess() {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  } });
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('opens under activation, revalidates every read, and forgets the handle on unlink', async () => {
  expect(supportsChannelLink()).toBe(true);
  expect(await refreshChannelFile()).toBe('unlinked');
  const source = handle();
  picker.mockResolvedValue([source]);
  const pending = pickChannelFile();
  expect(picker).toHaveBeenCalledWith(expect.objectContaining({ multiple: false }));
  expect(await pending).toBe('linked');
  expect(commit).toHaveBeenCalledWith(await source.getFile.mock.results[0]!.value);
  commit.mockResolvedValueOnce(false);
  expect(await refreshChannelFile()).toBe('unchanged');
  expect(await refreshChannelFile()).toBe('updated');
  expect(commit).toHaveBeenCalledTimes(3);
  expect(source.queryPermission).toHaveBeenCalledWith({ mode: 'read' });
  expect(source.createWritable).not.toHaveBeenCalled();
  await unlinkChannelFile();
  expect(await refreshChannelFile()).toBe('unlinked');
  expect(row).not.toHaveProperty('handle');
});

it('never prompts on refresh, including revocation during getFile', async () => {
  const source = handle();
  picker.mockResolvedValue([source]);
  await pickChannelFile();
  source.queryPermission.mockResolvedValueOnce('prompt').mockResolvedValueOnce('denied');
  expect(await refreshChannelFile()).toBe('permission');
  expect(await refreshChannelFile()).toBe('permission');
  expect(source.getFile).toHaveBeenCalledTimes(1);
  source.queryPermission.mockResolvedValueOnce('granted').mockResolvedValueOnce('denied');
  expect(await refreshChannelFile()).toBe('permission');
  expect(source.requestPermission).not.toHaveBeenCalled();
  expect(commit).toHaveBeenCalledTimes(1);
});

it('keeps the previous link on picker cancellation, rejected import or storage abort', async () => {
  const source = handle();
  picker.mockResolvedValueOnce([source]);
  await pickChannelFile();
  picker.mockRejectedValueOnce(new DOMException('private', 'AbortError'));
  expect(await pickChannelFile()).toBe('cancelled');
  picker.mockResolvedValue([handle()]);
  commit.mockRejectedValueOnce(new Error('private'));
  await expect(pickChannelFile()).rejects.toThrow(/^Could not link the file\. Select a readable, valid channel snapshot\.$/);
  abortWrite = true;
  await expect(pickChannelFile()).rejects.toThrow('Could not link');
  await expect(unlinkChannelFile()).rejects.toThrow('Could not remove');
  expect(await refreshChannelFile()).toBe('updated');
  expect(source.getFile).toHaveBeenCalledTimes(2);
  source.getFile.mockRejectedValueOnce(new Error('private'));
  expect(await refreshChannelFile()).toBe('unavailable');
  commit.mockRejectedValueOnce(new Error('invalid'));
  expect(await refreshChannelFile()).toBe('invalid');
});

it('does not resurrect a removed link from a picker left open in another tab', async () => {
  let select!: (files: ReturnType<typeof handle>[]) => void;
  picker.mockReturnValue(new Promise(resolve => { select = resolve; }));
  const pending = pickChannelFile();
  await unlinkChannelFile();
  select([handle()]);
  expect(await pending).toBe('cancelled');
  expect(commit).not.toHaveBeenCalled();
  expect(await refreshChannelFile()).toBe('unlinked');
});

it('serializes a slow refresh and unlink across callers', async () => {
  const source = handle();
  picker.mockResolvedValueOnce([source]);
  await pickChannelFile();
  let finish!: (file: File) => void;
  source.getFile.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const reading = refreshChannelFile();
  await vi.waitFor(() => expect(source.getFile).toHaveBeenCalledTimes(2));
  const removing = unlinkChannelFile();
  const after = refreshChannelFile();
  finish(new File(['{}'], 'channel.json'));
  expect(await reading).toBe('updated');
  await removing;
  expect(await after).toBe('unlinked');
});

it('fails closed without picker support', async () => {
  vi.stubGlobal('window', {});
  expect(supportsChannelLink()).toBe(false);
  await expect(pickChannelFile()).rejects.toThrow('unavailable');
  expect(commit).not.toHaveBeenCalled();
});

it('rejects a revoked first selection without persisting or importing it', async () => {
  const source = handle();
  source.queryPermission.mockResolvedValue('denied');
  picker.mockResolvedValue([source]);
  await expect(pickChannelFile()).rejects.toThrow('Could not link');
  expect(source.getFile).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(await refreshChannelFile()).toBe('unlinked');
});

it('retains the live read handle only for its saved version and releases it on permission loss or disconnect', async () => {
  const view: Parameters<typeof pickChannelFile>[0] = {};
  const initial = handle();
  const replacement = handle();
  picker.mockResolvedValueOnce([initial]).mockResolvedValueOnce([replacement]);
  await pickChannelFile(view);
  expect(view.current?.handle).toBe(initial);
  await refreshChannelFile(view);
  expect(view.current?.handle).toBe(initial);
  await pickChannelFile();
  await refreshChannelFile(view);
  expect(view.current?.handle).toBe(replacement);
  expect(initial.getFile).toHaveBeenCalledTimes(2);
  replacement.queryPermission.mockResolvedValue('prompt');
  expect(await refreshChannelFile(view)).toBe('permission');
  expect(view.current).toBeUndefined();
  replacement.queryPermission.mockResolvedValue('granted');
  await refreshChannelFile(view);
  expect(view.current?.handle).toBe(replacement);
  await unlinkChannelFile();
  expect(await refreshChannelFile(view)).toBe('unlinked');
  expect(view.current).toBeUndefined();
});

it('reports protection failure separately from malformed input and retains the prior link', async () => {
  const prior = handle();
  picker.mockResolvedValueOnce([prior]).mockResolvedValueOnce([handle()]);
  await pickChannelFile();
  commit.mockRejectedValueOnce(new ChannelPolicyError()).mockRejectedValueOnce(new ChannelPolicyError());
  await expect(pickChannelFile()).rejects.toThrow(/trusted storage/);
  expect(await refreshChannelFile()).toBe('policy');
  expect(await refreshChannelFile()).toBe('updated');
  expect(prior.getFile).toHaveBeenCalledTimes(3);
});
