import { afterEach, describe, expect, it, vi } from 'vitest';
import { FetchTimeoutError, fetchWithTimeout } from '../src/shared/fetch-timeout';
import { fetchSponsorBlockSegments } from '../src/shared/sponsorblock';
import { fetchOpenRouterModels } from '../src/shared/openrouter';
import { testGithubConnection } from '../src/shared/github-sync';
import {
  assertRagOriginPermission,
  deleteVideoFromRag,
  RagPermissionError,
} from '../src/shared/rag-client';

/** A fetch that never resolves on its own but rejects like the real one when aborted. */
function hangingFetch(seen?: { signal?: AbortSignal | null }) {
  return ((_url: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      if (seen) seen.signal = init?.signal;
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('fetchWithTimeout', () => {
  it('passes through the response and an abort signal', async () => {
    const seen: { signal?: AbortSignal | null } = {};
    const ok = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      seen.signal = init?.signal;
      return new Response('hi', { status: 200 });
    }) as typeof fetch;
    const res = await fetchWithTimeout('https://x.test/', { method: 'GET' }, 1000, ok);
    expect(await res.text()).toBe('hi');
    expect(seen.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects with FetchTimeoutError when the deadline passes', async () => {
    vi.useFakeTimers();
    const p = fetchWithTimeout('https://x.test/', {}, 5000, hangingFetch(), 'Thing').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5001);
    const err = await p;
    expect(err).toBeInstanceOf(FetchTimeoutError);
    expect((err as Error).message).toBe('Thing timed out after 5s.');
  });

  it('propagates a caller abort as the original error, not a timeout', async () => {
    const ctrl = new AbortController();
    const p = fetchWithTimeout('https://x.test/', { signal: ctrl.signal }, 60_000, hangingFetch()).catch(
      (e: unknown) => e
    );
    ctrl.abort();
    const err = await p;
    expect((err as Error).message).toMatch(/aborted/);
    expect(err).not.toBeInstanceOf(FetchTimeoutError);
  });

  it('propagates network errors unchanged', async () => {
    const boom = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await expect(fetchWithTimeout('https://x.test/', {}, 1000, boom)).rejects.toThrow('Failed to fetch');
  });
});

describe('outbound fetches time out (Q-4)', () => {
  it('SponsorBlock request no longer hangs forever', async () => {
    vi.useFakeTimers();
    const p = fetchSponsorBlockSegments('dQw4w9WgXcQ', false, hangingFetch());
    const assertion = expect(p).rejects.toBeInstanceOf(FetchTimeoutError);
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });

  it('OpenRouter models request no longer hangs forever', async () => {
    vi.useFakeTimers();
    const p = fetchOpenRouterModels(hangingFetch());
    const assertion = expect(p).rejects.toBeInstanceOf(FetchTimeoutError);
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });

  it('GitHub request no longer hangs forever', async () => {
    vi.useFakeTimers();
    const p = testGithubConnection({ githubRepo: 'owner/repo', githubToken: 'ghp_testtoken' }, hangingFetch());
    const assertion = expect(p).rejects.toBeInstanceOf(FetchTimeoutError);
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });
});

describe('RAG origin permission (#12 support)', () => {
  it('throws a typed, actionable error when the origin is not granted', async () => {
    const perms = { contains: vi.fn(async () => false) };
    const err = await assertRagOriginPermission('https://rag.example.workers.dev/x', perms).catch((e) => e);
    expect(err).toBeInstanceOf(RagPermissionError);
    expect(err.message).toBe(
      'ChapterMind needs permission for https://rag.example.workers.dev — open Settings → Search index and click Save.'
    );
    expect(perms.contains).toHaveBeenCalledWith({ origins: ['https://rag.example.workers.dev/*'] });
  });

  it('passes when granted, when chrome.permissions is unavailable, or when the check itself fails', async () => {
    await expect(
      assertRagOriginPermission('http://localhost:8787', { contains: async () => true })
    ).resolves.toBeUndefined();
    await expect(assertRagOriginPermission('https://x.workers.dev', undefined)).resolves.toBeUndefined();
    await expect(
      assertRagOriginPermission('https://x.workers.dev', {
        contains: async () => {
          throw new Error('no');
        },
      })
    ).resolves.toBeUndefined();
  });

  it('RAG calls fail with RagPermissionError before any network request', async () => {
    const contains = vi.fn(async () => false);
    vi.stubGlobal('chrome', { permissions: { contains } });
    try {
      const fetchSpy = vi.fn(async () => new Response('', { status: 200 }));
      const err = await deleteVideoFromRag(
        'https://rag.example.workers.dev',
        'k',
        'v1',
        fetchSpy as unknown as typeof fetch
      ).catch((e) => e);
      expect(err).toBeInstanceOf(RagPermissionError);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
