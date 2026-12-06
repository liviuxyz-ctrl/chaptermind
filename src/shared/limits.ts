/**
 * Limits tab: pure logic. Turns raw measurements (storage bytes, quota replies, rate-limit headers,
 * the Worker's GET /limits reply) into display rows. No chrome.* or network here, so every
 * threshold and parser is unit-tested (tests/limits.test.ts).
 */
import type { AiProvider } from './types';
import {
  D1_FREE_ROWS_READ_PER_DAY,
  D1_FREE_ROWS_WRITTEN_PER_DAY,
  D1_LIMITS_DOC,
  D1_MAX_DATABASE_BYTES_FREE,
  D1_MAX_DATABASE_BYTES_PAID,
  D1_PRICING_DOC,
  GITHUB_RATE_LIMIT_DOC,
  WORKERS_AI_FREE_NEURONS_PER_DAY,
  WORKERS_AI_PRICING_DOC,
  WORKERS_FREE_REQUESTS_PER_DAY,
  WORKERS_LIMITS_DOC,
} from './service-limits';

/** Share of a limit at which a row reads "Getting close". */
export const CLOSE_RATIO = 0.75;
/** Share of a limit at which a row reads "Nearly out". */
export const NEARLY_OUT_RATIO = 0.9;

/**
 * ok / close / nearly-out: measured against a known cap.
 * info: measured, but there is no cap to compare with.
 * not-measured: the service does not tell us; the row says why.
 * off: the service is not set up.
 * error: measuring failed (the note says how).
 */
export type LimitState = 'ok' | 'close' | 'nearly-out' | 'info' | 'not-measured' | 'off' | 'error';

export type LimitGroup = 'ai' | 'github' | 'cloudflare' | 'browser';

export interface LimitRow {
  id: string;
  group: LimitGroup;
  name: string;
  used: number | null;
  limit: number | null;
  unit: 'count' | 'bytes';
  state: LimitState;
  /** 0..100 (rounded), only when used and limit are known. */
  percent: number | null;
  /** epoch ms of the next reset, when known. */
  resetsAt: number | null;
  /** How the quota resets when there is no exact time ("Daily at 00:00 UTC"). */
  resetText?: string;
  note?: string;
  /** Replaces the state's default label when it says more ("Needs redeploy"). */
  label?: string;
  /** When the value was measured (epoch ms); older than "now" for values recorded on past calls. */
  measuredAt: number | null;
  docUrl?: string;
}

export interface LimitsReport {
  ok: true;
  checkedAt: number;
  rows: LimitRow[];
}

/** State of a measured value against its cap. A missing or non-positive cap is "info". */
export function limitState(used: number | null | undefined, limit: number | null | undefined): LimitState {
  if (typeof used !== 'number' || !Number.isFinite(used)) return 'not-measured';
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return 'info';
  const ratio = used / limit;
  if (ratio >= NEARLY_OUT_RATIO) return 'nearly-out';
  if (ratio >= CLOSE_RATIO) return 'close';
  return 'ok';
}

export function limitPercent(used: number | null | undefined, limit: number | null | undefined): number | null {
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
}

type RowInput = Omit<LimitRow, 'state' | 'percent' | 'used' | 'limit' | 'unit' | 'resetsAt' | 'measuredAt'> &
  Partial<Pick<LimitRow, 'used' | 'limit' | 'unit' | 'resetsAt' | 'measuredAt' | 'state'>>;

/** Builds a row; state and percent follow from used / limit unless a state is given. */
export function makeRow(input: RowInput): LimitRow {
  const used = input.used ?? null;
  const limit = input.limit ?? null;
  return {
    ...input,
    used,
    limit,
    unit: input.unit ?? 'count',
    resetsAt: input.resetsAt ?? null,
    measuredAt: input.measuredAt ?? null,
    state: input.state ?? limitState(used, limit),
    percent: limitPercent(used, limit),
  };
}

/** A row for something the service does not report; `why` is shown as is. */
export function notMeasuredRow(input: Omit<RowInput, 'state' | 'note'> & { why: string }): LimitRow {
  const { why, ...rest } = input;
  return makeRow({ ...rest, state: 'not-measured', note: why });
}

// ---------------------------------------------------------------------------- formatting

/** Binary units (1 KB = 1024 B), matching how Chrome and the service docs state quotas. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

export function formatAmount(n: number | null, unit: LimitRow['unit']): string {
  if (n === null || !Number.isFinite(n)) return '?';
  return unit === 'bytes' ? formatBytes(n) : Math.round(n).toLocaleString('en-US');
}

/** "4.1 MB / 10.5 MB", "12 / 50", "12 calls" (no cap), "" when nothing was measured. */
export function formatUsage(row: Pick<LimitRow, 'used' | 'limit' | 'unit'>): string {
  if (row.used === null) return '';
  if (row.limit === null) return formatAmount(row.used, row.unit);
  return `${formatAmount(row.used, row.unit)} / ${formatAmount(row.limit, row.unit)}`;
}

export const STATE_LABELS: Record<LimitState, string> = {
  ok: 'OK',
  close: 'Getting close',
  'nearly-out': 'Nearly out',
  info: 'Count only',
  'not-measured': 'Not reported',
  off: 'Not set up',
  error: 'Check failed',
};

/** "in 3h 20m", "in 45s", "now" (for a time in the past). */
export function formatRelativeFuture(at: number, now = Date.now()): string {
  const ms = at - now;
  if (ms <= 0) return 'now';
  const s = Math.round(ms / 1000);
  if (s < 60) return `in ${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 48) return rm ? `in ${h}h ${rm}m` : `in ${h}h`;
  return `in ${Math.round(h / 24)} days`;
}

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function formatAge(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function nextUtcMidnightMs(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// ---------------------------------------------------------------------------- AI provider headers

/** The latest rate-limit headers a provider sent on a normal call. Values are absent when not sent. */
export interface ProviderRateLimit {
  provider: AiProvider;
  requestsLimit?: number;
  requestsRemaining?: number;
  requestsResetAt?: number;
  tokensLimit?: number;
  tokensRemaining?: number;
  tokensResetAt?: number;
  /** epoch ms of the reply the headers came from */
  recordedAt: number;
}

/** OpenAI-style reset durations: "1s", "6m0s", "20ms", "1h2m3.5s". Returns ms, or null. */
export function parseResetDuration(raw: string | null | undefined): number | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000; // bare seconds
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = '';
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const v = Number(m[1]);
    total += m[2] === 'h' ? v * 3_600_000 : m[2] === 'm' ? v * 60_000 : m[2] === 's' ? v * 1000 : v;
    matched += m[0];
  }
  return matched === s ? Math.round(total) : null;
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Reads rate-limit headers from a normal reply: `anthropic-ratelimit-*` (Anthropic, RFC 3339 reset
 * times) or OpenAI-style `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` (OpenAI and other
 * compatible servers that send them). Returns null when the reply carries none.
 */
export function parseProviderRateLimitHeaders(
  provider: AiProvider,
  headers: Headers | null | undefined,
  now = Date.now()
): ProviderRateLimit | null {
  if (!headers || typeof headers.get !== 'function') return null;
  const out: ProviderRateLimit = { provider, recordedAt: now };
  if (provider === 'anthropic') {
    const when = (name: string) => {
      const raw = headers.get(name);
      const t = raw ? Date.parse(raw) : NaN;
      return Number.isFinite(t) ? t : undefined;
    };
    out.requestsLimit = headerNumber(headers, 'anthropic-ratelimit-requests-limit');
    out.requestsRemaining = headerNumber(headers, 'anthropic-ratelimit-requests-remaining');
    out.requestsResetAt = when('anthropic-ratelimit-requests-reset');
    out.tokensLimit = headerNumber(headers, 'anthropic-ratelimit-tokens-limit');
    out.tokensRemaining = headerNumber(headers, 'anthropic-ratelimit-tokens-remaining');
    out.tokensResetAt = when('anthropic-ratelimit-tokens-reset');
  } else {
    const reset = (name: string) => {
      const ms = parseResetDuration(headers.get(name));
      return ms === null ? undefined : now + ms;
    };
    out.requestsLimit = headerNumber(headers, 'x-ratelimit-limit-requests');
    out.requestsRemaining = headerNumber(headers, 'x-ratelimit-remaining-requests');
    out.requestsResetAt = reset('x-ratelimit-reset-requests');
    out.tokensLimit = headerNumber(headers, 'x-ratelimit-limit-tokens');
    out.tokensRemaining = headerNumber(headers, 'x-ratelimit-remaining-tokens');
    out.tokensResetAt = reset('x-ratelimit-reset-tokens');
  }
  for (const k of Object.keys(out) as Array<keyof ProviderRateLimit>) {
    if (out[k] === undefined) delete out[k];
  }
  const hasAny = ['requestsLimit', 'requestsRemaining', 'tokensLimit', 'tokensRemaining'].some((k) => k in out);
  return hasAny ? out : null;
}

const PROVIDER_NAMES: Record<AiProvider, string> = {
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
  custom: 'Custom server',
};

export function providerName(p: AiProvider): string {
  return PROVIDER_NAMES[p] ?? p;
}

/** Rows for the recorded headers of one provider (requests and tokens windows). */
export function providerRateLimitRows(rec: ProviderRateLimit, docUrl?: string): LimitRow[] {
  const name = providerName(rec.provider);
  const rows: LimitRow[] = [];
  const add = (kind: 'requests' | 'tokens', limit?: number, remaining?: number, resetAt?: number) => {
    if (limit === undefined && remaining === undefined) return;
    const used = limit !== undefined && remaining !== undefined ? Math.max(0, limit - remaining) : null;
    rows.push(
      makeRow({
        id: `ai-${rec.provider}-${kind}`,
        group: 'ai',
        name: `${name} ${kind} (rate window)`,
        used,
        limit: limit ?? null,
        resetsAt: resetAt ?? null,
        measuredAt: rec.recordedAt,
        note:
          used === null
            ? `${remaining ?? '?'} left in the current window.`
            : `From the headers of the last ${name} reply; the window refills over time.`,
        docUrl,
        ...(used === null ? { state: 'info' as const } : {}),
      })
    );
  };
  add('requests', rec.requestsLimit, rec.requestsRemaining, rec.requestsResetAt);
  add('tokens', rec.tokensLimit, rec.tokensRemaining, rec.tokensResetAt);
  return rows;
}

// ---------------------------------------------------------------------------- GitHub

export interface GithubCoreRateLimit {
  limit: number;
  remaining: number;
  used: number;
  /** epoch seconds */
  reset: number;
}

/** Reads `resources.core` of a GET /rate_limit reply. */
export function parseGithubRateLimit(body: unknown): GithubCoreRateLimit | null {
  const core = (body as { resources?: { core?: Record<string, unknown> } } | null)?.resources?.core;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const limit = num(core?.limit);
  const remaining = num(core?.remaining);
  if (limit === null || remaining === null) return null;
  return { limit, remaining, used: num(core?.used) ?? Math.max(0, limit - remaining), reset: num(core?.reset) ?? 0 };
}

export function githubRow(id: string, name: string, core: GithubCoreRateLimit, measuredAt: number, note?: string): LimitRow {
  return makeRow({
    id,
    group: 'github',
    name,
    used: core.used,
    limit: core.limit,
    resetsAt: core.reset > 0 ? core.reset * 1000 : null,
    resetText: 'Hourly window',
    measuredAt,
    note,
    docUrl: GITHUB_RATE_LIMIT_DOC,
  });
}

// ---------------------------------------------------------------------------- Cloudflare Worker

/** The Worker's GET /limits reply (cloudflare-rag/src/index.ts, handleLimits). */
export interface WorkerLimitsReply {
  ok: boolean;
  version?: number;
  serverTime?: number;
  d1?: { sizeBytes: number | null; videoCount: number; chunkCount: number; kbEntryCount: number };
  workersAi?: { day: string; calls: number | null; counterAvailable: boolean; neuronsReported: boolean };
  github?: { configured: boolean; core?: GithubCoreRateLimit; error?: string };
  /**
   * Today's account-wide usage from Cloudflare's GraphQL Analytics API. Only present when the Worker has
   * CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID (cloudflare-rag/src/cf-analytics.ts); older Workers never send it.
   */
  cloudflareUsage?: WorkerCloudflareUsage;
}

export interface WorkerCloudflareUsage {
  configured: boolean;
  available: boolean;
  day?: string;
  measuredAt?: number;
  /** 'unknown': the plan is not read, so rows compare with the Free allowance. */
  plan?: string;
  workerRequests?: number | null;
  d1RowsRead?: number | null;
  d1RowsWritten?: number | null;
  /** Sanitized by the Worker (an HTTP status or a fixed phrase); set when the requests / D1 query failed. */
  error?: string;
  /** Neurons come from a separate request, so they can fail (or succeed) on their own. */
  neuronsAvailable?: boolean;
  neurons?: number | null;
  neuronsError?: string;
}

export const WORKER_NOT_REPORTED = 'Cloudflare does not report this to the Worker.';
/** How to turn on the measured Cloudflare rows (shown while the Worker has no analytics token). */
export const CF_ANALYTICS_HOWTO =
  'To show it here, give the Worker a Cloudflare analytics token: set CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID (see "Cloudflare usage in the Limits tab" in cloudflare-rag/README.md).';
export const CF_ANALYTICS_UNAVAILABLE = 'Cloudflare analytics unavailable';

const usageNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The Worker's error phrase, kept short and plain (it is already sanitized there). */
function usageError(error: unknown): string {
  const raw = typeof error === 'string' ? error.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  return raw ? `${CF_ANALYTICS_UNAVAILABLE} (${raw.replace(/\.$/, '')}).` : `${CF_ANALYTICS_UNAVAILABLE}.`;
}

/** The Worker does not read the plan, so the note says which allowance the meter uses. */
function allowanceNote(u: WorkerCloudflareUsage, allowance: string): string {
  return u.plan === 'free'
    ? `Workers Free allows ${allowance}.`
    : `The plan cannot be detected, so this is compared with the Free allowance of ${allowance}.`;
}

/**
 * The daily Cloudflare quotas (neurons, Worker requests, D1 rows). Measured when the Worker reports
 * `cloudflareUsage`; otherwise "Not reported" rows that say how to turn the measurement on.
 */
function cloudflareUsageRows(reply: WorkerLimitsReply, now: number): LimitRow[] {
  const daily = { resetsAt: nextUtcMidnightMs(now), resetText: 'Daily at 00:00 UTC' };
  const u = reply.cloudflareUsage;
  const usage = u && typeof u === 'object' && u.configured ? u : null;
  const neuronsBase = { id: 'cf-ai-neurons', group: 'cloudflare' as const, name: 'Workers AI neurons today', ...daily, docUrl: WORKERS_AI_PRICING_DOC };
  const requestsBase = { id: 'cf-requests', group: 'cloudflare' as const, name: 'Worker requests today', ...daily, docUrl: WORKERS_LIMITS_DOC };
  const d1Base = { group: 'cloudflare' as const, ...daily, docUrl: D1_PRICING_DOC };
  const d1Both = { ...d1Base, id: 'cf-d1-rows', name: 'D1 rows read and written per day' };
  const freeNeurons = `${WORKERS_AI_FREE_NEURONS_PER_DAY.toLocaleString('en-US')} neurons per day`;
  const freeRequests = `${WORKERS_FREE_REQUESTS_PER_DAY.toLocaleString('en-US')} requests per day`;
  const freeRead = `${(D1_FREE_ROWS_READ_PER_DAY / 1e6).toLocaleString('en-US')} million rows read per day`;
  const freeWritten = `${D1_FREE_ROWS_WRITTEN_PER_DAY.toLocaleString('en-US')} rows written per day`;
  const freeRows = `${(D1_FREE_ROWS_READ_PER_DAY / 1e6).toLocaleString('en-US')} million rows read and ${freeWritten}`;

  if (!usage) {
    return [
      notMeasuredRow({ ...neuronsBase, why: `Workers AI does not report neurons to the Worker. The free allowance is ${freeNeurons}; see the Cloudflare dashboard.` }),
      notMeasuredRow({ ...requestsBase, why: `${WORKER_NOT_REPORTED} Workers Free allows ${freeRequests}. ${CF_ANALYTICS_HOWTO}` }),
      notMeasuredRow({ ...d1Both, why: `${WORKER_NOT_REPORTED} Workers Free allows ${freeRows}. ${CF_ANALYTICS_HOWTO}` }),
    ];
  }

  const measuredAt = usageNumber(usage.measuredAt) ?? now;
  const down = (base: typeof neuronsBase | typeof requestsBase | typeof d1Both, error: unknown): LimitRow =>
    makeRow({
      ...base,
      state: 'error',
      label: 'Analytics unavailable',
      measuredAt,
      note: `${usageError(error)} The other rows are not affected; open the tab again in a minute to retry.`,
    });

  const rows: LimitRow[] = [];
  const neurons = usageNumber(usage.neurons);
  rows.push(
    neurons !== null
      ? makeRow({ ...neuronsBase, used: neurons, limit: WORKERS_AI_FREE_NEURONS_PER_DAY, measuredAt, note: `Whole account, today (UTC). ${allowanceNote(usage, freeNeurons)}` })
      : down(neuronsBase, usage.neuronsError ?? (usage.available ? undefined : usage.error))
  );
  if (!usage.available) {
    rows.push(down(requestsBase, usage.error), down(d1Both, usage.error));
    return rows;
  }
  const requests = usageNumber(usage.workerRequests);
  rows.push(
    requests !== null
      ? makeRow({ ...requestsBase, used: requests, limit: WORKERS_FREE_REQUESTS_PER_DAY, measuredAt, note: `All Workers in the account, today (UTC). ${allowanceNote(usage, freeRequests)}` })
      : notMeasuredRow({ ...requestsBase, measuredAt, why: 'Cloudflare analytics returned no request count for today.' })
  );
  const read = usageNumber(usage.d1RowsRead);
  const written = usageNumber(usage.d1RowsWritten);
  if (read === null && written === null) {
    rows.push(notMeasuredRow({ ...d1Both, measuredAt, why: 'Cloudflare analytics returned no D1 row counts for today.' }));
    return rows;
  }
  const allDbs = 'All D1 databases in the account, today (UTC).';
  const readBase = { ...d1Base, id: 'cf-d1-rows-read', name: 'D1 rows read today', measuredAt };
  const writtenBase = { ...d1Base, id: 'cf-d1-rows-written', name: 'D1 rows written today', measuredAt };
  rows.push(
    read !== null
      ? makeRow({ ...readBase, used: read, limit: D1_FREE_ROWS_READ_PER_DAY, note: `${allDbs} ${allowanceNote(usage, freeRead)}` })
      : notMeasuredRow({ ...readBase, why: 'Cloudflare analytics returned no rows-read count for today.' }),
    written !== null
      ? makeRow({ ...writtenBase, used: written, limit: D1_FREE_ROWS_WRITTEN_PER_DAY, note: `${allDbs} ${allowanceNote(usage, freeWritten)}` })
      : notMeasuredRow({ ...writtenBase, why: 'Cloudflare analytics returned no rows-written count for today.' })
  );
  return rows;
}

/** Rows for a Worker that answered GET /limits. */
export function workerLimitRows(reply: WorkerLimitsReply, now = Date.now()): LimitRow[] {
  const measuredAt = typeof reply.serverTime === 'number' ? reply.serverTime : now;
  const daily = { resetsAt: nextUtcMidnightMs(now), resetText: 'Daily at 00:00 UTC' };
  const rows: LimitRow[] = [];
  const d1 = reply.d1;
  const counts = d1
    ? `${d1.videoCount.toLocaleString('en-US')} indexed videos, ${d1.chunkCount.toLocaleString('en-US')} chunks, ${d1.kbEntryCount.toLocaleString('en-US')} synced Library entries.`
    : '';
  if (d1 && typeof d1.sizeBytes === 'number') {
    rows.push(
      makeRow({
        id: 'cf-d1-size',
        group: 'cloudflare',
        name: 'D1 database size',
        used: d1.sizeBytes,
        limit: D1_MAX_DATABASE_BYTES_FREE,
        unit: 'bytes',
        measuredAt,
        note: `${counts} Compared with the Workers Free cap of ${formatBytes(D1_MAX_DATABASE_BYTES_FREE)} per database; Workers Paid allows ${formatBytes(D1_MAX_DATABASE_BYTES_PAID)}.`,
        docUrl: D1_LIMITS_DOC,
      })
    );
  } else {
    rows.push(
      notMeasuredRow({
        id: 'cf-d1-size',
        group: 'cloudflare',
        name: 'D1 database size',
        measuredAt,
        why: `D1 did not report the database size. ${counts}`.trim(),
        docUrl: D1_LIMITS_DOC,
      })
    );
  }

  const ai = reply.workersAi;
  if (ai?.counterAvailable && typeof ai.calls === 'number') {
    rows.push(
      makeRow({
        id: 'cf-ai-calls',
        group: 'cloudflare',
        name: 'Workers AI calls today',
        used: ai.calls,
        limit: null,
        measuredAt,
        ...daily,
        note:
          reply.cloudflareUsage?.configured
            ? 'Embedding calls made by this Worker today (UTC). Neurons used by the whole account are in "Workers AI neurons today".'
            : `Embedding calls made by this Worker today (UTC). The free allowance is ${WORKERS_AI_FREE_NEURONS_PER_DAY.toLocaleString('en-US')} neurons per day, but Workers AI does not report neurons used to the Worker, so how close you are cannot be shown here. See the Cloudflare dashboard.`,
        docUrl: WORKERS_AI_PRICING_DOC,
      })
    );
  } else {
    rows.push(
      notMeasuredRow({
        id: 'cf-ai-calls',
        group: 'cloudflare',
        name: 'Workers AI calls today',
        measuredAt,
        ...daily,
        why: 'The Worker has no call counter yet: apply its D1 migrations (0003_ai_usage_daily.sql). Neurons are not reported to the Worker either.',
        docUrl: WORKERS_AI_PRICING_DOC,
      })
    );
  }

  rows.push(...cloudflareUsageRows(reply, now));

  const gh = reply.github;
  if (gh?.configured) {
    if (gh.core) {
      rows.push(githubRow('gh-worker', 'GitHub API (Worker backup token)', gh.core, measuredAt, 'Used by the Worker for its server-side GitHub backup.'));
    } else {
      rows.push(
        makeRow({
          id: 'gh-worker',
          group: 'github',
          name: 'GitHub API (Worker backup token)',
          state: 'error',
          measuredAt,
          note: gh.error ? `${gh.error}.` : 'The Worker could not read the GitHub rate limit.',
          docUrl: GITHUB_RATE_LIMIT_DOC,
        })
      );
    }
  }
  return rows;
}

/** The single row shown when the configured Worker predates GET /limits. */
export function workerNeedsRedeployRow(now = Date.now()): LimitRow {
  return makeRow({
    id: 'cf-worker',
    group: 'cloudflare',
    name: 'Cloudflare Worker',
    state: 'error',
    label: 'Needs redeploy',
    measuredAt: now,
    note: 'Worker needs redeploy: it has no /limits route yet. Deploy the current cloudflare-rag Worker and apply its D1 migrations to see its limits here.',
    docUrl: WORKERS_LIMITS_DOC,
  });
}

/** Most urgent first within the report order: nearly out, getting close, errors, then the rest. */
export function worstState(rows: Array<Pick<LimitRow, 'state'>>): LimitState | null {
  const order: LimitState[] = ['nearly-out', 'close', 'error'];
  for (const s of order) if (rows.some((r) => r.state === s)) return s;
  return rows.length ? 'ok' : null;
}
