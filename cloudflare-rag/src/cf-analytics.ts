/**
 * Today's account-wide Cloudflare usage for GET /limits, read from the GraphQL Analytics API.
 * Optional: runs only when the Worker has both CF_ANALYTICS_TOKEN (secret) and CF_ACCOUNT_ID (var).
 *
 * Docs:
 * - Endpoint, token and limits: https://developers.cloudflare.com/analytics/graphql-api/
 * - Token permission "Account | Account Analytics | Read":
 *   https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/
 * - Rate limit, 300 GraphQL queries per 5 minutes per user/token (HTTP 429 beyond it):
 *   https://developers.cloudflare.com/analytics/graphql-api/limits/
 *   https://developers.cloudflare.com/analytics/graphql-api/errors/
 *
 * The free daily quotas (Workers requests, D1 rows read/written) apply to the whole account, so the
 * query is account-wide: no script or database filter.
 *
 * Workers AI neurons are not queried: no dataset or field for them is documented on
 * developers.cloudflare.com, so the reply leaves `neurons` null rather than guess at a schema.
 *
 * The token is sent only to api.cloudflare.com. It is never returned, logged or put in an error;
 * failures carry an HTTP status or a fixed phrase, never a response body.
 */

export const CF_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
export const CF_ANALYTICS_TIMEOUT_MS = 5_000;
/** Opening the Limits tab repeatedly reuses one answer per minute (failures included, so a 429 is not retried at once). */
export const CF_ANALYTICS_CACHE_MS = 60_000;

/*
 * workersInvocationsAdaptive, sum { requests }, filter datetime_geq / datetime_leq, dimensions { scriptName }:
 *   https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/
 * d1AnalyticsAdaptiveGroups, sum { rowsRead rowsWritten }, filter date_geq / date_leq, needs accountTag:
 *   https://developers.cloudflare.com/d1/observability/metrics-analytics/ (metrics table and query examples)
 * Variable types follow those examples ($accountTag: string!, Date, string).
 */
export const CF_USAGE_QUERY = `query ChapterMindUsageToday($accountTag: string!, $date: Date, $datetimeStart: string, $datetimeEnd: string) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $datetimeStart, datetime_leq: $datetimeEnd }) {
        sum { requests }
        dimensions { scriptName }
      }
      d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $date, date_leq: $date }) {
        sum { rowsRead rowsWritten }
      }
    }
  }
}`;

export interface CloudflareUsageEnv {
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
}

/** The `cloudflareUsage` field of GET /limits. Absent from the reply when analytics is not configured. */
export type CloudflareUsage =
  | {
      configured: true;
      available: true;
      /** UTC day the numbers cover (YYYY-MM-DD). */
      day: string;
      /** Whole account: the free daily quotas are per account. */
      scope: 'account';
      /** The plan is not read; the extension compares with the Free allowance and says so. */
      plan: 'unknown';
      /** epoch ms of the upstream answer (older than serverTime when served from the cache). */
      measuredAt: number;
      workerRequests: number | null;
      d1RowsRead: number | null;
      d1RowsWritten: number | null;
      /** Always null: no documented dataset for Workers AI neurons. */
      neurons: null;
    }
  | {
      configured: true;
      available: false;
      day: string;
      measuredAt: number;
      /** Sanitized: an HTTP status or a fixed phrase. */
      error: string;
    };

export function analyticsConfigured(env: CloudflareUsageEnv): boolean {
  return Boolean(env.CF_ANALYTICS_TOKEN?.trim() && env.CF_ACCOUNT_ID?.trim());
}

let cache: { key: string; at: number; value: Promise<CloudflareUsage> } | null = null;

/** Tests only. */
export function resetCloudflareUsageCache(): void {
  cache = null;
}

/**
 * Today's usage, cached for CF_ANALYTICS_CACHE_MS per account and day (the token is not part of the key,
 * and concurrent callers share one upstream request). Never throws.
 */
export function getCloudflareUsage(env: CloudflareUsageEnv, now = Date.now()): Promise<CloudflareUsage> {
  const accountId = (env.CF_ACCOUNT_ID ?? '').trim();
  const day = new Date(now).toISOString().slice(0, 10);
  const key = `${accountId}|${day}`;
  if (cache && cache.key === key && now - cache.at < CF_ANALYTICS_CACHE_MS) return cache.value;
  const value = fetchCloudflareUsage((env.CF_ANALYTICS_TOKEN ?? '').trim(), accountId, day, now);
  cache = { key, at: now, value };
  return value;
}

function unavailable(day: string, now: number, error: string): CloudflareUsage {
  console.warn(`[chaptermind-rag] Cloudflare analytics unavailable: ${error}`);
  return { configured: true, available: false, day, measuredAt: now, error };
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Sums one field over the groups of a dataset; null when the dataset or a value is missing. */
function sumField(groups: unknown, field: string): number | null {
  if (!Array.isArray(groups)) return null;
  let total = 0;
  for (const g of groups) {
    const v = (g as { sum?: Record<string, unknown> } | null)?.sum?.[field];
    if (!num(v)) return null;
    total += v;
  }
  return total;
}

async function fetchCloudflareUsage(token: string, accountId: string, day: string, now: number): Promise<CloudflareUsage> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CF_ANALYTICS_TIMEOUT_MS);
  try {
    const res = await fetch(CF_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: CF_USAGE_QUERY,
        variables: {
          accountTag: accountId,
          date: day,
          datetimeStart: `${day}T00:00:00.000Z`,
          datetimeEnd: new Date(now).toISOString(),
        },
      }),
      signal: controller.signal,
    });
    if (!res.ok) return unavailable(day, now, `Cloudflare analytics answered HTTP ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return unavailable(day, now, 'Cloudflare analytics reply was not JSON');
    }
    const b = body as { data?: { viewer?: { accounts?: unknown } } | null; errors?: unknown } | null;
    // GraphQL reports query and permission problems with HTTP 200 and an `errors` list; its text is not passed on.
    if (Array.isArray(b?.errors) && b.errors.length > 0) {
      return unavailable(day, now, 'Cloudflare analytics returned a GraphQL error (check the token permission and CF_ACCOUNT_ID)');
    }
    const accounts = b?.data?.viewer?.accounts;
    const account = Array.isArray(accounts) ? (accounts[0] as Record<string, unknown> | undefined) : undefined;
    if (!account || typeof account !== 'object') {
      return unavailable(day, now, 'Cloudflare analytics reply was not understood');
    }
    const workerRequests = sumField(account.workersInvocationsAdaptive, 'requests');
    const d1RowsRead = sumField(account.d1AnalyticsAdaptiveGroups, 'rowsRead');
    const d1RowsWritten = sumField(account.d1AnalyticsAdaptiveGroups, 'rowsWritten');
    if (workerRequests === null && d1RowsRead === null && d1RowsWritten === null) {
      return unavailable(day, now, 'Cloudflare analytics reply was not understood');
    }
    return {
      configured: true,
      available: true,
      day,
      scope: 'account',
      plan: 'unknown',
      measuredAt: now,
      workerRequests,
      d1RowsRead,
      d1RowsWritten,
      neurons: null,
    };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'AbortError';
    return unavailable(day, now, timedOut ? 'Cloudflare analytics did not answer in time' : 'Cloudflare analytics request failed');
  } finally {
    clearTimeout(timer);
  }
}
