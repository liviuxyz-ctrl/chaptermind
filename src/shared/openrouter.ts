/**
 * OpenRouter helpers: free-model discovery & ranking, rate-limit header parsing,
 * key/limit introspection and a local daily-usage budget guard.
 *
 * Everything here is pure (or takes an injectable fetch) so it can be unit-tested.
 */

import { FETCH_TIMEOUTS, fetchWithTimeout } from './fetch-timeout';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENROUTER_FREE_ROUTER = 'openrouter/free';
export const OPENROUTER_APP_URL = 'https://github.com/liviuxyz-ctrl/chaptermind';
export const OPENROUTER_APP_TITLE = 'ChapterMind';

/** OpenRouter limits for `:free` models (per UTC day). */
export const FREE_TIER_DAILY_LIMIT = 50;
export const PAID_TIER_DAILY_LIMIT = 1000;
export const FREE_MODEL_RPM = 20;
/** OpenRouter accepts a short list of fallback models per request. */
export const MAX_FALLBACK_MODELS = 3;

export interface OpenRouterModel {
  id: string;
  name: string;
  contextLength: number;
  isFree: boolean;
  supportsJson: boolean;
  /** text in → text out */
  isText: boolean;
  description: string;
}

export interface RateLimitSnapshot {
  limit?: number;
  remaining?: number;
  /** epoch ms */
  resetAt?: number;
}

export interface OpenRouterKeyInfo {
  label: string;
  isFreeTier: boolean;
  /** credit limit on the key in USD, null = unlimited */
  limit: number | null;
  limitRemaining: number | null;
  usage: number;
  fetchedAt: number;
}

export interface OpenRouterUsageState {
  /** UTC day key YYYY-MM-DD the counters belong to */
  day: string;
  /** Free-model requests today */
  requests: number;
  /** Paid/non-free requests today */
  paidRequests: number;
  failed: number;
  lastModel?: string;
  lastRequestAt?: number;
  /** epoch ms; set when OpenRouter answers 429 */
  cooldownUntil?: number;
  rateLimit?: RateLimitSnapshot;
  /** sliding window of free-model request timestamps (last minute) for RPM pacing */
  recent: number[];
}

// ---------------------------------------------------------------------------
// Model discovery & ranking
// ---------------------------------------------------------------------------

interface RawModel {
  id?: string;
  name?: string;
  description?: string;
  context_length?: number;
  pricing?: Record<string, string | number | undefined>;
  architecture?: { input_modalities?: string[]; output_modalities?: string[]; modality?: string };
  supported_parameters?: string[];
  expiration_date?: string | null;
}

export function isFreeModelId(id: string): boolean {
  const clean = id.trim();
  return clean === OPENROUTER_FREE_ROUTER || /:free$/i.test(clean);
}

function priceIsZero(v: string | number | undefined): boolean {
  if (v === undefined || v === null || v === '') return true;
  const n = Number(v);
  return Number.isFinite(n) && n === 0;
}

/** Ids that are free but useless for long-form text analysis. */
const EXCLUDED_ID_PATTERN =
  /(toolcall|guard|moderat|embed|rerank|tts|whisper|audio|lyria|music|image|vision-only|ocr)/i;

export function normalizeModels(raw: unknown): OpenRouterModel[] {
  const list = (raw as { data?: RawModel[] })?.data;
  if (!Array.isArray(list)) return [];
  const out: OpenRouterModel[] = [];
  for (const m of list) {
    if (!m?.id || typeof m.id !== 'string') continue;
    const pricing = m.pricing ?? {};
    const isFree =
      isFreeModelId(m.id) || (priceIsZero(pricing.prompt) && priceIsZero(pricing.completion) && priceIsZero(pricing.request));
    const params = m.supported_parameters ?? [];
    out.push({
      id: m.id,
      name: (m.name || m.id).slice(0, 120),
      contextLength: Number(m.context_length) || 0,
      isFree,
      supportsJson: params.includes('response_format') || params.includes('structured_outputs'),
      isText: isTextModel(m),
      description: (m.description ?? '').slice(0, 280),
    });
  }
  return out;
}

function isTextModel(m: RawModel): boolean {
  const outMods = m.architecture?.output_modalities;
  const inMods = m.architecture?.input_modalities;
  if (Array.isArray(outMods) && !outMods.includes('text')) return false;
  if (Array.isArray(inMods) && !inMods.includes('text')) return false;
  if (!outMods && m.architecture?.modality && !/->\s*text/.test(m.architecture.modality)) return false;
  return true;
}

/** Rough parameter-count estimate from the id (e.g. "31b", "550b-a55b", "1.7b"). */
export function estimateParamsB(id: string): number | null {
  const matches = [...id.toLowerCase().matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z])/g)];
  if (matches.length === 0) return null;
  return Math.max(...matches.map((m) => Number(m[1])));
}

const STRONG_FAMILY_PATTERN =
  /(deepseek|qwen|llama-3\.[3-9]|llama-4|gemma-[3-9]|nemotron.*(super|ultra)|glm|kimi|mistral-(medium|large|small-3)|gpt-oss|grok|minimax|hermes)/i;

export function scoreFreeModel(m: OpenRouterModel): number {
  if (m.id === OPENROUTER_FREE_ROUTER) return -1; // router is always appended as the last fallback
  let score = 0;
  score += Math.min(m.contextLength, 256_000) / 16_000; // up to +16 for long context (long transcripts)
  if (m.supportsJson) score += 6;
  if (STRONG_FAMILY_PATTERN.test(m.id)) score += 8;
  const params = estimateParamsB(m.id);
  if (params !== null) {
    if (params < 4) score -= 25;
    else if (params < 10) score -= 8;
    else if (params >= 70) score += 6;
    else if (params >= 25) score += 3;
  }
  if (/preview|experimental|beta/i.test(m.id)) score -= 1;
  if (m.id.startsWith('~')) score -= 2; // floating aliases: prefer pinned ids
  return score;
}

/** Free, text-in/text-out, analysis-capable models, best first (router excluded). */
export function rankFreeModels(models: OpenRouterModel[]): OpenRouterModel[] {
  return models
    .filter(
      (m) =>
        m.isFree &&
        isFreeModelId(m.id) &&
        m.id !== OPENROUTER_FREE_ROUTER &&
        m.isText &&
        !EXCLUDED_ID_PATTERN.test(m.id) &&
        m.contextLength >= 16_000
    )
    .sort((a, b) => scoreFreeModel(b) - scoreFreeModel(a) || a.id.localeCompare(b.id));
}

/**
 * Build the fallback chain for "Auto free" mode: the best ranked free models followed by
 * OpenRouter's own free router as a last resort. Every entry is guaranteed to be free.
 */
export function buildAutoFreeCandidates(
  ranked: OpenRouterModel[],
  avoid: string[] = [],
  max = MAX_FALLBACK_MODELS
): string[] {
  const picks = ranked
    .map((m) => m.id)
    .filter((id) => isFreeModelId(id) && !avoid.includes(id))
    .slice(0, Math.max(0, max - 1));
  return [...picks, OPENROUTER_FREE_ROUTER];
}

export async function fetchOpenRouterModels(fetchFn: typeof fetch = fetch): Promise<OpenRouterModel[]> {
  const res = await fetchWithTimeout(
    `${OPENROUTER_BASE_URL}/models`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
    },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'OpenRouter models request'
  );
  if (!res.ok) throw new Error(`OpenRouter models HTTP ${res.status}`);
  return normalizeModels(await res.json());
}

// ---------------------------------------------------------------------------
// Key info & rate limits
// ---------------------------------------------------------------------------

export async function fetchOpenRouterKeyInfo(
  apiKey: string,
  fetchFn: typeof fetch = fetch
): Promise<OpenRouterKeyInfo> {
  const res = await fetchWithTimeout(
    `${OPENROUTER_BASE_URL}/key`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      credentials: 'omit',
    },
    FETCH_TIMEOUTS.short,
    fetchFn,
    'OpenRouter key check'
  );
  if (res.status === 401 || res.status === 403) {
    throw new Error('OpenRouter rejected this API key (401). Create a new one at openrouter.ai/keys.');
  }
  if (!res.ok) throw new Error(`OpenRouter key check HTTP ${res.status}`);
  const body = (await res.json()) as { data?: Record<string, unknown> };
  const d = body.data ?? {};
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    label: typeof d.label === 'string' ? d.label.slice(0, 60) : '',
    isFreeTier: d.is_free_tier === true,
    limit: num(d.limit),
    limitRemaining: num(d.limit_remaining),
    usage: num(d.usage) ?? 0,
    fetchedAt: Date.now(),
  };
}

export function parseRateLimitHeaders(headers: Headers | undefined | null): RateLimitSnapshot | null {
  if (!headers || typeof headers.get !== 'function') return null;
  const limit = Number(headers.get('x-ratelimit-limit'));
  const remaining = Number(headers.get('x-ratelimit-remaining'));
  const resetRaw = Number(headers.get('x-ratelimit-reset'));
  const snap: RateLimitSnapshot = {};
  if (headers.get('x-ratelimit-limit') !== null && Number.isFinite(limit)) snap.limit = limit;
  if (headers.get('x-ratelimit-remaining') !== null && Number.isFinite(remaining)) snap.remaining = remaining;
  if (headers.get('x-ratelimit-reset') !== null && Number.isFinite(resetRaw) && resetRaw > 0) {
    // OpenRouter sends epoch ms; tolerate epoch seconds too.
    snap.resetAt = resetRaw < 1e12 ? resetRaw * 1000 : resetRaw;
  }
  return Object.keys(snap).length ? snap : null;
}

/** Milliseconds to wait before retrying, from Retry-After or the reset header. */
export function retryDelayMs(headers: Headers | undefined | null, now = Date.now()): number | null {
  const retryAfter = headers?.get?.('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  const snap = parseRateLimitHeaders(headers);
  if (snap?.resetAt) return Math.max(0, snap.resetAt - now);
  return null;
}

// ---------------------------------------------------------------------------
// Local daily budget
// ---------------------------------------------------------------------------

export function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMidnight(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export function emptyUsage(now = Date.now()): OpenRouterUsageState {
  return { day: utcDayKey(now), requests: 0, paidRequests: 0, failed: 0, recent: [] };
}

/** Resets counters when the UTC day rolls over and trims the RPM window. */
export function rollUsage(state: OpenRouterUsageState | null | undefined, now = Date.now()): OpenRouterUsageState {
  if (!state || state.day !== utcDayKey(now)) {
    return { ...emptyUsage(now), rateLimit: undefined };
  }
  return {
    ...state,
    paidRequests: Number.isFinite(state.paidRequests) ? state.paidRequests : 0,
    recent: (state.recent ?? []).filter((t) => now - t < 60_000),
    cooldownUntil: state.cooldownUntil && state.cooldownUntil > now ? state.cooldownUntil : undefined,
  };
}

/** Daily limit actually in force: the user's personal cap or OpenRouter's tier limit (whichever is lower). */
export function effectiveDailyLimit(
  userCap: number,
  keyInfo: Pick<OpenRouterKeyInfo, 'isFreeTier'> | null | undefined
): number {
  const tierLimit = keyInfo && !keyInfo.isFreeTier ? PAID_TIER_DAILY_LIMIT : FREE_TIER_DAILY_LIMIT;
  const cap = Number.isFinite(userCap) && userCap > 0 ? Math.floor(userCap) : 0;
  return cap > 0 ? Math.min(cap, tierLimit) : tierLimit;
}

export type BudgetCheck =
  | { ok: true; waitMs: number }
  | { ok: false; reason: string; resetAt: number };

/**
 * Decide whether another free request may be sent now.
 * `waitMs` > 0 means "allowed, but pace yourself" (RPM window full).
 */
export function checkBudget(
  state: OpenRouterUsageState,
  dailyLimit: number,
  now = Date.now()
): BudgetCheck {
  if (state.cooldownUntil && state.cooldownUntil > now) {
    return {
      ok: false,
      reason: `OpenRouter rate limit hit \u2014 cooling down until ${formatClock(state.cooldownUntil)}.`,
      resetAt: state.cooldownUntil,
    };
  }
  if (state.requests >= dailyLimit) {
    const resetAt = nextUtcMidnight(now);
    return {
      ok: false,
      reason: `Daily free limit reached (${state.requests}/${dailyLimit}). Resets at ${formatClock(resetAt)} (00:00 UTC).`,
      resetAt,
    };
  }
  const windowHits = state.recent.filter((t) => now - t < 60_000);
  if (windowHits.length >= FREE_MODEL_RPM) {
    const oldest = Math.min(...windowHits);
    return { ok: true, waitMs: Math.max(0, oldest + 60_000 - now) };
  }
  return { ok: true, waitMs: 0 };
}

export function checkPaidBudget(
  state: OpenRouterUsageState,
  paidDailyCap: number,
  now = Date.now()
): BudgetCheck {
  const cap = Number.isFinite(paidDailyCap) && paidDailyCap > 0 ? Math.floor(paidDailyCap) : 0;
  const used = Number.isFinite(state.paidRequests) ? state.paidRequests : 0;
  if (cap > 0 && used >= cap) {
    const resetAt = nextUtcMidnight(now);
    return {
      ok: false,
      reason: `Paid daily cap reached (${used}/${cap}). Resets at ${formatClock(resetAt)} (00:00 UTC).`,
      resetAt,
    };
  }
  return { ok: true, waitMs: 0 };
}

export function recordRequest(
  state: OpenRouterUsageState,
  result: {
    ok: boolean;
    isFree?: boolean;
    model?: string;
    rateLimit?: RateLimitSnapshot | null;
    cooldownUntil?: number;
  },
  now = Date.now()
): OpenRouterUsageState {
  const next = rollUsage(state, now);
  const isFree = result.isFree !== false;
  if (isFree) {
    next.requests += 1;
    next.recent = [...next.recent, now].slice(-FREE_MODEL_RPM * 2);
  } else {
    next.paidRequests += 1;
  }
  if (!result.ok) next.failed += 1;
  next.lastRequestAt = now;
  if (result.model) next.lastModel = result.model;
  if (result.rateLimit) next.rateLimit = result.rateLimit;
  if (result.cooldownUntil && result.cooldownUntil > now) next.cooldownUntil = result.cooldownUntil;
  return next;
}

export function formatClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

export function formatDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** Light sanity check for OpenRouter keys (they start with sk-or-). */
export function looksLikeOpenRouterKey(key: string): boolean {
  return /^sk-or-[A-Za-z0-9_-]{16,}$/.test(key.trim());
}

// ---------------------------------------------------------------------------
// OAuth PKCE (1-click "Connect with OpenRouter")
// ---------------------------------------------------------------------------

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function generatePkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const codeVerifier = toBase64Url(bytes);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function buildOpenRouterAuthUrl(callbackUrl: string, codeChallenge: string): string {
  const u = new URL(OPENROUTER_AUTH_URL);
  u.searchParams.set('callback_url', callbackUrl);
  u.searchParams.set('code_challenge', codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

export function extractAuthCode(redirectUrl: string): string {
  const u = new URL(redirectUrl);
  const err = u.searchParams.get('error');
  if (err) throw new Error(`OpenRouter authorization failed: ${err}`);
  const code = u.searchParams.get('code')?.trim();
  if (!code) throw new Error('OpenRouter did not return an authorization code.');
  return code;
}

export async function exchangeOpenRouterAuthCode(
  code: string,
  codeVerifier: string,
  fetchFn: typeof fetch = fetch
): Promise<{ key: string; userId?: string }> {
  const res = await fetchWithTimeout(
    `${OPENROUTER_BASE_URL}/auth/keys`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        code,
        code_verifier: codeVerifier,
        code_challenge_method: 'S256',
      }),
      credentials: 'omit',
    },
    FETCH_TIMEOUTS.medium,
    fetchFn,
    'OpenRouter sign-in'
  );
  if (!res.ok) {
    const raw = await res.text();
    throw new Error(`OpenRouter OAuth exchange HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  const data = (await res.json()) as { key?: string; user_id?: string };
  if (!data.key || typeof data.key !== 'string') {
    throw new Error('OpenRouter OAuth response did not include an API key.');
  }
  return { key: data.key.trim(), userId: data.user_id };
}
