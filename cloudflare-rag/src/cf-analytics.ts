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
 * The free daily quotas apply to the whole account, so both queries are account-wide: no script or
 * database filter.
 *
 * Two requests run in parallel, each with its own timeout and failure handling: the documented
 * datasets (Worker requests, D1 rows) and the Workers AI neurons dataset (taken from a Cloudflare code
 * sample, see CF_NEURONS_QUERY). If Cloudflare rejects one, only its rows become unavailable.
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

/*
 * aiInferenceAdaptiveGroups, sum { totalNeurons }, filter datetime_geq / datetime_leq, dimensions { date modelId }.
 * NOT on developers.cloudflare.com: this dataset is not documented on the docs site. The names are taken
 * from Cloudflare's notebook-examples repository:
 *   https://github.com/cloudflare/notebook-examples/blob/ba52f8f689ef75dc215146c6c4b23e90878f518c/notebooks/compute_ai.py#L301-L317
 * It runs as its own request so that, if Cloudflare changes or rejects it, only the neurons row is affected.
 */
export const CF_NEURONS_QUERY = `query ChapterMindNeuronsToday($accountTag: string!, $datetimeStart: string, $datetimeEnd: string) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      aiInferenceAdaptiveGroups(limit: 10000, filter: { datetime_geq: $datetimeStart, datetime_leq: $datetimeEnd }) {
        sum { totalNeurons }
        dimensions { date modelId }
      }
    }
  }
}`;

export interface CloudflareUsageEnv {
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
}

/** The `cloudflareUsage` field of GET /limits. Absent from the reply when analytics is not configured. */
export interface CloudflareUsage {
  configured: true;
  /** UTC day the numbers cover (YYYY-MM-DD). */
  day: string;
  /** Whole account: the free daily quotas are per account. */
  scope: 'account';
  /** The plan is not read; the extension compares with the Free allowance and says so. */
  plan: 'unknown';
  /** epoch ms of the upstream answers (older than serverTime when served from the cache). */
  measuredAt: number;
  /** Worker requests and D1 rows: false when that request failed (then `error` says why and the numbers are null). */
  available: boolean;
  error?: string;
  workerRequests: number | null;
  d1RowsRead: number | null;
  d1RowsWritten: number | null;
  /** Workers AI neurons, from its own request: false when it failed (then `neuronsError` says why). */
  neuronsAvailable: boolean;
  neuronsError?: string;
  neurons: number | null;
}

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
 * and concurrent callers share the same upstream requests). Never throws.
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

type GraphqlResult = { ok: true; account: Record<string, unknown> } | { ok: false; error: string };

/** One GraphQL request: the first account object, or a sanitized reason. Never throws. */
async function postGraphql(token: string, query: string, variables: Record<string, string>): Promise<GraphqlResult> {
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
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `Cloudflare analytics answered HTTP ${res.status}` };
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, error: 'Cloudflare analytics reply was not JSON' };
    }
    const b = body as { data?: { viewer?: { accounts?: unknown } } | null; errors?: unknown } | null;
    // GraphQL reports query and permission problems with HTTP 200 and an `errors` list; its text is not passed on.
    if (Array.isArray(b?.errors) && b.errors.length > 0) {
      return { ok: false, error: 'Cloudflare analytics returned a GraphQL error (check the token permission and CF_ACCOUNT_ID)' };
    }
    const accounts = b?.data?.viewer?.accounts;
    const account = Array.isArray(accounts) ? accounts[0] : undefined;
    if (!account || typeof account !== 'object') return { ok: false, error: 'Cloudflare analytics reply was not understood' };
    return { ok: true, account: account as Record<string, unknown> };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'AbortError';
    return { ok: false, error: timedOut ? 'Cloudflare analytics did not answer in time' : 'Cloudflare analytics request failed' };
  } finally {
    clearTimeout(timer);
  }
}

function warn(what: string, error: string): void {
  console.warn(`[chaptermind-rag] Cloudflare analytics unavailable (${what}): ${error}`);
}

async function fetchCloudflareUsage(token: string, accountId: string, day: string, now: number): Promise<CloudflareUsage> {
  const datetimeStart = `${day}T00:00:00Z`;
  const datetimeEnd = `${new Date(now).toISOString().slice(0, 19)}Z`;
  const [core, ai] = await Promise.all([
    postGraphql(token, CF_USAGE_QUERY, { accountTag: accountId, date: day, datetimeStart, datetimeEnd }),
    postGraphql(token, CF_NEURONS_QUERY, { accountTag: accountId, datetimeStart, datetimeEnd }),
  ]);

  let available = false;
  let error: string | undefined;
  let workerRequests: number | null = null;
  let d1RowsRead: number | null = null;
  let d1RowsWritten: number | null = null;
  if (core.ok) {
    workerRequests = sumField(core.account.workersInvocationsAdaptive, 'requests');
    d1RowsRead = sumField(core.account.d1AnalyticsAdaptiveGroups, 'rowsRead');
    d1RowsWritten = sumField(core.account.d1AnalyticsAdaptiveGroups, 'rowsWritten');
    available = workerRequests !== null || d1RowsRead !== null || d1RowsWritten !== null;
    if (!available) error = 'Cloudflare analytics reply was not understood';
  } else {
    error = core.error;
  }
  if (error) warn('requests and D1 rows', error);

  let neuronsAvailable = false;
  let neuronsError: string | undefined;
  let neurons: number | null = null;
  if (ai.ok) {
    // A well-formed reply with no groups (or no dataset key) means no Workers AI use today: 0.
    const groups = ai.account.aiInferenceAdaptiveGroups;
    neurons = groups === undefined || groups === null ? 0 : sumField(groups, 'totalNeurons');
    neuronsAvailable = neurons !== null;
    if (!neuronsAvailable) neuronsError = 'Cloudflare analytics reply was not understood';
  } else {
    neuronsError = ai.error;
  }
  if (neuronsError) warn('Workers AI neurons', neuronsError);

  return {
    configured: true,
    day,
    scope: 'account',
    plan: 'unknown',
    measuredAt: now,
    available,
    ...(error ? { error } : {}),
    workerRequests,
    d1RowsRead,
    d1RowsWritten,
    neuronsAvailable,
    ...(neuronsError ? { neuronsError } : {}),
    neurons,
  };
}
