/** OpenRouter usage/models/key-info caches and runAi, the single entry point for AI calls. */

import { usageCostUsd, type AnalysisRun } from '../../shared/ai-cost';
import type { ExtensionSettings } from '../../shared/types';
import { isModel } from '../../shared/account-providers';
import { resolveTaskSettings, type AiTaskSlot } from '../../shared/ai-routing';
import { parseAiAnalysisResponse } from '../../shared/prompts';
import { AiProviderError, callAiProviderDetailed, type AiCallResult } from '../../shared/ai-client';
import {
  buildAutoFreeCandidates,
  checkBudget,
  checkPaidBudget,
  effectiveDailyLimit,
  emptyUsage,
  fetchOpenRouterKeyInfo,
  fetchOpenRouterModels,
  isFreeModelId,
  nextUtcMidnight,
  rankFreeModels,
  recordRequest,
  rollUsage,
  type OpenRouterKeyInfo,
  type OpenRouterModel,
  type OpenRouterUsageState,
} from '../../shared/openrouter';
import { addActivityLog } from './logs';
import { loadSettings } from './settings-store';
import { getKeyInfoCache, setKeyInfoCache } from '../state';
import { throwIfCancelled } from './jobs';
import { recordProviderRateLimit } from './limits';

export const OR_USAGE_KEY = 'chaptermind_or_usage';
export const OR_MODELS_KEY = 'chaptermind_or_free_models';
export const OR_MODELS_TTL_MS = 6 * 60 * 60 * 1000;
export const OR_KEYINFO_TTL_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// OpenRouter: free model cache, key info, daily budget
// ---------------------------------------------------------------------------

export async function loadUsage(): Promise<OpenRouterUsageState> {
  const stored = await chrome.storage.local.get(OR_USAGE_KEY);
  return rollUsage((stored[OR_USAGE_KEY] as OpenRouterUsageState | undefined) ?? emptyUsage());
}

export async function saveUsage(state: OpenRouterUsageState) {
  await chrome.storage.local.set({ [OR_USAGE_KEY]: state });
  chrome.runtime.sendMessage({ type: 'OPENROUTER_USAGE_UPDATED' }).catch(() => {});
}

export async function getFreeModels(forceRefresh = false): Promise<{ models: OpenRouterModel[]; fetchedAt: number; stale: boolean }> {
  const stored = await chrome.storage.local.get(OR_MODELS_KEY);
  const cached = stored[OR_MODELS_KEY] as { models: OpenRouterModel[]; fetchedAt: number } | undefined;
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < OR_MODELS_TTL_MS && cached.models?.length) {
    return { ...cached, stale: false };
  }
  try {
    const ranked = rankFreeModels(await fetchOpenRouterModels()).slice(0, 40);
    const fresh = { models: ranked, fetchedAt: Date.now() };
    await chrome.storage.local.set({ [OR_MODELS_KEY]: fresh });
    return { ...fresh, stale: false };
  } catch (err) {
    if (cached?.models?.length) return { ...cached, stale: true };
    throw err;
  }
}

export function keyFingerprint(key: string): string {
  return `${key.length}:${key.slice(-6)}`;
}

export async function getKeyInfo(apiKey: string, forceRefresh = false): Promise<OpenRouterKeyInfo | null> {
  const key = apiKey.trim();
  if (!key) return null;
  const fp = keyFingerprint(key);
  const keyInfoCache = getKeyInfoCache();
  if (
    !forceRefresh &&
    keyInfoCache?.keyFingerprint === fp &&
    Date.now() - keyInfoCache.info.fetchedAt < OR_KEYINFO_TTL_MS
  ) {
    return keyInfoCache.info;
  }
  const info = await fetchOpenRouterKeyInfo(key);
  setKeyInfoCache({ keyFingerprint: fp, info });
  return info;
}

export async function buildOpenRouterStatus(apiKey: string, forceRefresh = false) {
  const settings = await loadSettings();
  const usage = await loadUsage();
  let keyInfo: OpenRouterKeyInfo | null = null;
  let keyError: string | undefined;
  try {
    keyInfo = await getKeyInfo(apiKey, forceRefresh);
  } catch (err) {
    keyError = err instanceof Error ? err.message : String(err);
  }
  const dailyLimit = effectiveDailyLimit(settings.openrouterDailyCap, keyInfo);
  return {
    ok: true,
    usage,
    dailyLimit,
    paidDailyCap: settings.openrouterPaidDailyCap ?? 0,
    resetAt: nextUtcMidnight(),
    keyInfo,
    keyError,
    hasKey: Boolean(apiKey.trim()),
  };
}

/** Generic strict JSON object check for Auto-Cat, Auto-Tags, Deep Skip Scan, etc. */
export function isValidJsonObject(rawText: string): boolean {
  try {
    const trimmed = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) return false;
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0);
  } catch {
    return false;
  }
}

/** Strict JSON check for video-analysis replies so non-JSON OpenRouter nodes auto-failover. */
export function isStrictValidAnalysisJson(rawText: string): boolean {
  try {
    const parsed = parseAiAnalysisResponse(rawText, 36000);
    return Boolean(
      (parsed.chapters && parsed.chapters.length > 0) ||
        (parsed.tldr && parsed.tldr.trim().length > 10)
    );
  } catch {
    return false;
  }
}

/**
 * Single entry point for every AI API call. For OpenRouter it enforces the daily budget,
 * paces to the free RPM limit, picks the free fallback chain, validates strict JSON when
 * expectJson=true (auto-failing over to the next free model on bad JSON), and records usage.
 */
export async function runAi(
  baseSettings: ExtensionSettings,
  prompt: string,
  expectJson: boolean,
  jsonSchema: 'analysis' | 'any' = 'any',
  signal?: AbortSignal,
  taskSlot?: AiTaskSlot,
  /** Called for every billed reply, including one that is then rejected as invalid. */
  onRun?: (run: AnalysisRun) => void
): Promise<{ text: string; label: string }> {
  const resolved = await resolveTaskSettings(baseSettings, taskSlot);
  if (resolved.fellBack && resolved.fallbackReason) {
    addActivityLog('ai', 'warn', resolved.fallbackReason);
  }
  const settings = resolved.settings;
  if (settings.apiProvider === 'openrouter' && !settings.openrouterAutoFree && !isModel('openrouter', settings.apiModel)) {
    throw new Error('Choose a valid OpenRouter model in AI settings before using this key.');
  }

  const report = (res: AiCallResult) => {
    if (!res.usage) return;
    const at = Date.now();
    onRun?.({
      label: `${settings.apiProvider}:${res.model}`,
      usage: res.usage,
      usd: usageCostUsd(settings.apiProvider, res.model, res.usage, at),
      at,
    });
  };

  if (settings.apiProvider !== 'openrouter') {
    const res = await callAiProviderDetailed(settings, prompt, expectJson, fetch, { signal });
    // Limits tab: keep the provider's rate-limit headers from this normal call (never a paid probe).
    void recordProviderRateLimit(res.headerLimits);
    report(res);
    return { text: res.text, label: `${settings.apiProvider}:${res.model}` };
  }

  let usage = await loadUsage();
  let keyInfo: OpenRouterKeyInfo | null = null;
  try {
    keyInfo = await getKeyInfo(settings.apiKey);
  } catch {
    /* fall back to the conservative free-tier limit */
  }
  const isFreeRequest = settings.openrouterAutoFree || isFreeModelId(settings.apiModel);
  if (isFreeRequest) {
    const dailyLimit = effectiveDailyLimit(settings.openrouterDailyCap, keyInfo);
    const budget = checkBudget(usage, dailyLimit);
    if (!budget.ok) throw new Error(budget.reason);
    if (budget.waitMs > 0) {
      if (budget.waitMs > 30_000) {
        throw new Error(`Free models allow 20 requests/minute — try again in ${Math.ceil(budget.waitMs / 1000)}s.`);
      }
      await new Promise((r) => setTimeout(r, budget.waitMs));
    }
  } else {
    const paidBudget = checkPaidBudget(usage, settings.openrouterPaidDailyCap ?? 0);
    if (!paidBudget.ok) throw new Error(paidBudget.reason);
  }

  let rankedFree: OpenRouterModel[] = [];
  if (settings.openrouterAutoFree) {
    try {
      const { models } = await getFreeModels();
      rankedFree = expectJson
        ? [...models].sort((a, b) => Number(b.supportsJson) - Number(a.supportsJson))
        : models;
    } catch {
      rankedFree = [];
    }
  }

  const failedModels: string[] = [];
  const maxAttempts = settings.openrouterAutoFree ? 3 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfCancelled(signal);
    const rawChain = settings.openrouterAutoFree
      ? buildAutoFreeCandidates(rankedFree, failedModels)
      : undefined;
    // On retry attempts, drop the generic openrouter/free router if concrete candidates remain
    // so OpenRouter does not route back to the exact same model that just failed.
    const chain =
      rawChain && failedModels.length > 0
        ? (() => {
            const concrete = rawChain.filter((m) => m !== 'openrouter/free');
            return concrete.length > 0 ? concrete : rawChain;
          })()
        : rawChain;

    try {
      const res = await callAiProviderDetailed(settings, prompt, expectJson, fetch, {
        openrouterModels: chain,
        signal,
      });
      report(res);
      usage = recordRequest(await loadUsage(), {
        ok: true,
        isFree: isFreeRequest,
        model: res.model,
        rateLimit: res.rateLimit,
      });
      await saveUsage(usage);

      const jsonOk =
        !expectJson ||
        (jsonSchema === 'analysis'
          ? isStrictValidAnalysisJson(res.text)
          : isValidJsonObject(res.text));
      if (!jsonOk) {
        failedModels.push(res.model);
        if (chain?.[0]) failedModels.push(chain[0]);
        addActivityLog(
          'ai',
          'warn',
          `OpenRouter ${res.model} returned invalid JSON (attempt ${attempt + 1}/${maxAttempts})${attempt + 1 < maxAttempts ? ' — failing over to next model' : ''}`
        );
        if (attempt + 1 < maxAttempts) continue;
        throw new Error(
          `OpenRouter failed strict JSON validation after ${maxAttempts} model(s) (${failedModels.join(', ')}).`
        );
      }

      return { text: res.text, label: `openrouter:${res.model}` };
    } catch (err) {
      throwIfCancelled(signal);
      const status = err instanceof AiProviderError ? err.status : 0;
      const isRetryableFreeModelError =
        settings.openrouterAutoFree &&
        attempt + 1 < maxAttempts &&
        (status === 502 ||
          status === 503 ||
          status === 504 ||
          status === 500 ||
          status === 404 ||
          (err instanceof Error && /empty completion/i.test(err.message)));

      if (isRetryableFreeModelError) {
        if (chain?.[0]) failedModels.push(chain[0]);
        const msg = err instanceof Error ? err.message : String(err);
        addActivityLog(
          'ai',
          'warn',
          `${msg} (attempt ${attempt + 1}/${maxAttempts}) — failing over to next free model`
        );
        continue;
      }

      if (err instanceof AiProviderError && err.status > 0 && err.status !== 401) {
        usage = recordRequest(await loadUsage(), {
          ok: false,
          isFree: isFreeRequest,
          cooldownUntil: err.status === 429 ? err.resetAt : undefined,
        });
        await saveUsage(usage);
      }
      throw err;
    }
  }

  throw new Error('OpenRouter failed to return a valid JSON response.');
}
