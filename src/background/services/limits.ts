/**
 * Limits tab (LIMITS_GET): measures every quota ChapterMind depends on and returns display rows.
 * Secrets stay here: rows carry numbers and plain notes only, and error text is scrubbed of every
 * configured secret before it leaves the service worker. Nothing here makes a paid call: AI provider
 * limits come from the headers of normal calls, recorded by recordProviderRateLimit().
 */

import type { AiProvider, ExtensionSettings } from '../../shared/types';
import {
  githubRow,
  makeRow,
  nextUtcMidnightMs,
  notMeasuredRow,
  providerName,
  providerRateLimitRows,
  workerLimitRows,
  workerNeedsRedeployRow,
  type LimitGroup,
  type LimitRow,
  type LimitsReport,
  type ProviderRateLimit,
} from '../../shared/limits';
import {
  ANTHROPIC_RATE_LIMITS_DOC,
  CHROME_STORAGE_DOC,
  CHROME_STORAGE_LOCAL_QUOTA_BYTES,
  CHROME_STORAGE_SESSION_QUOTA_BYTES,
  DEEPSEEK_RATE_LIMITS_DOC,
  GEMINI_RATE_LIMITS_DOC,
  GITHUB_RATE_LIMIT_DOC,
  OPENAI_RATE_LIMITS_DOC,
  OPENROUTER_LIMITS_DOC,
} from '../../shared/service-limits';
import { scrubSecret } from '../../shared/ai-client';
import { fetchGithubRateLimit } from '../../shared/github-sync';
import { fetchRagLimits } from '../../shared/rag-client';
import { getAllEntries } from '../../shared/kb-storage';
import { OUTBOX_DEFAULTS } from '../../shared/rag-outbox';
import {
  EPHEMERAL_CAP,
  EPHEMERAL_MAX_BYTES,
  EPHEMERAL_SESSION_KEY,
  approxSerializedBytes,
  normalizeEphemeralStore,
} from '../../shared/ephemeral-analysis';
import { effectiveDailyLimit, type OpenRouterKeyInfo } from '../../shared/openrouter';
import { loadSettings } from './settings-store';
import { getKeyInfo, loadUsage } from './ai';
import { kbSync, ragAuthFrom } from './kb-sync';

export const AI_RATE_LIMITS_KEY = 'chaptermind_ai_ratelimits_v1';

const PROVIDER_DOCS: Partial<Record<AiProvider, string>> = {
  openai: OPENAI_RATE_LIMITS_DOC,
  anthropic: ANTHROPIC_RATE_LIMITS_DOC,
  deepseek: DEEPSEEK_RATE_LIMITS_DOC,
  gemini: GEMINI_RATE_LIMITS_DOC,
  openrouter: OPENROUTER_LIMITS_DOC,
};

/** Keeps the latest rate-limit headers per provider. Never throws (called after normal AI calls). */
export async function recordProviderRateLimit(rec: ProviderRateLimit | null | undefined): Promise<void> {
  if (!rec) return;
  try {
    const stored = (await chrome.storage.local.get(AI_RATE_LIMITS_KEY))[AI_RATE_LIMITS_KEY];
    const all = stored && typeof stored === 'object' ? (stored as Record<string, ProviderRateLimit>) : {};
    await chrome.storage.local.set({ [AI_RATE_LIMITS_KEY]: { ...all, [rec.provider]: rec } });
  } catch {
    /* informational only */
  }
}

async function loadProviderRateLimits(): Promise<Partial<Record<AiProvider, ProviderRateLimit>>> {
  const stored = (await chrome.storage.local.get(AI_RATE_LIMITS_KEY))[AI_RATE_LIMITS_KEY];
  return stored && typeof stored === 'object' ? (stored as Partial<Record<AiProvider, ProviderRateLimit>>) : {};
}

function secretsOf(s: ExtensionSettings): string[] {
  return [s.apiKey, s.githubToken, s.ragApiKey, s.ragCfAccessClientId, s.ragCfAccessClientSecret, ...Object.values(s.providerKeys ?? {})]
    .map((v) => (v ?? '').trim())
    .filter(Boolean) as string[];
}

/** Error text safe for the panel: every configured secret and known key shape is redacted. */
export function safeErrorText(err: unknown, settings: ExtensionSettings): string {
  let text = err instanceof Error ? err.message : String(err);
  for (const secret of secretsOf(settings)) text = scrubSecret(text, secret);
  text = text.replace(/\b(?:github_pat_|ghp_|gho_|ghu_|ghs_)[A-Za-z0-9_]{6,}/g, '[redacted]');
  return text.slice(0, 240);
}

function errorRow(id: string, group: LimitGroup, name: string, note: string, docUrl?: string): LimitRow {
  return makeRow({ id, group, name, state: 'error', note, measuredAt: Date.now(), docUrl });
}

function offRow(id: string, group: LimitGroup, name: string, note: string): LimitRow {
  return makeRow({ id, group, name, state: 'off', note });
}

type StorageAreaWithBytes = chrome.storage.StorageArea & { QUOTA_BYTES?: number };

async function bytesInUse(area: StorageAreaWithBytes | undefined): Promise<number | null> {
  if (!area || typeof area.getBytesInUse !== 'function') return null;
  try {
    const n = await area.getBytesInUse(null);
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

async function browserRows(): Promise<LimitRow[]> {
  const now = Date.now();
  const rows: LimitRow[] = [];
  const local = chrome.storage.local as StorageAreaWithBytes;
  const session = chrome.storage.session as StorageAreaWithBytes | undefined;

  const localUsed = await bytesInUse(local);
  const localQuota = typeof local.QUOTA_BYTES === 'number' ? local.QUOTA_BYTES : CHROME_STORAGE_LOCAL_QUOTA_BYTES;
  rows.push(
    localUsed === null
      ? notMeasuredRow({ id: 'browser-local', group: 'browser', name: 'Extension storage (settings, queue, logs)', why: 'This browser does not report chrome.storage.local usage.', docUrl: CHROME_STORAGE_DOC })
      : makeRow({
          id: 'browser-local',
          group: 'browser',
          name: 'Extension storage (settings, queue, logs)',
          used: localUsed,
          limit: localQuota,
          unit: 'bytes',
          measuredAt: now,
          note: 'chrome.storage.local. The extension does not ask for unlimited storage, so this cap applies.',
          docUrl: CHROME_STORAGE_DOC,
        })
  );

  const sessionUsed = await bytesInUse(session);
  const sessionQuota = typeof session?.QUOTA_BYTES === 'number' ? session.QUOTA_BYTES : CHROME_STORAGE_SESSION_QUOTA_BYTES;
  rows.push(
    sessionUsed === null
      ? notMeasuredRow({ id: 'browser-session', group: 'browser', name: 'Session storage', why: 'This browser does not report chrome.storage.session usage.', docUrl: CHROME_STORAGE_DOC })
      : makeRow({
          id: 'browser-session',
          group: 'browser',
          name: 'Session storage',
          used: sessionUsed,
          limit: sessionQuota,
          unit: 'bytes',
          resetText: 'Cleared when the browser closes',
          measuredAt: now,
          note: 'chrome.storage.session, shared by unsaved analyses and other session data.',
          docUrl: CHROME_STORAGE_DOC,
        })
  );

  try {
    const raw = session ? (await session.get(EPHEMERAL_SESSION_KEY))[EPHEMERAL_SESSION_KEY] : undefined;
    const store = normalizeEphemeralStore(raw);
    const bytes = approxSerializedBytes(store);
    rows.push(
      makeRow({
        id: 'browser-unsaved',
        group: 'browser',
        name: 'Unsaved analyses',
        used: Number.isFinite(bytes) ? bytes : null,
        limit: EPHEMERAL_MAX_BYTES,
        unit: 'bytes',
        resetText: 'Cleared when the browser closes',
        measuredAt: now,
        note: `${store.records.length} of ${EPHEMERAL_CAP} kept. When either cap is reached the oldest unsaved analysis is dropped; Keep in Library saves one for good.`,
      })
    );
  } catch {
    rows.push(notMeasuredRow({ id: 'browser-unsaved', group: 'browser', name: 'Unsaved analyses', why: 'Session storage could not be read.' }));
  }

  const estimate = await (async () => {
    try {
      const nav = (globalThis as { navigator?: Navigator }).navigator;
      return nav?.storage?.estimate ? await nav.storage.estimate() : null;
    } catch {
      return null;
    }
  })();
  let entryCount: number | null = null;
  let trashed = 0;
  try {
    const entries = await getAllEntries();
    trashed = entries.filter((e) => e.trashedAt).length;
    entryCount = entries.length - trashed;
  } catch {
    entryCount = null;
  }
  const libraryNote =
    entryCount === null
      ? 'The Library could not be read.'
      : `${entryCount.toLocaleString('en-US')} videos in the Library${trashed ? `, ${trashed} in Trash` : ''}. There is no fixed number of entries.`;
  if (estimate && typeof estimate.usage === 'number' && typeof estimate.quota === 'number') {
    rows.push(
      makeRow({
        id: 'browser-library',
        group: 'browser',
        name: 'Library database',
        used: estimate.usage,
        limit: estimate.quota,
        unit: 'bytes',
        measuredAt: now,
        note: `${libraryNote} Space the browser grants this extension (IndexedDB); it depends on free disk space.`,
      })
    );
  } else {
    rows.push(
      makeRow({
        id: 'browser-library',
        group: 'browser',
        name: 'Library database',
        used: entryCount,
        limit: null,
        measuredAt: now,
        note: `${libraryNote} This browser does not report how much space is left.`,
      })
    );
  }

  try {
    const status = await kbSync.outboxStatus();
    rows.push(
      makeRow({
        id: 'browser-outbox',
        group: 'browser',
        name: 'Search index outbox',
        used: status.pending,
        limit: OUTBOX_DEFAULTS.maxRecords,
        measuredAt: now,
        note: 'Library changes waiting to reach the search index. Past the cap the oldest pending index updates are dropped (deletes are kept).',
      })
    );
  } catch {
    /* outbox unreadable: nothing useful to show */
  }
  return rows;
}

async function aiRows(settings: ExtensionSettings): Promise<LimitRow[]> {
  const provider = settings.apiProvider;
  const name = providerName(provider);
  const hasKey = Boolean((settings.apiKey ?? '').trim());
  const docUrl = PROVIDER_DOCS[provider];
  if (provider === 'custom') {
    return [offRow('ai-custom', 'ai', 'Custom AI server', 'Your own server (Ollama, LM Studio, ...): no hosted quota to show.')];
  }
  if (!hasKey) {
    return [
      offRow(
        `ai-${provider}`,
        'ai',
        `${name} API`,
        settings.aiMode === 'subscription'
          ? 'AI runs through your web subscription tab; there is no API quota to show.'
          : `No ${name} API key is set.`
      ),
    ];
  }

  if (provider === 'openrouter') {
    const rows: LimitRow[] = [];
    const usage = await loadUsage();
    let keyInfo: OpenRouterKeyInfo | null = null;
    try {
      keyInfo = await getKeyInfo(settings.apiKey); // free key check, cached for 10 minutes
    } catch {
      keyInfo = null;
    }
    const daily = { resetsAt: nextUtcMidnightMs(), resetText: 'Daily at 00:00 UTC' };
    rows.push(
      makeRow({
        id: 'ai-openrouter-free',
        group: 'ai',
        name: 'OpenRouter free requests today',
        used: usage.requests,
        limit: effectiveDailyLimit(settings.openrouterDailyCap, keyInfo),
        ...daily,
        measuredAt: usage.lastRequestAt ?? null,
        note: "Counted by ChapterMind in this browser against OpenRouter's free-model daily limit (or your lower cap).",
        docUrl,
      })
    );
    if ((settings.openrouterPaidDailyCap ?? 0) > 0) {
      rows.push(
        makeRow({
          id: 'ai-openrouter-paid',
          group: 'ai',
          name: 'OpenRouter paid requests today',
          used: usage.paidRequests,
          limit: settings.openrouterPaidDailyCap,
          ...daily,
          measuredAt: usage.lastRequestAt ?? null,
          note: 'Your own daily cap for paid models.',
          docUrl,
        })
      );
    }
    if (keyInfo && keyInfo.limit !== null && keyInfo.limitRemaining !== null) {
      rows.push(
        makeRow({
          id: 'ai-openrouter-credit',
          group: 'ai',
          name: 'OpenRouter key credit (USD)',
          used: Math.max(0, keyInfo.limit - keyInfo.limitRemaining),
          limit: keyInfo.limit,
          measuredAt: keyInfo.fetchedAt,
          note: 'Credit limit set on this key.',
          docUrl,
        })
      );
    }
    const rl = usage.rateLimit;
    if (rl && typeof rl.limit === 'number' && typeof rl.remaining === 'number') {
      rows.push(
        makeRow({
          id: 'ai-openrouter-window',
          group: 'ai',
          name: 'OpenRouter rate window',
          used: Math.max(0, rl.limit - rl.remaining),
          limit: rl.limit,
          resetsAt: rl.resetAt ?? null,
          measuredAt: usage.lastRequestAt ?? null,
          note: 'From the headers of the last OpenRouter reply.',
          docUrl,
        })
      );
    }
    return rows;
  }

  const recorded = (await loadProviderRateLimits())[provider];
  if (recorded) {
    const rows = providerRateLimitRows(recorded, docUrl);
    if (rows.length) return rows;
  }
  if (provider === 'gemini') {
    return [
      notMeasuredRow({
        id: 'ai-gemini',
        group: 'ai',
        name: 'Gemini API',
        why: 'Gemini replies carry no rate-limit headers. See your usage and limits in Google AI Studio.',
        docUrl,
      }),
    ];
  }
  if (provider === 'deepseek') {
    return [
      notMeasuredRow({
        id: 'ai-deepseek',
        group: 'ai',
        name: 'DeepSeek API',
        why: 'DeepSeek does not publish fixed rate limits or send rate-limit headers. Your balance is on platform.deepseek.com.',
        docUrl,
      }),
    ];
  }
  return [
    notMeasuredRow({
      id: `ai-${provider}`,
      group: 'ai',
      name: `${name} API`,
      why: `No ${name} reply recorded yet. The limits are read from the headers of your next normal AI call; no extra paid call is made to check them.`,
      docUrl,
    }),
  ];
}

async function githubRows(settings: ExtensionSettings): Promise<LimitRow[]> {
  const name = 'GitHub API (backup token)';
  if (!settings.githubToken.trim() || !settings.githubRepo.trim()) {
    return [offRow('gh-ext', 'github', name, 'GitHub backup is not set up in this browser.')];
  }
  try {
    const core = await fetchGithubRateLimit(settings.githubToken);
    return [githubRow('gh-ext', name, core, Date.now(), 'Every backup push and pull uses this hourly allowance.')];
  } catch (err) {
    return [errorRow('gh-ext', 'github', name, `${safeErrorText(err, settings)}.`, GITHUB_RATE_LIMIT_DOC)];
  }
}

async function workerRows(settings: ExtensionSettings): Promise<LimitRow[]> {
  if (!settings.ragEndpointUrl.trim()) {
    return [offRow('cf-worker', 'cloudflare', 'Cloudflare Worker', 'The search index Worker is not set up.')];
  }
  try {
    const res = await fetchRagLimits(settings.ragEndpointUrl, ragAuthFrom(settings));
    if (res.outdated) return [workerNeedsRedeployRow()];
    return workerLimitRows(res.limits);
  } catch (err) {
    return [errorRow('cf-worker', 'cloudflare', 'Cloudflare Worker', safeErrorText(err, settings))];
  }
}

export async function buildLimitsReport(): Promise<LimitsReport> {
  const settings = await loadSettings();
  const safe = async (fn: () => Promise<LimitRow[]>, id: string, group: LimitGroup, name: string) => {
    try {
      return await fn();
    } catch (err) {
      return [errorRow(id, group, name, safeErrorText(err, settings))];
    }
  };
  const [ai, github, cloudflare, browser] = await Promise.all([
    safe(() => aiRows(settings), 'ai', 'ai', 'AI engine'),
    safe(() => githubRows(settings), 'gh-ext', 'github', 'GitHub API'),
    safe(() => workerRows(settings), 'cf-worker', 'cloudflare', 'Cloudflare Worker'),
    safe(browserRows, 'browser', 'browser', 'Browser storage'),
  ]);
  // Worker rows may include the Worker's own GitHub token: keep GitHub rows together.
  const all = [...ai, ...github, ...cloudflare, ...browser];
  const order: LimitGroup[] = ['ai', 'github', 'cloudflare', 'browser'];
  const rows = order.flatMap((g) => all.filter((r) => r.group === g));
  return { ok: true, checkedAt: Date.now(), rows };
}
