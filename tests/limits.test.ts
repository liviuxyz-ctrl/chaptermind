import { describe, expect, it } from 'vitest';
import {
  CLOSE_RATIO,
  NEARLY_OUT_RATIO,
  formatAge,
  formatBytes,
  formatRelativeFuture,
  formatUsage,
  limitPercent,
  limitState,
  makeRow,
  nextUtcMidnightMs,
  parseGithubRateLimit,
  parseProviderRateLimitHeaders,
  parseResetDuration,
  providerRateLimitRows,
  workerLimitRows,
  workerNeedsRedeployRow,
  worstState,
  WORKER_NOT_REPORTED,
  CF_ANALYTICS_HOWTO,
  CF_ANALYTICS_UNAVAILABLE,
} from '../src/shared/limits';
import { D1_MAX_DATABASE_BYTES_FREE } from '../src/shared/service-limits';
import { fetchRagLimits } from '../src/shared/rag-client';
import { fetchGithubRateLimit } from '../src/shared/github-sync';

describe('limitState thresholds', () => {
  it('is ok below 75 %, getting close from 75 %, nearly out from 90 %', () => {
    expect(CLOSE_RATIO).toBe(0.75);
    expect(NEARLY_OUT_RATIO).toBe(0.9);
    expect(limitState(0, 100)).toBe('ok');
    expect(limitState(74.9, 100)).toBe('ok');
    expect(limitState(75, 100)).toBe('close');
    expect(limitState(89.99, 100)).toBe('close');
    expect(limitState(90, 100)).toBe('nearly-out');
    expect(limitState(100, 100)).toBe('nearly-out');
    expect(limitState(250, 100)).toBe('nearly-out');
  });

  it('never invents a state: no value is "not-measured", no cap is "info"', () => {
    expect(limitState(null, 100)).toBe('not-measured');
    expect(limitState(undefined, 100)).toBe('not-measured');
    expect(limitState(Number.NaN, 100)).toBe('not-measured');
    expect(limitState(5, null)).toBe('info');
    expect(limitState(5, 0)).toBe('info');
    expect(limitState(5, -1)).toBe('info');
  });

  it('percent is clamped to 0..100 and null without both numbers', () => {
    expect(limitPercent(1, 3)).toBe(33);
    expect(limitPercent(500, 100)).toBe(100);
    expect(limitPercent(-5, 100)).toBe(0);
    expect(limitPercent(null, 100)).toBeNull();
    expect(limitPercent(5, null)).toBeNull();
  });

  it('makeRow derives state and percent, but an explicit state wins', () => {
    const r = makeRow({ id: 'x', group: 'browser', name: 'X', used: 80, limit: 100 });
    expect(r).toMatchObject({ state: 'close', percent: 80, unit: 'count', resetsAt: null, measuredAt: null });
    expect(makeRow({ id: 'y', group: 'ai', name: 'Y', state: 'error' })).toMatchObject({ state: 'error', used: null, limit: null, percent: null });
  });

  it('worstState surfaces the most urgent row', () => {
    expect(worstState([{ state: 'ok' }, { state: 'close' }, { state: 'error' }])).toBe('close');
    expect(worstState([{ state: 'ok' }, { state: 'nearly-out' }])).toBe('nearly-out');
    expect(worstState([{ state: 'info' }, { state: 'not-measured' }])).toBe('ok');
    expect(worstState([])).toBeNull();
  });
});

describe('formatting', () => {
  it('formats bytes, usage and times', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(10_485_760)).toBe('10 MB');
    expect(formatBytes(6 * 1024 * 1024)).toBe('6 MB');
    expect(formatBytes(D1_MAX_DATABASE_BYTES_FREE)).toBe('500 MB');
    expect(formatBytes(10 * 1024 ** 3)).toBe('10 GB');
    expect(formatUsage({ used: 12, limit: 50, unit: 'count' })).toBe('12 / 50');
    expect(formatUsage({ used: 1234, limit: null, unit: 'count' })).toBe('1,234');
    expect(formatUsage({ used: null, limit: 50, unit: 'count' })).toBe('');
    const now = 1_000_000_000_000;
    expect(formatRelativeFuture(now + 30_000, now)).toBe('in 30s');
    expect(formatRelativeFuture(now + 3 * 3_600_000 + 20 * 60_000, now)).toBe('in 3h 20m');
    expect(formatRelativeFuture(now - 1, now)).toBe('now');
    expect(formatAge(now - 10_000, now)).toBe('just now');
    expect(formatAge(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(nextUtcMidnightMs(Date.UTC(2026, 11, 6, 19, 30))).toBe(Date.UTC(2026, 11, 7));
  });
});

describe('provider rate-limit headers (recorded from normal calls)', () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);

  it('parses OpenAI-style reset durations', () => {
    expect(parseResetDuration('1s')).toBe(1000);
    expect(parseResetDuration('6m0s')).toBe(360_000);
    expect(parseResetDuration('20ms')).toBe(20);
    expect(parseResetDuration('1h2m3.5s')).toBe(3_723_500);
    expect(parseResetDuration('12')).toBe(12_000);
    expect(parseResetDuration('soon')).toBeNull();
    expect(parseResetDuration('')).toBeNull();
  });

  it('reads x-ratelimit-*-requests / -tokens', () => {
    const h = new Headers({
      'x-ratelimit-limit-requests': '500',
      'x-ratelimit-remaining-requests': '420',
      'x-ratelimit-reset-requests': '6m0s',
      'x-ratelimit-limit-tokens': '30000',
      'x-ratelimit-remaining-tokens': '1000',
      'x-ratelimit-reset-tokens': '2s',
    });
    const rec = parseProviderRateLimitHeaders('openai', h, now)!;
    expect(rec).toEqual({
      provider: 'openai',
      recordedAt: now,
      requestsLimit: 500,
      requestsRemaining: 420,
      requestsResetAt: now + 360_000,
      tokensLimit: 30000,
      tokensRemaining: 1000,
      tokensResetAt: now + 2000,
    });
    const rows = providerRateLimitRows(rec);
    expect(rows.map((r) => [r.id, r.used, r.limit, r.state])).toEqual([
      ['ai-openai-requests', 80, 500, 'ok'],
      ['ai-openai-tokens', 29000, 30000, 'nearly-out'],
    ]);
    expect(rows[0]!.measuredAt).toBe(now);
  });

  it('reads anthropic-ratelimit-* with RFC 3339 reset times', () => {
    const h = new Headers({
      'anthropic-ratelimit-requests-limit': '50',
      'anthropic-ratelimit-requests-remaining': '10',
      'anthropic-ratelimit-requests-reset': '2026-12-06T12:01:00Z',
    });
    const rec = parseProviderRateLimitHeaders('anthropic', h, now)!;
    expect(rec).toEqual({ provider: 'anthropic', recordedAt: now, requestsLimit: 50, requestsRemaining: 10, requestsResetAt: now + 60_000 });
    expect(providerRateLimitRows(rec)[0]).toMatchObject({ used: 40, limit: 50, state: 'close', resetsAt: now + 60_000 });
  });

  it('returns null when a reply has no such headers (Gemini, OpenRouter-style headers)', () => {
    expect(parseProviderRateLimitHeaders('gemini', new Headers({ 'content-type': 'application/json' }), now)).toBeNull();
    expect(parseProviderRateLimitHeaders('openrouter', new Headers({ 'x-ratelimit-limit': '20' }), now)).toBeNull();
    expect(parseProviderRateLimitHeaders('openai', null, now)).toBeNull();
  });
});

describe('GitHub /rate_limit', () => {
  it('parses resources.core and builds a row with the reset time', () => {
    const core = parseGithubRateLimit({ resources: { core: { limit: 5000, remaining: 400, used: 4600, reset: 1_900_000_000 } } })!;
    expect(core).toEqual({ limit: 5000, remaining: 400, used: 4600, reset: 1_900_000_000 });
    expect(parseGithubRateLimit({})).toBeNull();
    expect(parseGithubRateLimit(null)).toBeNull();
  });

  it('fetchGithubRateLimit sends the token only to api.github.com and reports HTTP errors without it', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const ok = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      return new Response(JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, used: 1, reset: 1 } } }));
    }) as unknown as typeof fetch;
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    expect((await fetchGithubRateLimit(token, ok)).remaining).toBe(4999);
    expect(calls).toEqual([{ url: 'https://api.github.com/rate_limit', auth: `Bearer ${token}` }]);
    const bad = (async () => new Response('{"message":"Bad credentials"}', { status: 401 })) as unknown as typeof fetch;
    await expect(fetchGithubRateLimit(token, bad)).rejects.toThrow('GitHub answered HTTP 401');
  });
});

describe('Cloudflare Worker GET /limits', () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const reply = {
    ok: true,
    serverTime: now,
    d1: { sizeBytes: 460 * 1024 * 1024, videoCount: 12, chunkCount: 340, kbEntryCount: 12 },
    workersAi: { day: '2026-12-06', calls: 37, counterAvailable: true, neuronsReported: false },
    github: { configured: false },
  };

  it('measures D1 size against the 500 MB Free cap and counts AI calls without inventing neurons', () => {
    const rows = workerLimitRows(reply, now);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['cf-d1-size']).toMatchObject({ used: 460 * 1024 * 1024, limit: D1_MAX_DATABASE_BYTES_FREE, unit: 'bytes', state: 'nearly-out', percent: 92 });
    expect(formatUsage(byId['cf-d1-size']!)).toBe('460 MB / 500 MB');
    expect(byId['cf-d1-size']!.note).toContain('Workers Free cap of 500 MB per database; Workers Paid allows 10 GB');
    expect(byId['cf-d1-size']!.note).toContain('12 indexed videos, 340 chunks');
    expect(byId['cf-ai-calls']).toMatchObject({ used: 37, limit: null, state: 'info', resetsAt: Date.UTC(2026, 11, 7) });
    expect(byId['cf-ai-calls']!.note).toMatch(/does not report neurons/);
    // Account-wide daily quotas are shown as not reported, never as a number.
    for (const id of ['cf-requests', 'cf-d1-rows']) {
      expect(byId[id]).toMatchObject({ state: 'not-measured', used: null, limit: null });
      expect(byId[id]!.note).toContain(WORKER_NOT_REPORTED);
    }
    expect(rows.some((r) => r.group === 'github')).toBe(false);
  });

  it('says so when D1 gave no size or the counter table is missing', () => {
    const rows = workerLimitRows(
      { ...reply, d1: { ...reply.d1, sizeBytes: null }, workersAi: { day: 'x', calls: null, counterAvailable: false, neuronsReported: false } },
      now
    );
    expect(rows.find((r) => r.id === 'cf-d1-size')).toMatchObject({ state: 'not-measured', used: null });
    expect(rows.find((r) => r.id === 'cf-ai-calls')).toMatchObject({ state: 'not-measured' });
    expect(rows.find((r) => r.id === 'cf-ai-calls')!.note).toContain('0003_ai_usage_daily.sql');
  });

  it('reads an old Worker reply (no cloudflareUsage) as not reported, saying how to turn it on', () => {
    const byId = Object.fromEntries(workerLimitRows(reply, now).map((r) => [r.id, r]));
    expect(byId['cf-ai-neurons']).toMatchObject({ state: 'not-measured', used: null, resetText: 'Daily at 00:00 UTC' });
    for (const id of ['cf-requests', 'cf-d1-rows']) expect(byId[id]!.note).toContain(CF_ANALYTICS_HOWTO);
    expect(byId['cf-d1-rows-read']).toBeUndefined();
    // A reply where the Worker says analytics is not configured reads the same.
    const off = workerLimitRows({ ...reply, cloudflareUsage: { configured: false, available: false } }, now);
    expect(off.find((r) => r.id === 'cf-requests')).toMatchObject({ state: 'not-measured' });
  });

  describe('measured Cloudflare usage (Worker with an analytics token)', () => {
    const usage = (extra: Record<string, unknown>) => ({
      ...reply,
      cloudflareUsage: { configured: true, available: true, day: '2026-12-06', plan: 'unknown', measuredAt: now - 5_000, workerRequests: 1_234, d1RowsRead: 812_345, d1RowsWritten: 4_321, neuronsAvailable: true, neurons: 8_340, ...extra },
    });
    const rowsOf = (extra: Record<string, unknown> = {}) => Object.fromEntries(workerLimitRows(usage(extra), now).map((r) => [r.id, r]));

    it('turns requests and D1 rows into meters against the Free allowance, reset 00:00 UTC', () => {
      const byId = rowsOf();
      expect(byId['cf-requests']).toMatchObject({ used: 1_234, limit: 100_000, state: 'ok', percent: 1, resetsAt: Date.UTC(2026, 11, 7), measuredAt: now - 5_000 });
      expect(byId['cf-requests']!.note).toContain('compared with the Free allowance');
      expect(byId['cf-d1-rows-read']).toMatchObject({ used: 812_345, limit: 5_000_000, state: 'ok' });
      expect(byId['cf-d1-rows-written']).toMatchObject({ used: 4_321, limit: 100_000, state: 'ok' });
      expect(byId['cf-d1-rows']).toBeUndefined();
      expect(formatUsage(byId['cf-requests']!)).toBe('1,234 / 100,000');
      expect(byId['cf-ai-neurons']).toMatchObject({ used: 8_340, limit: 10_000, state: 'close', resetText: 'Daily at 00:00 UTC' });
      expect(byId['cf-ai-neurons']!.note).toContain('compared with the Free allowance of 10,000 neurons per day');
      expect(byId['cf-ai-calls']).toMatchObject({ used: 37, state: 'info' });
    });

    it('applies the ok / getting close / nearly out thresholds to each row', () => {
      expect(rowsOf({ neurons: 7_499 })['cf-ai-neurons']).toMatchObject({ state: 'ok', percent: 75 });
      expect(rowsOf({ neurons: 8_340 })['cf-ai-neurons']).toMatchObject({ used: 8_340, limit: 10_000, state: 'close', percent: 83 });
      expect(formatUsage(rowsOf({ neurons: 8_340 })['cf-ai-neurons']!)).toBe('8,340 / 10,000');
      expect(rowsOf({ neurons: 9_000 })['cf-ai-neurons']).toMatchObject({ state: 'nearly-out' });
      expect(rowsOf({ neurons: 8_340 })['cf-ai-calls']!.note).toMatch(/Workers AI neurons today/);
      expect(rowsOf({ workerRequests: 75_000 })['cf-requests']).toMatchObject({ state: 'close' });
      expect(rowsOf({ workerRequests: 90_000 })['cf-requests']).toMatchObject({ state: 'nearly-out' });
      expect(rowsOf({ d1RowsRead: 3_749_999 })['cf-d1-rows-read']).toMatchObject({ state: 'ok' });
      expect(rowsOf({ d1RowsRead: 3_750_000 })['cf-d1-rows-read']).toMatchObject({ state: 'close' });
      expect(rowsOf({ d1RowsWritten: 95_000 })['cf-d1-rows-written']).toMatchObject({ state: 'nearly-out' });
    });

    it('keeps a single not-reported D1 row when no row counts came back, and ignores bad numbers', () => {
      const byId = rowsOf({ d1RowsRead: null, d1RowsWritten: 'lots', workerRequests: -1 });
      expect(byId['cf-d1-rows']).toMatchObject({ state: 'not-measured' });
      expect(byId['cf-requests']).toMatchObject({ state: 'not-measured', used: null });
    });

    it('marks only the neurons row unavailable when the neurons request failed', () => {
      const rows = workerLimitRows(usage({ neuronsAvailable: false, neurons: null, neuronsError: 'Cloudflare analytics answered HTTP 400' }), now);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId['cf-ai-neurons']).toMatchObject({ state: 'error', label: 'Analytics unavailable', used: null });
      expect(byId['cf-ai-neurons']!.note).toContain(`${CF_ANALYTICS_UNAVAILABLE} (Cloudflare analytics answered HTTP 400).`);
      expect(byId['cf-requests']).toMatchObject({ state: 'ok', used: 1_234 });
      expect(byId['cf-d1-rows-read']).toMatchObject({ state: 'ok', used: 812_345 });
      expect(byId['cf-d1-rows-written']).toMatchObject({ state: 'ok', used: 4_321 });
    });

    it('keeps the neurons meter when the requests / D1 request failed', () => {
      const rows = workerLimitRows(
        usage({ available: false, error: 'Cloudflare analytics answered HTTP 403', workerRequests: null, d1RowsRead: null, d1RowsWritten: null }),
        now
      );
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId['cf-ai-neurons']).toMatchObject({ state: 'close', used: 8_340 });
      for (const id of ['cf-requests', 'cf-d1-rows']) {
        expect(byId[id]).toMatchObject({ state: 'error', label: 'Analytics unavailable' });
        expect(byId[id]!.note).toContain('(Cloudflare analytics answered HTTP 403).');
      }
      expect(byId['cf-d1-rows-read']).toBeUndefined();
    });

    it('marks the three rows unavailable, with the sanitized reason, when analytics failed', () => {
      const rows = workerLimitRows(
        {
          ...reply,
          cloudflareUsage: {
            configured: true,
            available: false,
            day: '2026-12-06',
            measuredAt: now,
            error: 'Cloudflare analytics answered HTTP 429',
            neuronsAvailable: false,
            neurons: null,
            neuronsError: 'Cloudflare analytics answered HTTP 429',
          },
        },
        now
      );
      const down = rows.filter((r) => r.label === 'Analytics unavailable');
      expect(down.map((r) => r.id)).toEqual(['cf-ai-neurons', 'cf-requests', 'cf-d1-rows']);
      for (const r of down) {
        expect(r.state).toBe('error');
        expect(r.note).toContain(`${CF_ANALYTICS_UNAVAILABLE} (Cloudflare analytics answered HTTP 429).`);
      }
      // The rest of the Worker rows are still there.
      expect(rows.find((r) => r.id === 'cf-d1-size')).toMatchObject({ state: 'nearly-out' });
    });
  });

  it('adds the Worker GitHub token row, or its error', () => {
    const withGh = workerLimitRows({ ...reply, github: { configured: true, core: { limit: 5000, remaining: 1000, used: 4000, reset: 1_900_000_000 } } }, now);
    expect(withGh.find((r) => r.id === 'gh-worker')).toMatchObject({ group: 'github', state: 'close', used: 4000, resetsAt: 1_900_000_000_000 });
    const err = workerLimitRows({ ...reply, github: { configured: true, error: 'GitHub answered HTTP 401' } }, now);
    expect(err.find((r) => r.id === 'gh-worker')).toMatchObject({ state: 'error', note: 'GitHub answered HTTP 401.' });
  });

  it('an old Worker (404) is a "needs redeploy" row, not an error thrown', async () => {
    const fetch404 = (async () => new Response('{"ok":false,"error":"Not found"}', { status: 404 })) as unknown as typeof fetch;
    expect(await fetchRagLimits('https://rag.example.workers.dev', 'k', fetch404)).toEqual({ outdated: true });
    const row = workerNeedsRedeployRow(now);
    expect(row).toMatchObject({ id: 'cf-worker', state: 'error', label: 'Needs redeploy', used: null, limit: null });
    expect(row.note).toMatch(/^Worker needs redeploy/);
  });

  it('fetchRagLimits sends the bearer key and returns the reply; 401 is an error without the key', async () => {
    const seen: Array<string | null> = [];
    const okFetch = (async (_u: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('Authorization'));
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    expect(await fetchRagLimits('https://rag.example.workers.dev/', 'secret-key-123', okFetch)).toEqual({ outdated: false, limits: reply });
    expect(seen).toEqual(['Bearer secret-key-123']);
    const denied = (async () => new Response('bad key secret-key-123', { status: 401 })) as unknown as typeof fetch;
    const err = await fetchRagLimits('https://rag.example.workers.dev', 'secret-key-123', denied).catch((e: Error) => e);
    expect(String((err as Error).message)).toContain('HTTP 401');
    expect(String((err as Error).message)).not.toContain('secret-key-123');
  });
});
