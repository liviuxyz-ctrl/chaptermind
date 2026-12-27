/**
 * maybeAutoPushGithub (services/github.ts): at most one auto-push running and one queued, even when
 * a manual GitHub task sits in the same chain; a failed retry is logged once with both causes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../src/shared/github-sync', () => ({
  pushKnowledgeBaseToGithub: (...args: unknown[]) => h.push(...args),
}));
vi.mock('../src/shared/kb-storage', () => ({ getAllEntries: async () => [] }));
vi.mock('../src/background/services/logs', () => ({
  addActivityLog: (...args: unknown[]) => h.log(...args),
}));
vi.mock('../src/background/services/settings-store', () => ({
  loadSettings: async () => settings,
}));

const settings: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  githubAutoPush: true,
  githubRepo: 'me/kb',
  githubToken: 'tok',
};

const okResult = { syncedHashes: {}, pushedFiles: 1, deltaSkippedVideos: 0 };

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.resetModules();
  h.push.mockReset();
  h.log.mockReset();
  vi.stubGlobal('chrome', { storage: { local: { set: async () => {} } } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('ties manual history to the repository, branch and folder without saving the token', async () => {
  const { loadGithubSyncState, saveGithubSyncState, GH_SYNC_STATE_KEY } = await import('../src/background/services/github');
  const local: Record<string, unknown> = { [GH_SYNC_STATE_KEY]: { lastSyncedAt: 1, hashes: { test:'old' } } };
  vi.stubGlobal('chrome', { storage: { local: {
    set: async (change: object) => Object.assign(local, change),
    get: async () => local,
  } } });
  const destination = {...settings, githubFolder: '/library/', githubBranch: '', githubToken:'credential-in-test-only'};
  const unknown = { lastSyncedAt: 0, hashes: {} };
  expect(await loadGithubSyncState(destination)).toEqual(unknown);
  await saveGithubSyncState(destination, {test:'current'});
  expect(JSON.stringify(local)).not.toContain(destination.githubToken);
  expect((await loadGithubSyncState({...destination, githubBranch:'main', githubFolder:'library'})).hashes)
    .toEqual({test:'current'});
  for (const change of [{githubRepo:'other/kb'},{githubBranch:'preview'},{githubFolder:'Library'}]) {
    expect(await loadGithubSyncState({...destination,...change})).toEqual(unknown);
  }
});

describe('maybeAutoPushGithub', () => {
  it('coalesces calls into one queued push, even with a manual GitHub task in the chain', async () => {
    const { maybeAutoPushGithub, enqueueGithubTask } = await import('../src/background/services/github');
    const push1 = deferred<typeof okResult>();
    h.push.mockImplementationOnce(() => push1.promise).mockImplementation(async () => okResult);

    const a = maybeAutoPushGithub(settings); // push 1 starts
    await flush();
    expect(h.push).toHaveBeenCalledTimes(1);

    const manual = deferred();
    void enqueueGithubTask(() => manual.promise); // e.g. a GITHUB_PUSH from the panel
    void maybeAutoPushGithub(settings); // B: queued behind the manual task
    push1.resolve(okResult);
    await flush();
    void maybeAutoPushGithub(settings); // C: arrives before the queued push has started
    void maybeAutoPushGithub(settings);
    manual.resolve();
    await a;
    await flush();

    // push 1 + ONE follow-up that covers B, C and D (it reads the Library when it starts).
    expect(h.push).toHaveBeenCalledTimes(2);
  });

  it('logs a failed retry once, with both the retry and the first cause', async () => {
    vi.useFakeTimers();
    const { maybeAutoPushGithub, AUTO_PUSH_RETRY_DELAY_MS } = await import('../src/background/services/github');
    h.push
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockRejectedValueOnce(new Error('GitHub HTTP 502'));

    const run = maybeAutoPushGithub(settings);
    await vi.advanceTimersByTimeAsync(AUTO_PUSH_RETRY_DELAY_MS + 10);
    await expect(run).resolves.toBeUndefined();

    expect(h.push).toHaveBeenCalledTimes(2);
    const errors = h.log.mock.calls.filter((c) => c[1] === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]![2]).toContain('GitHub HTTP 502');
    expect(errors[0]![2]).toContain('ECONNRESET');
  });

  it('a later save after a finished push starts a new push', async () => {
    const { maybeAutoPushGithub } = await import('../src/background/services/github');
    h.push.mockImplementation(async () => okResult);
    await maybeAutoPushGithub(settings);
    await maybeAutoPushGithub(settings);
    expect(h.push).toHaveBeenCalledTimes(2);
  });
});
