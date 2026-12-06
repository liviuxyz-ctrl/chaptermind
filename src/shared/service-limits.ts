/**
 * Published quotas of the services ChapterMind depends on, for the Limits tab. One place, with the
 * page each number comes from. Numbers checked against those pages in December 2026; when a
 * service changes a quota, change it here.
 */

// Byte sizes are binary (1 MB = 1,048,576 bytes), as Chrome states its storage quotas. Cloudflare
// writes "500 MB" / "10 GB" without saying which; binary is assumed here, so the panel shows the
// same round numbers as the docs.
const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Cloudflare D1: maximum size of one database. https://developers.cloudflare.com/d1/platform/limits/ */
export const D1_MAX_DATABASE_BYTES_FREE = 500 * MB;
/** Cloudflare D1, Workers Paid. https://developers.cloudflare.com/d1/platform/limits/ */
export const D1_MAX_DATABASE_BYTES_PAID = 10 * GB;
export const D1_LIMITS_DOC = 'https://developers.cloudflare.com/d1/platform/limits/';

/** Cloudflare D1, Workers Free: rows read per day (reset 00:00 UTC). https://developers.cloudflare.com/d1/platform/pricing/ */
export const D1_FREE_ROWS_READ_PER_DAY = 5_000_000;
/** Cloudflare D1, Workers Free: rows written per day (reset 00:00 UTC). https://developers.cloudflare.com/d1/platform/pricing/ */
export const D1_FREE_ROWS_WRITTEN_PER_DAY = 100_000;
export const D1_PRICING_DOC = 'https://developers.cloudflare.com/d1/platform/pricing/';

/** Workers AI: free allocation per day, Free and Paid plans (reset 00:00 UTC). https://developers.cloudflare.com/workers-ai/platform/pricing/ */
export const WORKERS_AI_FREE_NEURONS_PER_DAY = 10_000;
export const WORKERS_AI_PRICING_DOC = 'https://developers.cloudflare.com/workers-ai/platform/pricing/';

/** Cloudflare Workers Free: requests per day (reset 00:00 UTC). https://developers.cloudflare.com/workers/platform/limits/ */
export const WORKERS_FREE_REQUESTS_PER_DAY = 100_000;
export const WORKERS_LIMITS_DOC = 'https://developers.cloudflare.com/workers/platform/limits/';

/**
 * chrome.storage.local without the "unlimitedStorage" permission (the manifest does not ask for it):
 * 10 MB since Chrome 114. https://developer.chrome.com/docs/extensions/reference/api/storage#property-local
 */
export const CHROME_STORAGE_LOCAL_QUOTA_BYTES = 10_485_760;
/** chrome.storage.session: 10 MB. https://developer.chrome.com/docs/extensions/reference/api/storage#property-session */
export const CHROME_STORAGE_SESSION_QUOTA_BYTES = 10_485_760;
export const CHROME_STORAGE_DOC = 'https://developer.chrome.com/docs/extensions/reference/api/storage';

/** GitHub REST API: the limit itself is read live from GET /rate_limit (free, not counted). */
export const GITHUB_RATE_LIMIT_DOC = 'https://docs.github.com/en/rest/rate-limit/rate-limit';

/** OpenRouter free-model limits live in openrouter.ts (FREE_TIER_DAILY_LIMIT / PAID_TIER_DAILY_LIMIT). */
export const OPENROUTER_LIMITS_DOC = 'https://openrouter.ai/docs/api-reference/limits';
/** OpenAI sends x-ratelimit-* headers on every reply. */
export const OPENAI_RATE_LIMITS_DOC = 'https://platform.openai.com/docs/guides/rate-limits';
/** Anthropic sends anthropic-ratelimit-* headers on every reply. */
export const ANTHROPIC_RATE_LIMITS_DOC = 'https://docs.anthropic.com/en/api/rate-limits';
/** Gemini replies carry no rate-limit headers; usage is shown in Google AI Studio. */
export const GEMINI_RATE_LIMITS_DOC = 'https://ai.google.dev/gemini-api/docs/rate-limits';
/** DeepSeek does not publish fixed rate limits. */
export const DEEPSEEK_RATE_LIMITS_DOC = 'https://api-docs.deepseek.com/quick_start/rate_limit';
