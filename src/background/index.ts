import {
  DEFAULT_SETTINGS,
  redactSecrets,
  type BridgeTask,
  type Chapter,
  type ExtensionSettings,
  type KnowledgeEntry,
  type RuntimeMessage,
  type SponsorSegment,
  type SubscriptionProvider,
  type TranscriptCue,
  type VideoMetadata,
} from '../shared/types';
import {
  fetchSponsorBlockSegments,
  stripSponsorSegmentsFromTranscript,
} from '../shared/sponsorblock';
import {
  formatTranscriptForPrompt,
  parseJson3Transcript,
  parseXmlTranscript,
  verifyTranscriptOwnership,
} from '../shared/transcript';
import {
  buildCandidateSegments,
  buildWatchPlanRankingPrompt,
  enforceTimeBudget,
  parseWatchPlanRankings,
  rankSegmentsLocally,
} from '../shared/watch-plan';
import {
  buildLocalNoveltyFallback,
  buildNoveltyDiffPrompt,
  findRelatedKeptEntries,
  parseNoveltyDiffResponse,
} from '../shared/novelty';
import { extractYouTubeVideoId } from '../shared/youtube-url';
import {
  PROTECTED_SPANS_STORAGE_KEY,
  getVideoProtectedSpans,
  normalizeProtectedSpan,
  sanitizeProtectedStore,
  setSpanProtected,
  type ProtectedSpan,
  type ProtectedSpanStore,
} from '../shared/protected-spans';
import type { ActivityLogEntry, LogLevel, LogScope, QueueJob } from '../shared/types';
import { appendActivityLog } from '../shared/logs';
import {
  buildDeepSkipScanPrompt,
  buildKbQuestionPrompt,
  buildVideoAnalysisPrompt,
  fenceUntrusted,
  parseAiAnalysisResponse,
  parseDeepSkipScanResponse,
  UNTRUSTED_DATA_NOTICE,
} from '../shared/prompts';
import { AiProviderError, callAiProviderDetailed } from '../shared/ai-client';
import {
  buildAutoFreeCandidates,
  buildOpenRouterAuthUrl,
  checkBudget,
  checkPaidBudget,
  effectiveDailyLimit,
  emptyUsage,
  exchangeOpenRouterAuthCode,
  extractAuthCode,
  fetchOpenRouterKeyInfo,
  fetchOpenRouterModels,
  generatePkcePair,
  isFreeModelId,
  nextUtcMidnight,
  rankFreeModels,
  recordRequest,
  rollUsage,
  type OpenRouterKeyInfo,
  type OpenRouterModel,
  type OpenRouterUsageState,
} from '../shared/openrouter';
import {
  deleteEntry,
  getActiveEntries,
  getAllEntries,
  getEntry,
  getExpiredTrashIds,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeTag,
  putEntry,
  searchKnowledgeBase,
} from '../shared/kb-storage';
import {
  fetchKnowledgeBaseFromGithub,
  pushKnowledgeBaseToGithub,
  testGithubConnection,
} from '../shared/github-sync';
import { computeEntryContentHash } from '../shared/chunker';
import {
  assertRagOriginPermission,
  buildRagQuestionPrompt,
  deleteVideoFromRag,
  indexEntryToRag,
  pullCloudSync,
  pushCloudSync,
  searchRag,
  testRagConnection,
} from '../shared/rag-client';
import { createKbRagSync } from '../shared/kb-rag-sync';
import { createRagOutbox, type OutboxState } from '../shared/rag-outbox';
import {
  applyOriginSecretPolicy,
  buildSettingsExport,
  planSettingsImport,
} from '../shared/settings-security';
import { FETCH_TIMEOUTS, fetchTextWithTimeout } from '../shared/fetch-timeout';
import {
  evaluateSenderPolicy,
  isExpectedHeadlessSender,
  toBridgeTaskView,
  type SenderContext,
} from '../shared/sender-policy';

/** Transcript fingerprint -> videoId, so a transcript already accepted for one video is refused for another (G-4). Lives as long as the service worker. */
const seenTranscriptFingerprints = new Map<string, string>();
const SETTINGS_STORAGE_KEY = 'chaptermind_settings';
const BRIDGE_TASK_KEY = 'chaptermind_bridge_task';
const ACTIVITY_LOGS_KEY = 'chaptermind_activity_logs_v1';
const OR_USAGE_KEY = 'chaptermind_or_usage';
const OR_MODELS_KEY = 'chaptermind_or_free_models';
const GH_SYNC_STATE_KEY = 'chaptermind_gh_sync_state';
const RAG_OUTBOX_KEY = 'chaptermind_rag_outbox_v1';
const RAG_OUTBOX_ALARM = 'chaptermind-rag-outbox';
const OR_MODELS_TTL_MS = 6 * 60 * 60 * 1000;
const OR_KEYINFO_TTL_MS = 10 * 60 * 1000;
const EXTENSION_ORIGIN = chrome.runtime.getURL('');

let keyInfoCache: { keyFingerprint: string; info: OpenRouterKeyInfo } | null = null;

const sponsorCache = new Map<string, { fetchedAt: number; segments: SponsorSegment[] }>();
let memoryBridgeTasks: Partial<Record<SubscriptionProvider, BridgeTask>> = {};
let logStorageChain: Promise<void> = Promise.resolve();

async function loadActivityLogs(): Promise<ActivityLogEntry[]> {
  try {
    const res = await chrome.storage.local.get(ACTIVITY_LOGS_KEY);
    return Array.isArray(res[ACTIVITY_LOGS_KEY]) ? (res[ACTIVITY_LOGS_KEY] as ActivityLogEntry[]) : [];
  } catch {
    return [];
  }
}

function addActivityLog(
  scope: LogScope,
  level: LogLevel,
  message: string,
  videoId?: string
): void {
  const run = logStorageChain.then(async () => {
    const existing = await loadActivityLogs();
    const next = appendActivityLog(existing, { scope, level, message, videoId }, 120);
    await chrome.storage.local.set({ [ACTIVITY_LOGS_KEY]: next });
    chrome.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: next }).catch(() => {});
  });
  logStorageChain = run.then(
    () => undefined,
    () => undefined
  );
}

function clearActivityLogs(): Promise<void> {
  const run = logStorageChain.then(async () => {
    await chrome.storage.local.set({ [ACTIVITY_LOGS_KEY]: [] });
    chrome.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: [] }).catch(() => {});
  });
  logStorageChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

// #21: pinned spans per video. Writes are serialised so concurrent pins never lose each other.
let protectedSpansWrite: Promise<unknown> = Promise.resolve();

async function loadProtectedStore(): Promise<ProtectedSpanStore> {
  const stored = await chrome.storage.local.get(PROTECTED_SPANS_STORAGE_KEY);
  return sanitizeProtectedStore(stored[PROTECTED_SPANS_STORAGE_KEY]);
}

function updateProtectedSpan(videoId: string, span: ProtectedSpan, on: boolean): Promise<ProtectedSpan[]> {
  const run = protectedSpansWrite.then(async () => {
    const store = setSpanProtected(await loadProtectedStore(), videoId, span, on);
    await chrome.storage.local.set({ [PROTECTED_SPANS_STORAGE_KEY]: store });
    const spans = getVideoProtectedSpans(store, videoId);
    const update = { type: 'PROTECTED_SPANS_UPDATED' as const, videoId, spans };
    chrome.runtime.sendMessage(update).catch(() => {});
    const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    for (const tab of tabs) {
      if (tab.id) chrome.tabs.sendMessage(tab.id, update).catch(() => {});
    }
    return spans;
  });
  protectedSpansWrite = run.catch(() => {});
  return run;
}

async function loadSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const partial = (stored[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined) ?? {};
  const merged: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    ...partial,
    providerKeys: { ...(partial.providerKeys ?? {}) },
    topicsIgnore: Array.isArray(partial.topicsIgnore)
      ? partial.topicsIgnore
      : [...DEFAULT_SETTINGS.topicsIgnore],
    topicsCare: Array.isArray(partial.topicsCare)
      ? partial.topicsCare
      : [...DEFAULT_SETTINGS.topicsCare],
    topicsAllow: Array.isArray(partial.topicsAllow)
      ? partial.topicsAllow
      : [...DEFAULT_SETTINGS.topicsAllow],
    kbCategories:
      Array.isArray(partial.kbCategories) && partial.kbCategories.length > 0
        ? partial.kbCategories
        : [...DEFAULT_SETTINGS.kbCategories],
    kbCategoryMeta: {
      ...DEFAULT_SETTINGS.kbCategoryMeta,
      ...(partial.kbCategoryMeta ?? {}),
    },
    trashRetentionDays:
      typeof partial.trashRetentionDays === 'number' && partial.trashRetentionDays > 0
        ? partial.trashRetentionDays
        : DEFAULT_SETTINGS.trashRetentionDays,
    categoryRules: {
      ...DEFAULT_SETTINGS.categoryRules,
      ...(partial.categoryRules ?? {}),
    },
  };
  // Migrate the legacy single key into the per-provider key map.
  if (merged.apiKey && !merged.providerKeys[merged.apiProvider]) {
    merged.providerKeys[merged.apiProvider] = merged.apiKey;
  }
  return merged;
}

function sanitizeSettingsPatch(partial: Partial<ExtensionSettings>): Partial<ExtensionSettings> {
  const out: Partial<ExtensionSettings> = { ...partial };
  if (out.openrouterDailyCap !== undefined) {
    const n = Math.floor(Number(out.openrouterDailyCap));
    out.openrouterDailyCap = Number.isFinite(n) ? Math.min(Math.max(n, 0), 1000) : 0;
  }
  if (out.openrouterPaidDailyCap !== undefined) {
    const n = Math.floor(Number(out.openrouterPaidDailyCap));
    out.openrouterPaidDailyCap = Number.isFinite(n) ? Math.min(Math.max(n, 0), 10000) : 0;
  }
  if (out.targetWpm !== undefined) {
    const n = Math.round(Number(out.targetWpm));
    out.targetWpm = Number.isFinite(n) ? Math.min(Math.max(n, 120), 280) : 185;
  }
  if (out.dynamicWindowSec !== undefined) {
    const n = Math.round(Number(out.dynamicWindowSec));
    out.dynamicWindowSec = Number.isFinite(n) ? Math.min(Math.max(n, 15), 180) : 60;
  }
  if (out.silenceBoostRate !== undefined) {
    const n = Number(out.silenceBoostRate);
    out.silenceBoostRate = Number.isFinite(n) ? Math.min(Math.max(Math.round(n * 20) / 20, 1.5), 3.0) : 2.5;
  }
  if (out.silenceThresholdDb !== undefined) {
    const n = Math.round(Number(out.silenceThresholdDb));
    out.silenceThresholdDb = Number.isFinite(n) ? Math.min(Math.max(n, -55), -20) : -38;
  }
  if (out.paceMode && !['off', 'auto', 'window', 'chapter', 'silence'].includes(out.paceMode)) {
    delete out.paceMode;
  }
  if (out.apiProvider && !['openrouter', 'deepseek', 'gemini', 'openai', 'anthropic', 'custom'].includes(out.apiProvider)) {
    delete out.apiProvider;
  }
  for (const k of ['apiKey', 'apiModel', 'customBaseUrl', 'githubToken', 'githubRepo', 'ragEndpointUrl', 'ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret'] as const) {
    if (typeof out[k] === 'string') out[k] = (out[k] as string).trim().slice(0, 500);
  }
  return out;
}

async function saveSettings(
  rawPartial: Partial<ExtensionSettings>,
  options: { secretsConfirmedForNewOrigin?: boolean; clearedSecrets?: string[] } = {}
): Promise<ExtensionSettings> {
  const current = await loadSettings();
  // S-3: secrets bound to an endpoint origin never follow it to a new origin silently.
  const policy = applyOriginSecretPolicy(current, sanitizeSettingsPatch(rawPartial), options);
  const partial = policy.patch;
  if (policy.clearedSecrets.length > 0) {
    options.clearedSecrets?.push(...policy.clearedSecrets);
    addActivityLog(
      'system',
      'warn',
      `Endpoint changed: cleared ${policy.clearedSecrets.join(', ')} (enter them again for the new server)`
    );
  }
  const next: ExtensionSettings = {
    ...current,
    ...partial,
    providerKeys: { ...current.providerKeys, ...(partial.providerKeys ?? {}) },
    kbCategoryMeta: {
      ...current.kbCategoryMeta,
      ...(partial.kbCategoryMeta ?? {}),
    },
    categoryRules: {
      ...current.categoryRules,
      ...(partial.categoryRules ?? {}),
    },
  };
  if (partial.apiKey !== undefined) {
    next.providerKeys[next.apiProvider] = next.apiKey;
  } else if (partial.apiProvider !== undefined) {
    next.apiKey = next.providerKeys[next.apiProvider] ?? '';
  }
  if (partial.apiKey !== undefined || partial.apiProvider !== undefined) {
    keyInfoCache = null;
  }
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });

  // Notify Side Panel (full) and open YouTube tabs (secrets redacted).
  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', settings: next }).catch(() => {});
  const safe = redactSecrets(next);
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  for (const tab of tabs) {
    if (tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safe }).catch(() => {});
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// OpenRouter: free model cache, key info, daily budget
// ---------------------------------------------------------------------------

async function loadUsage(): Promise<OpenRouterUsageState> {
  const stored = await chrome.storage.local.get(OR_USAGE_KEY);
  return rollUsage((stored[OR_USAGE_KEY] as OpenRouterUsageState | undefined) ?? emptyUsage());
}

async function saveUsage(state: OpenRouterUsageState) {
  await chrome.storage.local.set({ [OR_USAGE_KEY]: state });
  chrome.runtime.sendMessage({ type: 'OPENROUTER_USAGE_UPDATED' }).catch(() => {});
}

async function getFreeModels(forceRefresh = false): Promise<{ models: OpenRouterModel[]; fetchedAt: number; stale: boolean }> {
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

function keyFingerprint(key: string): string {
  return `${key.length}:${key.slice(-6)}`;
}

async function getKeyInfo(apiKey: string, forceRefresh = false): Promise<OpenRouterKeyInfo | null> {
  const key = apiKey.trim();
  if (!key) return null;
  const fp = keyFingerprint(key);
  if (
    !forceRefresh &&
    keyInfoCache?.keyFingerprint === fp &&
    Date.now() - keyInfoCache.info.fetchedAt < OR_KEYINFO_TTL_MS
  ) {
    return keyInfoCache.info;
  }
  const info = await fetchOpenRouterKeyInfo(key);
  keyInfoCache = { keyFingerprint: fp, info };
  return info;
}

async function buildOpenRouterStatus(apiKey: string, forceRefresh = false) {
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
function isValidJsonObject(rawText: string): boolean {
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
function isStrictValidAnalysisJson(rawText: string): boolean {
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
async function runAi(
  settings: ExtensionSettings,
  prompt: string,
  expectJson: boolean,
  jsonSchema: 'analysis' | 'any' = 'any'
): Promise<{ text: string; label: string }> {
  if (settings.apiProvider !== 'openrouter') {
    const res = await callAiProviderDetailed(settings, prompt, expectJson);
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
      });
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

async function readAllBridgeTasks(): Promise<Partial<Record<SubscriptionProvider, BridgeTask>>> {
  try {
    const res = await chrome.storage.session.get(BRIDGE_TASK_KEY);
    const raw = res[BRIDGE_TASK_KEY];
    if (raw && typeof raw === 'object' && !('id' in raw)) {
      return raw as Partial<Record<SubscriptionProvider, BridgeTask>>;
    }
    if (raw && typeof raw === 'object' && 'id' in raw) {
      const legacy = raw as BridgeTask;
      return { [legacy.provider]: legacy };
    }
  } catch {
    // storage.session fallback to memoryBridgeTasks
  }
  return { ...memoryBridgeTasks };
}

async function setBridgeTask(task: BridgeTask | null, provider?: SubscriptionProvider) {
  const next = await readAllBridgeTasks();
  if (task) {
    next[task.provider] = task;
  } else if (provider) {
    delete next[provider];
  } else {
    for (const k of Object.keys(next) as SubscriptionProvider[]) {
      delete next[k];
    }
  }
  memoryBridgeTasks = next;
  try {
    if (Object.keys(next).length > 0) {
      await chrome.storage.session.set({ [BRIDGE_TASK_KEY]: next });
    } else {
      await chrome.storage.session.remove(BRIDGE_TASK_KEY);
    }
  } catch {
    // storage.session fallback to memoryBridgeTasks
  }
}

async function getBridgeTask(
  provider?: SubscriptionProvider,
  taskId?: string
): Promise<BridgeTask | null> {
  const all = await readAllBridgeTasks();
  const tasks = Object.values(all).filter((t): t is BridgeTask => Boolean(t));
  if (taskId) {
    return tasks.find((t) => t.id === taskId) ?? null;
  }
  if (provider) {
    return all[provider] ?? null;
  }
  tasks.sort((a, b) => b.createdAt - a.createdAt);
  return tasks[0] ?? null;
}

function buildKnowledgeEntryFromAnalysis(
  meta: VideoMetadata,
  cleanedTranscript: TranscriptCue[],
  sponsorBlockCount: number,
  sponsorTimeStrippedSec: number,
  rawText: string,
  aiProviderUsed: string,
  allowedCategories?: string[]
): KnowledgeEntry {
  const parsed = parseAiAnalysisResponse(rawText, meta.durationSec, allowedCategories);
  const now = Date.now();

  const chapters: Chapter[] = parsed.chapters.map((c, idx) => ({
    id: `ai-${meta.videoId}-${idx}-${c.startSec}`,
    title: c.title,
    startTime: c.startSec,
    endTime: c.endSec,
    source: 'ai' as const,
    summary: c.summary,
    relevance: c.relevance,
    relevanceReason: c.relevanceReason,
    topicTags: c.topicTags,
  }));

  const aiSponsors: SponsorSegment[] = parsed.detectedSponsors.map((s, idx) => ({
    uuid: `ai-sp-${meta.videoId}-${idx}-${s.startSec}`,
    category: s.category,
    actionType: 'skip',
    startTime: s.startSec,
    endTime: s.endSec,
    description: s.reason,
    source: 'ai' as const,
  }));

  return {
    videoId: meta.videoId,
    url: meta.url,
    title: meta.title,
    channelName: meta.channelName,
    channelUrl: meta.channelUrl,
    durationSec: meta.durationSec,
    savedAt: now,
    updatedAt: now,
    aiProviderUsed,
    category: parsed.category ? normalizeCategoryPath(parsed.category) : undefined,
    tldr: parsed.tldr,
    chapters,
    aiSponsors,
    sponsorBlockCount,
    sponsorTimeStrippedSec,
    keyTakeaways: parsed.keyTakeaways,
    entities: parsed.entities,
    tags: parsed.tags,
    cleanedTranscript,
  };
}

interface AnalyzeInput {
  meta: VideoMetadata;
  transcript: TranscriptCue[];
  youtubeChapters: Chapter[];
  sponsorSegments: SponsorSegment[];
}

/**
 * #18 (A-2, K15): the one analysis pipeline for the API path and the headless queue:
 * sponsor strip (per settings) -> prompt -> AI call with the strict 'analysis' schema ->
 * strict validation for every provider -> entry build -> save -> notify. Throws on any failure.
 */
async function analyzeAndSave(
  settings: ExtensionSettings,
  input: AnalyzeInput,
  opts: { logScope: LogScope; startedAt?: number }
): Promise<KnowledgeEntry> {
  const startedAt = opts.startedAt ?? Date.now();
  const videoId = input.meta.videoId;
  const stripped = settings.stripSponsorsFromAi
    ? stripSponsorSegmentsFromTranscript(input.transcript, input.sponsorSegments)
    : { cleanedCues: input.transcript, removedCueCount: 0, removedDurationSec: 0 };

  const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
  if (!formatted.text) {
    addActivityLog('ai', 'error', 'Transcript empty — aborted analyze', videoId);
    throw new Error('Transcript is empty — cannot analyze video.');
  }

  const sbCount = input.sponsorSegments.filter((s) => s.category !== 'chapter').length;
  const prompt = buildVideoAnalysisPrompt(input.meta, formatted.text, input.youtubeChapters, sbCount, {
    topicsCare: settings.topicsCare,
    topicsIgnore: settings.topicsIgnore,
    categories: settings.kbCategories,
  });
  const providerLabel =
    settings.apiProvider === 'openrouter' && settings.openrouterAutoFree
      ? 'openrouter:auto-free'
      : `${settings.apiProvider}:${settings.apiModel || 'default'}`;
  addActivityLog(
    'ai',
    'info',
    `Analyze via ${providerLabel} (${stripped.cleanedCues.length} cues, ${prompt.length} chars)`,
    videoId
  );

  const { text: rawReply, label } = await runAi(settings, prompt, true, 'analysis');
  // runAi validates OpenRouter replies; validate every provider the same way before saving.
  if (!isStrictValidAnalysisJson(rawReply)) {
    throw new Error(`AI reply from ${label} failed strict analysis validation (no chapters or summary) — nothing saved.`);
  }

  const entry = buildKnowledgeEntryFromAnalysis(
    input.meta,
    stripped.cleanedCues,
    sbCount,
    stripped.removedDurationSec,
    rawReply,
    label,
    settings.kbCategories
  );
  if (!settings.aiFallbackSponsorDetection) {
    entry.aiSponsors = [];
  }

  await saveEntry(entry, settings);
  await pushAnalysisToYouTubeTabs(entry);
  chrome.runtime.sendMessage({ type: 'ANALYSIS_COMPLETED', entry }).catch(() => {});
  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  addActivityLog(
    opts.logScope,
    'success',
    `Saved ${entry.chapters.length} ch, ${entry.entities.length} ent in ${elapsedSec}s`,
    videoId
  );
  void maybeAutoPushGithub(settings).catch((err) => {
    addActivityLog('github', 'warn', err instanceof Error ? err.message : String(err), videoId);
  });
  return entry;
}

function getSubscriptionUrl(provider: SubscriptionProvider): { url: string; matchPattern: string } {
  if (provider === 'chatgpt') {
    return { url: 'https://chatgpt.com/', matchPattern: 'https://chatgpt.com/*' };
  }
  if (provider === 'claude') {
    return { url: 'https://claude.ai/new', matchPattern: 'https://claude.ai/*' };
  }
  return { url: 'https://gemini.google.com/app', matchPattern: 'https://gemini.google.com/*' };
}

async function openOrFocusSubscriptionTab(provider: SubscriptionProvider): Promise<void> {
  const target = getSubscriptionUrl(provider);
  const existing = await chrome.tabs.query({ url: target.matchPattern });
  if (existing[0]?.id) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId) {
      await chrome.windows.update(existing[0].windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: target.url, active: true });
}

async function pushAnalysisToYouTubeTabs(entry: KnowledgeEntry, preferredTabId?: number) {
  if (preferredTabId) {
    chrome.tabs.sendMessage(preferredTabId, { type: 'APPLY_ANALYSIS', entry }).catch(() => {});
  }
  const ytTabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  for (const t of ytTabs) {
    if (t.id && t.id !== preferredTabId) {
      chrome.tabs.sendMessage(t.id, { type: 'APPLY_ANALYSIS', entry }).catch(() => {});
    }
  }
}

let githubPushChain: Promise<void> = Promise.resolve();
let autoPushQueued = false;

function enqueueGithubTask<T>(fn: () => Promise<T>): Promise<T> {
  const next = githubPushChain.then(fn, fn);
  githubPushChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

interface GithubSyncState {
  lastSyncedAt: number;
  hashes: Record<string, string>;
}

async function loadGithubSyncState(): Promise<GithubSyncState> {
  const stored = await chrome.storage.local.get(GH_SYNC_STATE_KEY);
  const raw = stored[GH_SYNC_STATE_KEY] as Partial<GithubSyncState> | undefined;
  return {
    lastSyncedAt: typeof raw?.lastSyncedAt === 'number' ? raw.lastSyncedAt : 0,
    hashes: raw?.hashes && typeof raw.hashes === 'object' ? raw.hashes : {},
  };
}

async function saveGithubSyncState(hashes: Record<string, string>) {
  await chrome.storage.local.set({
    [GH_SYNC_STATE_KEY]: { lastSyncedAt: Date.now(), hashes },
  });
}

function ragAuthFrom(settings: ExtensionSettings) {
  return {
    apiKey: settings.ragApiKey,
    cfAccessClientId: settings.ragCfAccessClientId,
    cfAccessClientSecret: settings.ragCfAccessClientSecret,
  };
}

/**
 * The only path for Library writes: persists the entry and keeps the RAG index in step
 * (index on save, delete on trash / permanent delete). RAG failures are logged, never thrown.
 */
const ragOutbox = createRagOutbox({
  read: async () => (await chrome.storage.local.get(RAG_OUTBOX_KEY))[RAG_OUTBOX_KEY],
  write: (state: OutboxState) => chrome.storage.local.set({ [RAG_OUTBOX_KEY]: state }),
});

const kbSync = createKbRagSync<ExtensionSettings>({
  putEntry,
  deleteEntry,
  getEntry,
  loadSettings,
  indexEntry: (settings, entry) => indexEntryToRag(settings.ragEndpointUrl, ragAuthFrom(settings), entry),
  deleteFromIndex: (settings, videoId) =>
    deleteVideoFromRag(settings.ragEndpointUrl, ragAuthFrom(settings), videoId),
  log: (level, message, videoId) => addActivityLog('ai', level, message, videoId),
  outbox: ragOutbox,
  hasPermission: async (settings) => {
    try {
      await assertRagOriginPermission(settings.ragEndpointUrl);
      return true;
    } catch (err) {
      return !(err instanceof Error && err.name === 'RagPermissionError');
    }
  },
  onOutboxChange: () => scheduleRagOutboxDrain(),
});

let ragOutboxTimer: ReturnType<typeof setTimeout> | null = null;
let ragOutboxScheduleQueued = false;

/**
 * Keep a retry tick alive while the outbox has records: a 1-minute chrome.alarms alarm (survives
 * service-worker suspension) when the "alarms" permission is present, plus an in-memory timer for
 * the next due record. Without chrome.alarms the outbox still drains on worker start and on every save.
 */
function scheduleRagOutboxDrain(): void {
  if (ragOutboxScheduleQueued) return;
  ragOutboxScheduleQueued = true;
  queueMicrotask(() => {
    ragOutboxScheduleQueued = false;
    void (async () => {
      const status = await kbSync.outboxStatus();
      if (ragOutboxTimer !== null) {
        clearTimeout(ragOutboxTimer);
        ragOutboxTimer = null;
      }
      const alarms = (chrome as { alarms?: typeof chrome.alarms }).alarms;
      if (status.pending === 0) {
        await alarms?.clear?.(RAG_OUTBOX_ALARM);
        return;
      }
      if (alarms?.create) {
        const existing = await alarms.get?.(RAG_OUTBOX_ALARM);
        if (!existing) await alarms.create(RAG_OUTBOX_ALARM, { periodInMinutes: 1 });
      }
      if (!status.blocked && status.nextAttemptAt !== null) {
        const wait = Math.min(Math.max(status.nextAttemptAt - Date.now(), 1_000), 10 * 60_000);
        ragOutboxTimer = setTimeout(() => {
          ragOutboxTimer = null;
          void kbSync.drainDue();
        }, wait);
      }
    })().catch(() => {});
  });
}

async function saveEntry(entry: KnowledgeEntry, settings?: ExtensionSettings): Promise<void> {
  await kbSync.saveEntry(entry, settings);
  void kbSync.drainDue();
}

async function removeEntry(videoId: string, settings?: ExtensionSettings): Promise<void> {
  await kbSync.removeEntry(videoId, settings);
  void kbSync.drainDue();
}

async function maybeAutoPushGithub(settings: ExtensionSettings): Promise<void> {
  if (!settings.githubAutoPush || !settings.githubRepo.trim() || !settings.githubToken.trim()) {
    return;
  }
  if (autoPushQueued) return;
  autoPushQueued = true;
  try {
    await enqueueGithubTask(async () => {
      autoPushQueued = false;
      const latestSettings = await loadSettings();
      if (
        !latestSettings.githubAutoPush ||
        !latestSettings.githubRepo.trim() ||
        !latestSettings.githubToken.trim()
      ) {
        return;
      }
      const allEntries = await getAllEntries();
      addActivityLog('github', 'info', `Auto-pushing KB (${allEntries.filter((e) => !e.trashedAt).length} active)...`);
      let res;
      try {
        res = await pushKnowledgeBaseToGithub(latestSettings, allEntries);
      } catch (firstErr) {
        // 1 automatic retry after 2s for transient network/GitHub blips
        await new Promise((r) => setTimeout(r, 2000));
        res = await pushKnowledgeBaseToGithub(latestSettings, allEntries);
        if (!res) throw firstErr;
      }
      await saveGithubSyncState(res.syncedHashes);
      addActivityLog(
        'github',
        'success',
        `Auto-push done: ${res.pushedFiles} pushed, ${res.deltaSkippedVideos} delta-skipped`
      );
    });
  } finally {
    autoPushQueued = false;
  }
}

async function purgeExpiredTrash(retentionDays = 30): Promise<void> {
  const entries = await getAllEntries();
  const expiredIds = getExpiredTrashIds(entries, retentionDays);
  for (const id of expiredIds) {
    await removeEntry(id);
  }
}

async function handleMessage(
  msg: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  senderContext: SenderContext
): Promise<unknown> {
  const fromExtensionPage = senderContext.kind === 'extension';
  // A bridge script may only touch the task of the AI site it runs on.
  const bridgeProvider = senderContext.kind === 'ai-bridge' ? senderContext.provider : undefined;
  switch (msg.type) {
    case 'SETTINGS_GET': {
      const settings = await loadSettings();
      return { settings: fromExtensionPage ? settings : redactSecrets(settings) };
    }

    case 'SETTINGS_SAVE': {
      let patch = msg.settings;
      if (!fromExtensionPage) {
        const safeKeys = new Set<keyof ExtensionSettings>([
          'topicsIgnore',
          'topicsCare',
          'autoSkipIgnoredChapters',
          'hideIgnoredChapters',
          'chapterFilterMode',
          'dynamicPaceEnabled',
          'paceMode',
          'dynamicWindowSec',
          'silenceBoostRate',
          'silenceThresholdDb',
          'crispVoiceEnabled',
        ]);
        patch = Object.fromEntries(
          Object.entries(msg.settings ?? {}).filter(([k]) => safeKeys.has(k as keyof ExtensionSettings))
        ) as Partial<ExtensionSettings>;
      }
      const clearedSecrets: string[] = [];
      const settings = await saveSettings(patch, {
        secretsConfirmedForNewOrigin: fromExtensionPage && msg.secretsConfirmedForNewOrigin === true,
        clearedSecrets,
      });
      return { settings: fromExtensionPage ? settings : redactSecrets(settings), clearedSecrets };
    }

    case 'SETTINGS_IMPORT': {
      // S-3: secrets only with allowSecrets and unchanged endpoints; endpoint changes only when confirmed.
      const current = await loadSettings();
      const plan = planSettingsImport(current, msg.settings, {
        allowSecrets: msg.allowSecrets === true,
        confirmEndpointChanges: msg.confirmEndpointChanges === true,
      });
      const clearedSecrets: string[] = [];
      const settings = plan.applied.length > 0 ? await saveSettings(plan.patch, { clearedSecrets }) : current;
      return {
        ok: true,
        settings,
        applied: plan.applied,
        droppedSecrets: plan.droppedSecrets,
        endpointChanges: plan.endpointChanges,
        droppedEndpoints: plan.droppedEndpoints,
        needsEndpointConfirmation: plan.needsEndpointConfirmation,
        clearedSecrets,
      };
    }

    case 'SETTINGS_EXPORT': {
      // S-7: secrets only with an explicit opt-in.
      const includeSecrets = msg.includeSecrets === true;
      return { ok: true, includesSecrets: includeSecrets, payload: buildSettingsExport(await loadSettings(), { includeSecrets }) };
    }

    case 'RAG_OUTBOX_STATUS': {
      return { ok: true, status: await kbSync.outboxStatus() };
    }

    case 'RAG_OUTBOX_RETRY': {
      // Runs in the background; poll RAG_OUTBOX_STATUS for progress.
      void kbSync.retryNow();
      return { ok: true, status: await kbSync.outboxStatus() };
    }

    case 'FETCH_SPONSORBLOCK': {
      const settings = await loadSettings();
      if (!settings.sponsorBlockEnabled) {
        return { segments: [] };
      }
      const cached = sponsorCache.get(msg.videoId);
      if (!msg.forceRefresh && cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
        return { segments: cached.segments };
      }
      const segments = await fetchSponsorBlockSegments(msg.videoId, settings.usePrivacyPrefix);
      sponsorCache.set(msg.videoId, { fetchedAt: Date.now(), segments });
      return { segments };
    }

    case 'KB_GET': {
      const entry = await getEntry(msg.videoId);
      return { entry };
    }

    case 'KB_LIST': {
      const settings = await loadSettings();
      await purgeExpiredTrash(settings.trashRetentionDays);
      const entries = await getAllEntries();
      return { entries };
    }

    case 'KB_DELETE': {
      await removeEntry(msg.videoId);
      await broadcastQueueUpdated();
      return { ok: true };
    }

    case 'KB_SET_CATEGORY': {
      const entry = await getEntry(msg.videoId);
      if (!entry) return { ok: false, error: 'Library entry not found.' };
      const category = normalizeCategoryPath(msg.category);
      const updated: KnowledgeEntry = {
        ...entry,
        category: category || undefined,
        updatedAt: Date.now(),
      };
      await saveEntry(updated);
      return { ok: true, entry: updated };
    }

    case 'KB_SET_TAGS': {
      const entry = await getEntry(msg.videoId);
      if (!entry) return { ok: false, error: 'Library entry not found.' };
      const cleanTags = Array.from(
        new Set((msg.tags ?? []).map((t) => normalizeTag(String(t))).filter(Boolean))
      ).slice(0, 20);
      const updated: KnowledgeEntry = {
        ...entry,
        tags: cleanTags,
        updatedAt: Date.now(),
      };
      await saveEntry(updated);
      return { ok: true, entry: updated };
    }

    case 'KB_BULK_SET_CATEGORY': {
      const category = normalizeCategoryPath(msg.category);
      let updatedCount = 0;
      const now = Date.now();
      const settings = await loadSettings();
      for (const vid of msg.videoIds ?? []) {
        const entry = await getEntry(vid);
        if (!entry) continue;
        const updated = {
          ...entry,
          category: category || undefined,
          updatedAt: now,
        };
        await saveEntry(updated, settings);
        updatedCount += 1;
      }
      return { ok: true, updatedCount };
    }

    case 'KB_AUTO_CATEGORIZE_ALL': {
      const settings = await loadSettings();
      const categories = (settings.kbCategories ?? [])
        .map((c) => normalizeCategoryPath(c))
        .filter(Boolean);
      if (categories.length === 0) {
        throw new Error('Add at least one category in Settings before auto-categorizing.');
      }

      const active = getActiveEntries(await getAllEntries());
      const onlyUncat = msg.onlyUncategorized !== false;
      const candidates = onlyUncat ? active.filter((e) => !e.category) : active;
      if (candidates.length === 0) {
        return { ok: true, categorized: 0, totalCandidates: 0 };
      }

      const categoryMap = new Map(categories.map((c) => [c.toLowerCase(), c]));
      const BATCH_SIZE = 20;
      let categorized = 0;
      const now = Date.now();

      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const itemsText = batch
          .map(
            (e) =>
              `- id: ${e.videoId}\n  title: ${e.title}\n  channel: ${e.channelName}\n  tags: ${(e.tags ?? []).slice(0, 8).join(', ')}\n  tldr: ${(e.tldr || '').slice(0, 220)}`
          )
          .join('\n');

        const prompt = [
          'Assign the single best category from the Allowed Categories list to each YouTube video below.',
          'Return STRICT JSON ONLY with this exact shape: {"assignments":{"<videoId>":"<Exact Category>"}}',
          '',
          `Allowed Categories: ${categories.join(', ')}`,
          UNTRUSTED_DATA_NOTICE,
          '',
          'Videos:',
          fenceUntrusted('LIBRARY VIDEOS', itemsText),
        ].join('\n');

        const { text: raw } = await runAi(settings, prompt, true);
        const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start === -1 || end <= start) continue;

        let parsed: { assignments?: Record<string, string> } = {};
        try {
          parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
            assignments?: Record<string, string>;
          };
        } catch {
          continue;
        }

        const assignments = parsed.assignments ?? (parsed as unknown as Record<string, string>);
        for (const entry of batch) {
          const rawCat = assignments?.[entry.videoId];
          if (typeof rawCat !== 'string' || !rawCat.trim()) continue;
          const norm = normalizeCategoryPath(rawCat);
          const matched = categoryMap.get(norm.toLowerCase()) ?? norm;
          if (!matched || matched === entry.category) continue;
          const updated: KnowledgeEntry = {
            ...entry,
            category: matched,
            updatedAt: now,
          };
          await saveEntry(updated, settings);
          categorized += 1;
        }
      }

      if (categorized > 0) {
        addActivityLog(
          'ai',
          'success',
          `Auto-categorized ${categorized}/${candidates.length} Library video(s)`
        );
        void maybeAutoPushGithub(settings).catch(() => {});
      }
      return { ok: true, categorized, totalCandidates: candidates.length };
    }

    case 'KB_AUTO_TAG_ALL': {
      const settings = await loadSettings();
      const active = getActiveEntries(await getAllEntries());
      if (active.length === 0) return { ok: true, updated: 0, total: 0 };

      // Build existing tag vocabulary summary so AI normalizes & merges duplicates cleanly
      const tagFreq = new Map<string, number>();
      for (const e of active) {
        for (const t of e.tags ?? []) {
          const norm = normalizeTag(t);
          if (norm) tagFreq.set(norm, (tagFreq.get(norm) ?? 0) + 1);
        }
      }
      const topExistingTags = [...tagFreq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 35)
        .map(([t]) => t);

      const BATCH_SIZE = 20;
      let updated = 0;
      const now = Date.now();

      for (let i = 0; i < active.length; i += BATCH_SIZE) {
        const batch = active.slice(i, i + BATCH_SIZE);
        const itemsText = batch
          .map(
            (e) =>
              `- id: ${e.videoId}\n  title: ${e.title}\n  category: ${e.category || 'Uncategorized'}\n  current_tags: ${(e.tags ?? []).join(', ') || 'none'}\n  tldr: ${(e.tldr || '').slice(0, 200)}`
          )
          .join('\n');

        const prompt = [
          'Clean up and standardize tags for these YouTube Knowledge Base videos.',
          'Rules:',
          '- Assign 3 to 5 crisp, high-signal lowercase-hyphenated tags per video (e.g. "coding-agents", "benchmarks", "local-llms").',
          '- Reuse consistent canonical tags across videos (merge duplicates like "llm"/"llms" -> "llms", "ai-agent"/"agents" -> "ai-agents").',
          '- DROP generic, vague, or unneeded tags (e.g. "video", "youtube", "tech", "tutorial", "general", "misc", "review", "news").',
          '- Return STRICT JSON ONLY: {"tags":{"<videoId>":["tag-1","tag-2","tag-3"]}}',
          '',
          topExistingTags.length > 0 ? `Existing common tags to reuse/merge: ${topExistingTags.join(', ')}` : '',
          UNTRUSTED_DATA_NOTICE,
          '',
          'Videos:',
          fenceUntrusted('LIBRARY VIDEOS', itemsText),
        ]
          .filter(Boolean)
          .join('\n');

        const { text: raw } = await runAi(settings, prompt, true);
        const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start === -1 || end <= start) continue;

        let parsed: { tags?: Record<string, unknown> } = {};
        try {
          parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
            tags?: Record<string, unknown>;
          };
        } catch {
          continue;
        }

        const tagMap = parsed.tags ?? (parsed as unknown as Record<string, unknown>);
        for (const entry of batch) {
          const rawTags = tagMap?.[entry.videoId];
          if (!Array.isArray(rawTags)) continue;
          const cleanTags = Array.from(
            new Set(rawTags.map((t) => normalizeTag(String(t))).filter(Boolean))
          ).slice(0, 8);
          if (cleanTags.length === 0) continue;
          const prevKey = [...(entry.tags ?? [])].sort().join(',');
          const nextKey = [...cleanTags].sort().join(',');
          if (prevKey === nextKey) continue;
          const nextEntry: KnowledgeEntry = {
            ...entry,
            tags: cleanTags,
            updatedAt: now,
          };
          await saveEntry(nextEntry, settings);
          updated += 1;
        }
      }

      if (updated > 0) {
        addActivityLog('ai', 'success', `Auto-tagged & cleaned ${updated}/${active.length} Library video(s)`);
        void maybeAutoPushGithub(settings).catch(() => {});
      }
      return { ok: true, updated, total: active.length };
    }

    case 'KB_DELETE_TAG_GLOBAL': {
      const target = normalizeTag(msg.tag);
      if (!target) return { ok: true, updatedCount: 0 };
      const settings = await loadSettings();
      const active = getActiveEntries(await getAllEntries());
      let updatedCount = 0;
      const now = Date.now();
      for (const entry of active) {
        const nextTags = (entry.tags ?? []).filter((t) => normalizeTag(t) !== target);
        if (nextTags.length === (entry.tags ?? []).length) continue;
        await saveEntry(
          {
            ...entry,
            tags: nextTags,
            updatedAt: now,
          },
          settings
        );
        updatedCount += 1;
      }
      if (updatedCount > 0) {
        addActivityLog('system', 'info', `Removed #${target} from ${updatedCount} video(s)`);
        void maybeAutoPushGithub(settings).catch(() => {});
      }
      return { ok: true, updatedCount };
    }

    case 'KB_TRASH': {
      const entry = await getEntry(msg.videoId);
      if (!entry) return { ok: false, error: 'Library entry not found.' };
      const updated: KnowledgeEntry = {
        ...entry,
        trashedAt: Date.now(),
        updatedAt: Date.now(),
      };
      // saveEntry removes trashed entries from the RAG index.
      await saveEntry(updated);
      await broadcastQueueUpdated();
      return { ok: true, entry: updated };
    }

    case 'KB_RESTORE': {
      const entry = await getEntry(msg.videoId);
      if (!entry) return { ok: false, error: 'Library entry not found.' };
      const updated: KnowledgeEntry = { ...entry, updatedAt: Date.now() };
      delete updated.trashedAt;
      await saveEntry(updated);
      await broadcastQueueUpdated();
      return { ok: true, entry: updated };
    }

    case 'KB_EMPTY_TRASH': {
      const trashed = getTrashedEntries(await getAllEntries());
      const settings = await loadSettings();
      for (const item of trashed) {
        await removeEntry(item.videoId, settings);
      }
      await broadcastQueueUpdated();
      return { ok: true, deletedCount: trashed.length };
    }

    case 'LOGS_GET': {
      const logs = await loadActivityLogs();
      return { logs };
    }

    case 'LOGS_CLEAR': {
      await clearActivityLogs();
      return { ok: true, logs: [] };
    }

    case 'KB_IMPORT_BULK': {
      const settings = await loadSettings();
      // #17: every entry and its index/delete op are persisted before anything is sent.
      await kbSync.saveEntries(msg.entries, settings);
      return { ok: true, count: msg.entries.length };
    }

    case 'PLAN_WATCH_CUT': {
      const settings = await loadSettings();
      const verification = verifyTranscriptOwnership(msg.meta, msg.transcript, seenTranscriptFingerprints);
      if (!verification.ok && verification.confidence === 'mismatch') {
        throw new Error(`Refused to build cut: ${verification.reason || 'Transcript does not match video.'}`);
      }
      // Pinned spans come from storage (authoritative) plus whatever the panel sent.
      const storedSpans = getVideoProtectedSpans(await loadProtectedStore(), msg.meta.videoId);
      const sentSpans = (Array.isArray(msg.protectedSpans) ? msg.protectedSpans : [])
        .map(normalizeProtectedSpan)
        .filter((s): s is ProtectedSpan => s !== null);
      const candidates = buildCandidateSegments(
        msg.chapters,
        msg.transcript,
        msg.sponsorSegments,
        msg.meta.durationSec,
        new Set(msg.protectedIds ?? []),
        settings.targetWpm ?? 185,
        [...storedSpans, ...sentSpans]
      );
      if (candidates.length === 0) {
        throw new Error('No chapters or transcript available to build a watch cut.');
      }

      let rankings = rankSegmentsLocally(candidates, msg.goalPrompt, msg.transcript);
      let usedAi = false;
      const hasApiKey = Boolean(settings.apiKey?.trim() || settings.providerKeys?.[settings.apiProvider]?.trim());
      if (hasApiKey) {
        try {
          const prompt = buildWatchPlanRankingPrompt(
            msg.meta.title,
            msg.goalPrompt,
            msg.budgetMinutes,
            candidates,
            msg.transcript
          );
          const { text: raw } = await runAi(settings, prompt, true, 'any');
          const aiRanks = parseWatchPlanRankings(raw);
          if (aiRanks.length > 0) {
            rankings = aiRanks;
            usedAi = true;
          }
        } catch (err) {
          addActivityLog(
            'ai',
            'warn',
            `Watch cut AI rank failed — using local ranker: ${err instanceof Error ? err.message : String(err)}`,
            msg.meta.videoId
          );
        }
      }

      // K3: the model only ranked; the budget is enforced here, deterministically.
      const plan = enforceTimeBudget(
        msg.meta.videoId,
        msg.goalPrompt,
        Math.max(1, msg.budgetMinutes) * 60,
        candidates,
        rankings,
        { baseRate: msg.baseRate, focusRate: settings.focusPlaybackRate }
      );
      const counts = { focus: 0, normal: 0, suggest_skip: 0 };
      for (const seg of plan.segments) counts[seg.action] += 1;
      addActivityLog(
        'ai',
        'success',
        `Planned ${msg.budgetMinutes}m target (${usedAi ? 'AI-ranked' : 'local-ranked'}): ${counts.focus} focus, ${counts.normal} normal, ${counts.suggest_skip} Skip? suggestions, about ${Math.round(plan.estimatedWatchSec / 60)}m`,
        msg.meta.videoId
      );
      return { ok: true, plan, usedAi };
    }

    case 'PROTECTED_SPANS_GET': {
      if (typeof msg.videoId !== 'string' || !msg.videoId) return { spans: [] };
      return { spans: getVideoProtectedSpans(await loadProtectedStore(), msg.videoId) };
    }

    case 'PROTECTED_SPAN_SET': {
      const span = normalizeProtectedSpan(msg.span);
      if (typeof msg.videoId !== 'string' || !msg.videoId || msg.videoId.length > 32 || !span) {
        throw new Error('Invalid pinned span.');
      }
      const spans = await updateProtectedSpan(msg.videoId, span, msg.protected === true);
      return { ok: true, spans };
    }

    case 'CHECK_VIDEO_NOVELTY': {
      const settings = await loadSettings();
      const allActive = getActiveEntries(await getAllEntries());
      const related = findRelatedKeptEntries(msg.meta, msg.transcript, allActive, 5);
      const hasApiKey = Boolean(settings.apiKey?.trim() || settings.providerKeys?.[settings.apiProvider]?.trim());

      if (hasApiKey && related.length > 0) {
        try {
          const prompt = buildNoveltyDiffPrompt(msg.meta, msg.chapters, msg.transcript, related);
          const { text: raw } = await runAi(settings, prompt, true, 'any');
          const report = parseNoveltyDiffResponse(
            raw,
            msg.meta.videoId,
            msg.meta.durationSec,
            related,
            allActive.length
          );
          addActivityLog(
            'ai',
            'success',
            `Novelty check: ${report.noveltyScore}% new vs ${related.length} kept video(s)`,
            msg.meta.videoId
          );
          return { ok: true, report, usedAi: true };
        } catch (err) {
          addActivityLog(
            'ai',
            'warn',
            `Novelty AI diff failed — using local fallback: ${err instanceof Error ? err.message : String(err)}`,
            msg.meta.videoId
          );
        }
      }

      const report = buildLocalNoveltyFallback(
        msg.meta,
        msg.chapters,
        msg.transcript,
        related,
        allActive.length
      );
      return { ok: true, report, usedAi: false };
    }

    case 'SAVE_CLIP_HIGHLIGHT': {
      const existing = await getEntry(msg.meta.videoId);
      const now = Date.now();
      const takeaway = {
        text: msg.text.trim(),
        timestampSec: Math.max(0, Math.round(msg.timestampSec)),
      };
      if (existing) {
        const already = existing.keyTakeaways.some(
          (t) => Math.abs(t.timestampSec - takeaway.timestampSec) <= 3 && t.text === takeaway.text
        );
        if (!already) {
          await saveEntry({
            ...existing,
            keyTakeaways: [...existing.keyTakeaways, takeaway],
            updatedAt: now,
          });
        }
      } else {
        await saveEntry({
          videoId: msg.meta.videoId,
          url: msg.meta.url,
          title: msg.meta.title,
          channelName: msg.meta.channelName,
          channelUrl: msg.meta.channelUrl,
          durationSec: msg.meta.durationSec,
          savedAt: now,
          updatedAt: now,
          aiProviderUsed: 'clip-highlight',
          tldr: takeaway.text,
          chapters: [],
          aiSponsors: [],
          sponsorBlockCount: 0,
          sponsorTimeStrippedSec: 0,
          keyTakeaways: [takeaway],
          entities: [],
          tags: ['clip-highlight'],
          cleanedTranscript: [],
        });
      }
      addActivityLog('system', 'success', `Saved clip highlight @ ${Math.round(msg.timestampSec)}s`, msg.meta.videoId);
      return { ok: true };
    }

    case 'DEEP_SKIP_SCAN': {
      const startedAt = Date.now();
      const settings = await loadSettings();
      const stripped = stripSponsorSegmentsFromTranscript(msg.transcript, msg.sponsorSegments);
      const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
      if (!formatted.text) {
        throw new Error('Transcript is empty — cannot run Deep Skip Scan.');
      }
      const prompt = buildDeepSkipScanPrompt(msg.meta, formatted.text, settings.topicsIgnore);
      addActivityLog(
        'ai',
        'info',
        `Deep Skip Scan (${stripped.cleanedCues.length} cues, ephemeral — not saved to Library)`,
        msg.meta.videoId
      );
      const { text: rawReply } = await runAi(settings, prompt, true);
      const segments = parseDeepSkipScanResponse(rawReply, msg.meta.durationSec);
      const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
      for (const tab of tabs) {
        if (tab.id) {
          chrome.tabs
            .sendMessage(tab.id, {
              type: 'APPLY_AI_SPONSORS',
              videoId: msg.meta.videoId,
              segments,
            })
            .catch(() => {});
        }
      }
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      addActivityLog(
        'ai',
        'success',
        `Deep Skip Scan found ${segments.length} skip/fluff segment(s) in ${elapsedSec}s`,
        msg.meta.videoId
      );
      return { ok: true, segments };
    }

    case 'ANALYZE_VIDEO_API': {
      const startedAt = Date.now();
      const settings = await loadSettings();
      try {
        const entry = await analyzeAndSave(
          settings,
          {
            meta: msg.meta,
            transcript: msg.transcript,
            youtubeChapters: msg.youtubeChapters,
            sponsorSegments: msg.sponsorSegments,
          },
          { logScope: 'ai', startedAt }
        );
        return { ok: true, entry };
      } catch (err) {
        addActivityLog('ai', 'error', err instanceof Error ? err.message : String(err), msg.meta.videoId);
        throw err;
      }
    }

    case 'PARSE_MANUAL_ANALYSIS': {
      const settings = await loadSettings();
      const stripped = settings.stripSponsorsFromAi
        ? stripSponsorSegmentsFromTranscript(msg.transcript, msg.sponsorSegments)
        : { cleanedCues: msg.transcript, removedCueCount: 0, removedDurationSec: 0 };
      const sbCount = msg.sponsorSegments.filter((s) => s.category !== 'chapter').length;

      const entry = buildKnowledgeEntryFromAnalysis(
        msg.meta,
        stripped.cleanedCues,
        sbCount,
        stripped.removedDurationSec,
        msg.rawText,
        msg.providerLabel || 'subscription-manual',
        settings.kbCategories
      );
      await saveEntry(entry, settings);
      await pushAnalysisToYouTubeTabs(entry);
      chrome.runtime.sendMessage({ type: 'ANALYSIS_COMPLETED', entry }).catch(() => {});
      void maybeAutoPushGithub(settings).catch(() => {});
      return { ok: true, entry };
    }

    case 'START_SUBSCRIPTION_BRIDGE': {
      const settings = await loadSettings();
      let prompt = '';
      let task: BridgeTask;

      if (msg.kind === 'analyze_video') {
        if (!msg.meta || !msg.transcript) {
          throw new Error('Missing video metadata or transcript for analysis.');
        }
        const segments = msg.sponsorSegments ?? [];
        const stripped = settings.stripSponsorsFromAi
          ? stripSponsorSegmentsFromTranscript(msg.transcript, segments)
          : { cleanedCues: msg.transcript, removedCueCount: 0, removedDurationSec: 0 };
        const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
        if (!formatted.text) {
          throw new Error('Transcript is empty — cannot build prompt.');
        }
        const sbCount = segments.filter((s) => s.category !== 'chapter').length;
        prompt = buildVideoAnalysisPrompt(
          msg.meta,
          formatted.text,
          msg.youtubeChapters ?? [],
          sbCount,
          {
            topicsCare: settings.topicsCare,
            topicsIgnore: settings.topicsIgnore,
            categories: settings.kbCategories,
          }
        );
        task = {
          id: `bridge-${Date.now()}`,
          kind: 'analyze_video',
          provider: msg.provider,
          prompt,
          createdAt: Date.now(),
          videoId: msg.meta.videoId,
          tabId: msg.tabId,
          meta: msg.meta,
          cleanedTranscript: stripped.cleanedCues,
          sponsorBlockCount: sbCount,
          sponsorTimeStrippedSec: stripped.removedDurationSec,
        };
      } else {
        const question = (msg.question ?? '').trim();
        if (!question) throw new Error('Enter a question first.');
        const allEntries = getActiveEntries(await getAllEntries());
        if (allEntries.length === 0) {
          throw new Error('Your Knowledge Base is empty. Analyze at least one video first.');
        }

        let targetEntries: KnowledgeEntry[] = [];
        let ragUsed = false;
        if (settings.ragEnabled && settings.ragEndpointUrl.trim()) {
          try {
            const hits = await searchRag(
              settings.ragEndpointUrl,
              ragAuthFrom(settings),
              question,
              {
                category: msg.categoryFilter,
                tag: msg.tagFilter,
                entityType: msg.entityTypeFilter,
              },
              10
            );
            if (hits.length > 0) {
              prompt = buildRagQuestionPrompt(question, hits);
              const hitIds = new Set(hits.map((h) => h.chunk.videoId));
              targetEntries = allEntries.filter((e) => hitIds.has(e.videoId));
              ragUsed = true;
            }
          } catch (err) {
            addActivityLog(
              'ai',
              'warn',
              `Bridge RAG fallback to local: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        if (!prompt) {
          const matched = searchKnowledgeBase(
            allEntries,
            question,
            msg.entityTypeFilter ?? 'all',
            msg.categoryFilter ?? 'all',
            msg.tagFilter ?? 'all'
          ).slice(0, 6);
          targetEntries = matched.length > 0 ? matched.map((m) => m.entry) : allEntries.slice(0, 5);
          prompt = buildKbQuestionPrompt(question, targetEntries);
        }

        task = {
          id: `bridge-${Date.now()}`,
          kind: 'ask_kb',
          provider: msg.provider,
          prompt,
          createdAt: Date.now(),
          question,
          matchedVideoIds: targetEntries.map((e) => e.videoId),
        };
        await setBridgeTask(task);
        await openOrFocusSubscriptionTab(msg.provider);
        return { ok: true, prompt, taskId: task.id, ragUsed };
      }

      await setBridgeTask(task);
      await openOrFocusSubscriptionTab(msg.provider);
      return { ok: true, prompt, taskId: task.id };
    }

    case 'GET_BRIDGE_TASK': {
      const [task, settings] = await Promise.all([
        getBridgeTask(bridgeProvider ?? msg.provider),
        loadSettings(),
      ]);
      // The bridge runs on a third-party site: send only what it needs, never meta/transcript.
      return { task: toBridgeTaskView(task), bridgePillEnabled: settings.bridgePillEnabled };
    }

    case 'CLEAR_BRIDGE_TASK': {
      if (!fromExtensionPage && !bridgeProvider) return { ok: false };
      await setBridgeTask(null, bridgeProvider ?? msg.provider);
      return { ok: true };
    }

    case 'IMPORT_BRIDGE_RESPONSE': {
      const task = await getBridgeTask(undefined, msg.taskId);
      if (!task || task.id !== msg.taskId || (bridgeProvider && task.provider !== bridgeProvider)) {
        return { ok: false, error: 'Bridge task expired or not found.' };
      }

      if (task.kind === 'analyze_video' && task.meta) {
        const settings = await loadSettings();
        const entry = buildKnowledgeEntryFromAnalysis(
          task.meta,
          task.cleanedTranscript ?? [],
          task.sponsorBlockCount ?? 0,
          task.sponsorTimeStrippedSec ?? 0,
          msg.rawText,
          `subscription:${task.provider}`,
          settings.kbCategories
        );
        await saveEntry(entry, settings);
        await pushAnalysisToYouTubeTabs(entry, task.tabId);
        await setBridgeTask(null, task.provider);
        chrome.runtime.sendMessage({ type: 'BRIDGE_ANALYSIS_READY', entry }).catch(() => {});
        void maybeAutoPushGithub(settings).catch(() => {});
        if (settings.autoReturnAfterBridgeCapture && task.tabId) {
          chrome.tabs.update(task.tabId, { active: true }).catch(() => {});
        }
        return { ok: true, entry };
      }

      if (task.kind === 'ask_kb') {
        const allEntries = getActiveEntries(await getAllEntries());
        const usedEntries = task.matchedVideoIds?.length
          ? allEntries.filter((e) => task.matchedVideoIds?.includes(e.videoId))
          : allEntries.slice(0, 5);
        await setBridgeTask(null, task.provider);
        chrome.runtime
          .sendMessage({
            type: 'BRIDGE_KB_ANSWER_READY',
            question: task.question ?? '',
            answer: msg.rawText,
            entries: usedEntries,
          })
          .catch(() => {});
        return { ok: true };
      }

      return { ok: false, error: 'Unsupported bridge task.' };
    }

    case 'ASK_KB_API': {
      const settings = await loadSettings();
      const allEntries = getActiveEntries(await getAllEntries());
      if (allEntries.length === 0) {
        throw new Error('Your Knowledge Base is empty. Save at least one video first.');
      }

      let prompt = '';
      let entries: KnowledgeEntry[] = [];
      let ragUsed = false;

      if (settings.ragEnabled && settings.ragEndpointUrl.trim()) {
        try {
          const hits = await searchRag(
            settings.ragEndpointUrl,
            ragAuthFrom(settings),
            msg.question,
            {
              category: msg.categoryFilter,
              tag: msg.tagFilter,
              entityType: msg.entityTypeFilter,
            },
            10
          );
          if (hits.length > 0) {
            prompt = buildRagQuestionPrompt(msg.question, hits);
            const hitIds = new Set(hits.map((h) => h.chunk.videoId));
            entries = allEntries.filter((e) => hitIds.has(e.videoId));
            ragUsed = true;
          }
        } catch (err) {
          addActivityLog(
            'ai',
            'warn',
            `RAG search fallback to local: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      if (!prompt) {
        const ranked = searchKnowledgeBase(
          allEntries,
          msg.question,
          msg.entityTypeFilter ?? 'all',
          msg.categoryFilter ?? 'all',
          msg.tagFilter ?? 'all'
        ).slice(0, 6);
        entries = ranked.length > 0 ? ranked.map((r) => r.entry) : allEntries.slice(0, 5);
        prompt = buildKbQuestionPrompt(msg.question, entries);
      }

      const { text: answer } = await runAi(settings, prompt, false);
      return { ok: true, answer, entries, ragUsed };
    }

    case 'TEST_API_CONNECTION': {
      const base = await loadSettings();
      const settings = msg.settings ? { ...base, ...sanitizeSettingsPatch(msg.settings) } : base;
      const { text, label } = await runAi(settings, 'Reply with exactly: OK', false);
      return { ok: true, reply: text.trim().slice(0, 80), model: label };
    }

    case 'OPENROUTER_MODELS': {
      const res = await getFreeModels(Boolean(msg.forceRefresh));
      return { ok: true, ...res };
    }

    case 'OPENROUTER_STATUS': {
      const settings = await loadSettings();
      const key = msg.apiKey ?? settings.providerKeys.openrouter ?? (settings.apiProvider === 'openrouter' ? settings.apiKey : '');
      return buildOpenRouterStatus(key ?? '', Boolean(msg.forceRefresh));
    }

    case 'OPENROUTER_OAUTH_CONNECT': {
      if (!chrome.identity?.launchWebAuthFlow || !chrome.identity?.getRedirectURL) {
        throw new Error('Browser identity API is unavailable. Reload the extension to grant identity permission.');
      }
      const { codeVerifier, codeChallenge } = await generatePkcePair();
      const callbackUrl = chrome.identity.getRedirectURL('openrouter');
      const authUrl = buildOpenRouterAuthUrl(callbackUrl, codeChallenge);
      const redirectUrl = await chrome.identity.launchWebAuthFlow({
        url: authUrl,
        interactive: true,
      });
      if (!redirectUrl) {
        throw new Error('OpenRouter sign-in was cancelled.');
      }
      const code = extractAuthCode(redirectUrl);
      const { key } = await exchangeOpenRouterAuthCode(code, codeVerifier);
      const updated = await saveSettings({
        apiProvider: 'openrouter',
        apiKey: key,
      });
      const status = await buildOpenRouterStatus(key, true);
      addActivityLog('ai', 'success', 'Connected OpenRouter via OAuth PKCE');
      return { ok: true, settings: updated, status };
    }

    case 'GITHUB_TEST_CONNECTION': {
      const base = await loadSettings();
      const settings = msg.settings ? { ...base, ...sanitizeSettingsPatch(msg.settings) } : base;
      const info = await testGithubConnection(settings);
      return { ok: true, info };
    }

    case 'GITHUB_PUSH_ALL': {
      const result = await enqueueGithubTask(async () => {
        const settings = await loadSettings();
        const entries = await getAllEntries();
        addActivityLog('github', 'info', 'Manual Push All started...');
        try {
          const res = await pushKnowledgeBaseToGithub(settings, entries, fetch, {
            forceFull: Boolean(msg.forceFull),
          });
          await saveGithubSyncState(res.syncedHashes);
          addActivityLog(
            'github',
            'success',
            `Manual Push done: ${res.pushedFiles} pushed, ${res.deltaSkippedVideos} delta-skipped`
          );
          return res;
        } catch (err) {
          addActivityLog('github', 'error', err instanceof Error ? err.message : String(err));
          throw err;
        }
      });
      return { ok: true, ...result };
    }

    case 'GITHUB_FETCH_ALL': {
      const settings = await loadSettings();
      const localEntries = await getAllEntries();
      addActivityLog('github', 'info', 'Fetching KB updates from GitHub...');
      try {
        const result = await fetchKnowledgeBaseFromGithub(settings, localEntries);
        // #17: persist entries and their outbox ops first, then drain.
        await kbSync.saveEntries(result.entriesToSave, settings);
        // Sync remote Trash state
        if (result.remoteTrashed?.length) {
          const toTrash: KnowledgeEntry[] = [];
          for (const t of result.remoteTrashed) {
            const local = await getEntry(t.videoId);
            if (local && !local.trashedAt && t.trashedAt > (local.updatedAt ?? 0)) {
              toTrash.push({ ...local, trashedAt: t.trashedAt, updatedAt: t.trashedAt });
            }
          }
          await kbSync.saveEntries(toTrash, settings);
        }
        // Sync full profile: interests + categories + category icons/colors
        if (result.remoteInterests) {
          const mergedIgnore = Array.from(
            new Set([...settings.topicsIgnore, ...(result.remoteInterests.topicsIgnore ?? [])])
          );
          const mergedCare = Array.from(
            new Set([...settings.topicsCare, ...(result.remoteInterests.topicsCare ?? [])])
          );
          const mergedAllow = Array.from(
            new Set([...settings.topicsAllow, ...(result.remoteInterests.topicsAllow ?? [])])
          );
          const mergedCats = Array.from(
            new Set([...settings.kbCategories, ...(result.remoteInterests.kbCategories ?? [])])
          );
          const mergedMeta = {
            ...(result.remoteInterests.kbCategoryMeta ?? {}),
            ...(settings.kbCategoryMeta ?? {}),
          };
          await saveSettings({
            topicsIgnore: mergedIgnore,
            topicsCare: mergedCare,
            topicsAllow: mergedAllow,
            kbCategories: mergedCats,
            kbCategoryMeta: mergedMeta,
          });
        }
        await saveGithubSyncState(result.syncedHashes);
        addActivityLog(
          'github',
          'success',
          `Fetched ${result.fetchedCount} new/updated (${result.totalRemote} remote)`
        );
        return {
          ok: true,
          fetchedCount: result.fetchedCount,
          totalRemote: result.totalRemote,
        };
      } catch (err) {
        addActivityLog('github', 'error', err instanceof Error ? err.message : String(err));
        throw err;
      }
    }

    case 'GITHUB_SYNC_STATUS': {
      const settings = await loadSettings();
      const configured = Boolean(settings.githubRepo.trim() && settings.githubToken.trim());
      if (!configured) {
        return { ok: true, configured: false, unsyncedCount: 0, lastSyncedAt: 0 };
      }
      const [syncState, allEntries] = await Promise.all([loadGithubSyncState(), getAllEntries()]);
      const active = getActiveEntries(allEntries);
      let unsyncedCount = 0;
      for (const e of active) {
        const h = await computeEntryContentHash(e);
        if (syncState.hashes[e.videoId] !== h) unsyncedCount += 1;
      }
      return {
        ok: true,
        configured: true,
        unsyncedCount,
        lastSyncedAt: syncState.lastSyncedAt,
      };
    }

    case 'RAG_TEST_CONNECTION': {
      const settings = await loadSettings();
      const url = (msg.endpointUrl ?? settings.ragEndpointUrl).trim();
      const health = await testRagConnection(url, {
        apiKey: (msg.apiKey ?? settings.ragApiKey).trim(),
        cfAccessClientId: (msg.cfAccessClientId ?? settings.ragCfAccessClientId).trim(),
        cfAccessClientSecret: (msg.cfAccessClientSecret ?? settings.ragCfAccessClientSecret).trim(),
      });
      return { ok: true, health };
    }

    case 'RAG_INDEX_ALL': {
      const settings = await loadSettings();
      if (!settings.ragEndpointUrl.trim()) {
        throw new Error('Configure a RAG Endpoint URL in Settings → Semantic RAG first.');
      }
      const active = getActiveEntries(await getAllEntries());
      let indexed = 0;
      let skipped = 0;
      let totalChunks = 0;
      for (const entry of active) {
        const res = await indexEntryToRag(settings.ragEndpointUrl, ragAuthFrom(settings), entry);
        if (res.skipped) skipped += 1;
        else indexed += 1;
        totalChunks += res.chunkCount;
      }
      addActivityLog(
        'ai',
        'success',
        `RAG indexed ${indexed} video(s) (${skipped} unchanged, ${totalChunks} chunks)`
      );
      return { ok: true, indexed, skipped, totalChunks, totalVideos: active.length };
    }

    case 'CLOUD_SYNC_PUSH': {
      const settings = await loadSettings();
      if (!settings.ragEndpointUrl.trim()) {
        throw new Error('Configure your Cloudflare Sync + RAG URL in Settings first.');
      }
      const entries = await getAllEntries();
      const profile = {
        topicsIgnore: settings.topicsIgnore,
        topicsCare: settings.topicsCare,
        topicsAllow: settings.topicsAllow,
        kbCategories: settings.kbCategories,
        kbCategoryMeta: settings.kbCategoryMeta,
      };
      const res = await pushCloudSync(settings.ragEndpointUrl, ragAuthFrom(settings), entries, profile);
      addActivityLog(
        'github',
        'success',
        `CF Cloud Push: ${res.syncedCount} synced, ${res.skippedCount} unchanged, ${res.indexedCount} RAG-indexed${res.githubBackupQueued ? ' (+ GitHub backup)' : ''}`
      );
      return res;
    }

    case 'CLOUD_SYNC_PULL': {
      const settings = await loadSettings();
      if (!settings.ragEndpointUrl.trim()) {
        throw new Error('Configure your Cloudflare Sync + RAG URL in Settings first.');
      }
      const [remote, localEntries] = await Promise.all([
        pullCloudSync(settings.ragEndpointUrl, ragAuthFrom(settings), 0),
        getAllEntries(),
      ]);
      const localById = new Map(localEntries.map((e) => [e.videoId, e]));
      const newer = (remote.entries ?? []).filter((entry) => {
        if (!entry?.videoId) return false;
        const local = localById.get(entry.videoId);
        return !local || (entry.updatedAt ?? 0) > (local.updatedAt ?? 0);
      });
      // #17: persist entries and their outbox ops first, then drain.
      const { saved } = await kbSync.saveEntries(newer, settings);
      if (remote.profile) {
        await saveSettings({
          topicsIgnore: Array.from(new Set([...settings.topicsIgnore, ...(remote.profile.topicsIgnore ?? [])])),
          topicsCare: Array.from(new Set([...settings.topicsCare, ...(remote.profile.topicsCare ?? [])])),
          topicsAllow: Array.from(new Set([...settings.topicsAllow, ...(remote.profile.topicsAllow ?? [])])),
          kbCategories: Array.from(new Set([...settings.kbCategories, ...(remote.profile.kbCategories ?? [])])),
          kbCategoryMeta: { ...(remote.profile.kbCategoryMeta ?? {}), ...(settings.kbCategoryMeta ?? {}) },
        });
      }
      addActivityLog(
        'github',
        'success',
        `CF Cloud Pull: ${saved} new/updated (${remote.entries.length} total in D1)`
      );
      return { ok: true, saved, totalRemote: remote.entries.length };
    }

    case 'OPEN_SIDEPANEL': {
      if (sender.tab?.windowId && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId: sender.tab.windowId });
      }
      return { ok: true };
    }

    case 'KB_IDS_GET': {
      const entries = getActiveEntries(await getAllEntries());
      return { ids: entries.map((e) => e.videoId) };
    }

    case 'QUEUE_LIST': {
      const jobs = await recoverStaleQueueJobs();
      if (jobs.some((j) => j.status === 'queued')) {
        void processHeadlessQueue();
      }
      return { jobs };
    }

    case 'QUEUE_ADD': {
      const job = await enqueueHeadlessJob(msg.urlOrId, msg.title, msg.channelName);
      const jobs = await loadQueueJobs();
      return { ok: Boolean(job), job, jobs };
    }

    case 'QUEUE_ADD_BATCH': {
      const added = await enqueueHeadlessBatch(msg.items);
      const jobs = await loadQueueJobs();
      return { ok: added.length > 0, addedCount: added.length, jobs };
    }

    case 'QUEUE_ADD_OPEN_TABS': {
      const ytTabs = await chrome.tabs.query({
        url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
      });
      const existingEntries = msg.onlyUnsaved !== false ? getActiveEntries(await getAllEntries()) : [];
      const savedIds = new Set(existingEntries.map((e) => e.videoId));
      const seenVid = new Set<string>();
      const batchItems: Array<{ urlOrId: string; title?: string; channelName?: string }> = [];
      let skippedSavedCount = 0;

      for (const tab of ytTabs) {
        if (!tab.url || tab.url.includes('cm_headless=1')) continue;
        const vid = extractYouTubeVideoId(tab.url);
        if (!vid || seenVid.has(vid)) continue;
        seenVid.add(vid);
        if (savedIds.has(vid)) {
          skippedSavedCount += 1;
          continue;
        }
        batchItems.push({
          urlOrId: vid,
          title: tab.title?.replace(/\s*-\s*YouTube$/, '').trim() || undefined,
        });
      }

      const added = await enqueueHeadlessBatch(batchItems);
      const jobs = await loadQueueJobs();
      return {
        ok: true,
        queuedCount: added.length,
        skippedSavedCount,
        jobs,
      };
    }

    case 'QUEUE_REMOVE': {
      const pending = pendingHeadlessCaptures.get(msg.videoId);
      if (pending) {
        pendingHeadlessCaptures.delete(msg.videoId);
        clearTimeout(pending.timer);
        chrome.tabs.remove(pending.tabId).catch(() => {});
        pending.reject(new Error('Cancelled by user.'));
      }
      inFlightQueueVideoIds.delete(msg.videoId);
      syncQueueKeepalive();
      addActivityLog('queue', 'warn', 'Cancelled / removed from queue', msg.videoId);
      const { next: jobs } = await mutateQueueJobs((curr) => ({
        next: curr.filter((j) => j.videoId !== msg.videoId),
        changed: true,
      }));
      void processHeadlessQueue();
      return { ok: true, jobs };
    }

    case 'QUEUE_CLEAR_DONE': {
      const { next: jobs } = await mutateQueueJobs((curr) => ({
        next: curr.filter(
          (j) =>
            j.status === 'queued' ||
            j.status === 'fetching_transcript' ||
            j.status === 'analyzing'
        ),
        changed: true,
      }));
      return { ok: true, jobs };
    }

    case 'HEADLESS_TRANSCRIPT_CAPTURED': {
      const accepted = resolvePendingHeadlessCapture(msg.videoId, sender.tab?.id, {
        meta: msg.meta,
        transcript: msg.transcript,
        youtubeChapters: msg.youtubeChapters,
        error: msg.error,
      });
      return { ok: accepted };
    }

    default:
      return { ok: false };
  }
}

const CONTEXT_MENU_QUEUE_ID = 'chaptermind-queue-video';
const QUEUE_JOBS_KEY = 'chaptermind_queue_jobs_v1';

interface HeadlessCaptureResult {
  meta: VideoMetadata | null;
  transcript: TranscriptCue[];
  youtubeChapters: Chapter[];
  error?: string;
}

const pendingHeadlessCaptures = new Map<
  string,
  {
    tabId: number;
    resolve: (result: HeadlessCaptureResult) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

const MAX_CONCURRENT_QUEUE_JOBS = 2;
const inFlightQueueVideoIds = new Set<string>();
let queueStorageChain: Promise<void> = Promise.resolve();
let queueKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

function syncQueueKeepalive() {
  if (inFlightQueueVideoIds.size > 0) {
    if (queueKeepaliveTimer === null) {
      queueKeepaliveTimer = setInterval(() => {
        chrome.runtime?.getPlatformInfo?.(() => {
          void chrome.runtime.lastError;
        });
      }, 20_000);
    }
  } else if (queueKeepaliveTimer !== null) {
    clearInterval(queueKeepaliveTimer);
    queueKeepaliveTimer = null;
  }
}

async function loadQueueJobs(): Promise<QueueJob[]> {
  try {
    const res = await chrome.storage.local.get(QUEUE_JOBS_KEY);
    const jobs = res[QUEUE_JOBS_KEY];
    return Array.isArray(jobs) ? (jobs as QueueJob[]) : [];
  } catch {
    return [];
  }
}

async function saveQueueJobs(jobs: QueueJob[]): Promise<void> {
  await chrome.storage.local.set({ [QUEUE_JOBS_KEY]: jobs });
}

function mutateQueueJobs<T = undefined>(
  mutator: (jobs: QueueJob[]) => { next: QueueJob[]; changed?: boolean; result?: T }
): Promise<{ next: QueueJob[]; result: T | undefined }> {
  const run = queueStorageChain.then(async () => {
    const current = await loadQueueJobs();
    const { next, changed = true, result } = mutator(current);
    if (changed) {
      await saveQueueJobs(next);
      await broadcastQueueUpdated(next);
    }
    return { next, result };
  });
  queueStorageChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function broadcastQueueUpdated(jobs?: QueueJob[]): Promise<void> {
  const nextJobs = jobs ?? (await loadQueueJobs());
  const kbVideoIds = getActiveEntries(await getAllEntries()).map((e) => e.videoId);
  chrome.runtime
    .sendMessage({ type: 'QUEUE_UPDATED', jobs: nextJobs, kbVideoIds })
    .catch(() => {});
  const ytTabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
  for (const t of ytTabs) {
    if (t.id) {
      chrome.tabs
        .sendMessage(t.id, { type: 'QUEUE_UPDATED', jobs: nextJobs, kbVideoIds })
        .catch(() => {});
    }
  }
}

function extractBalancedJsonAfter(text: string, marker: string): unknown | null {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf('{', idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function fetchWatchPageDataHeadless(videoId: string): Promise<HeadlessCaptureResult> {
  try {
    // One deadline covers the request and the (large) body read.
    const { response: res, text: html } = await fetchTextWithTimeout(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
      {},
      FETCH_TIMEOUTS.medium,
      fetch,
      'YouTube watch page'
    );
    if (!res.ok) {
      return { meta: null, transcript: [], youtubeChapters: [] };
    }
    const playerResp = extractBalancedJsonAfter(html, 'ytInitialPlayerResponse =') as {
      videoDetails?: {
        videoId?: string;
        title?: string;
        author?: string;
        channelId?: string;
        lengthSeconds?: string;
        shortDescription?: string;
      };
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{
            baseUrl?: string;
            languageCode?: string;
            kind?: string;
          }>;
        };
      };
    } | null;

    if (!playerResp?.videoDetails) {
      return { meta: null, transcript: [], youtubeChapters: [] };
    }

    const vd = playerResp.videoDetails;
    const durationSec = Math.max(0, Number(vd.lengthSeconds ?? 0) || 0);
    const meta: VideoMetadata = {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: vd.title?.trim() || `YouTube Video (${videoId})`,
      channelName: vd.author?.trim() || 'Unknown channel',
      channelUrl: vd.channelId ? `https://www.youtube.com/channel/${vd.channelId}` : '',
      durationSec,
      description: vd.shortDescription ?? '',
    };

    const tracks = playerResp.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const preferred =
      tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr') ??
      tracks.find((t) => t.languageCode?.startsWith('en')) ??
      tracks[0];

    let transcript: TranscriptCue[] = [];
    if (preferred?.baseUrl) {
      const json3Url = `${preferred.baseUrl}${preferred.baseUrl.includes('?') ? '&' : '?'}fmt=json3`;
      const cap = await fetchTextWithTimeout(json3Url, {}, FETCH_TIMEOUTS.medium, fetch, 'YouTube captions').catch(
        () => null
      );
      if (cap?.response.ok) {
        const body = cap.text;
        if (body.trim()) {
          try {
            transcript = parseJson3Transcript(JSON.parse(body));
          } catch {
            transcript = parseXmlTranscript(body);
          }
        }
      }
    }

    return { meta, transcript, youtubeChapters: [] };
  } catch {
    return { meta: null, transcript: [], youtubeChapters: [] };
  }
}

function resolvePendingHeadlessCapture(
  videoId: string,
  senderTabId: number | undefined,
  result: HeadlessCaptureResult
): boolean {
  const pending = pendingHeadlessCaptures.get(videoId);
  // S-10: only the tab opened for this capture may resolve it.
  if (!pending || !isExpectedHeadlessSender(pending.tabId, senderTabId)) return false;
  pendingHeadlessCaptures.delete(videoId);
  clearTimeout(pending.timer);
  chrome.tabs.remove(pending.tabId).catch(() => {});
  pending.resolve(result);
  return true;
}

async function captureViaHeadlessTab(videoId: string): Promise<HeadlessCaptureResult> {
  const existing = pendingHeadlessCaptures.get(videoId);
  if (existing) {
    clearTimeout(existing.timer);
    pendingHeadlessCaptures.delete(videoId);
    chrome.tabs.remove(existing.tabId).catch(() => {});
  }

  const tab = await chrome.tabs.create({
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&cm_headless=1`,
    active: false,
  });

  if (!tab.id) {
    throw new Error('Could not open background capture tab.');
  }
  const tabId = tab.id;
  await chrome.tabs.update(tabId, { muted: true }).catch(() => {});

  return await new Promise<HeadlessCaptureResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHeadlessCaptures.delete(videoId);
      chrome.tabs.remove(tabId).catch(() => {});
      reject(new Error('Timed out waiting for headless YouTube transcript extraction.'));
    }, 45_000);

    pendingHeadlessCaptures.set(videoId, { tabId, resolve, reject, timer });
  });
}

async function recoverStaleQueueJobs(): Promise<QueueJob[]> {
  const now = Date.now();
  const { next } = await mutateQueueJobs((jobs) => {
    let changed = false;
    const updated = jobs.map((job) => {
      const isRunning = job.status === 'fetching_transcript' || job.status === 'analyzing';
      if (!isRunning) return job;
      const notRunningInWorker = !inFlightQueueVideoIds.has(job.videoId);
      const staleTimeout = now - (job.updatedAt || job.addedAt) > 90_000;
      if (notRunningInWorker || staleTimeout) {
        changed = true;
        addActivityLog('queue', 'warn', 'Recovered stale job -> queued', job.videoId);
        return { ...job, status: 'queued' as const, error: undefined, updatedAt: now };
      }
      return job;
    });
    return { next: updated, changed };
  });
  return next;
}

async function updateQueueJob(
  videoId: string,
  patch: Partial<QueueJob>
): Promise<QueueJob[]> {
  const { next } = await mutateQueueJobs((jobs) => ({
    next: jobs.map((j) =>
      j.videoId === videoId ? { ...j, ...patch, updatedAt: Date.now() } : j
    ),
    changed: true,
  }));
  return next;
}

async function tryCaptureFromExistingYouTubeTab(
  videoId: string
): Promise<HeadlessCaptureResult | null> {
  const ytTabs = await chrome.tabs
    .query({ url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'] })
    .catch(() => []);
  for (const tab of ytTabs) {
    if (!tab.id || !tab.url || tab.url.includes('cm_headless=1')) continue;
    if (extractYouTubeVideoId(tab.url) !== videoId) continue;
    try {
      const res = (await chrome.tabs.sendMessage(tab.id, {
        type: 'GET_ACTIVE_VIDEO_STATE',
      })) as
        | { state?: { meta?: VideoMetadata | null; transcript?: TranscriptCue[]; youtubeChapters?: Chapter[] } }
        | undefined;
      const st = res?.state;
      if (st?.meta?.videoId === videoId && Array.isArray(st.transcript) && st.transcript.length > 0) {
        return {
          meta: st.meta,
          transcript: st.transcript,
          youtubeChapters: st.youtubeChapters ?? [],
        };
      }
    } catch {
      // ignore unresponsive tab
    }
  }
  return null;
}

async function enqueueHeadlessBatch(
  items: Array<{ urlOrId: string; title?: string; channelName?: string }>
): Promise<QueueJob[]> {
  if (items.length === 0) return [];
  const { result: addedOrActive } = await mutateQueueJobs<QueueJob[]>((jobs) => {
    let working = [...jobs];
    const added: QueueJob[] = [];

    for (const item of items) {
      const clean = item.urlOrId.trim();
      const videoId = /^[A-Za-z0-9_-]{11}$/.test(clean) ? clean : extractYouTubeVideoId(clean);
      if (!videoId) continue;

      const activeExisting = working.find(
        (j) =>
          j.videoId === videoId &&
          (j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing')
      );
      if (activeExisting) {
        added.push(activeExisting);
        continue;
      }

      const now = Date.now();
      const job: QueueJob = {
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: item.title?.trim() || `YouTube Video (${videoId})`,
        channelName: item.channelName,
        status: 'queued',
        addedAt: now,
        updatedAt: now,
      };
      working = [job, ...working.filter((j) => j.videoId !== videoId)].slice(0, 30);
      added.push(job);
    }

    return { next: working, changed: added.length > 0, result: added };
  });

  if ((addedOrActive?.length ?? 0) > 0) {
    addActivityLog(
      'queue',
      'info',
      `Queued ${addedOrActive!.length} video(s)`,
      addedOrActive!.length === 1 ? addedOrActive![0]?.videoId : undefined
    );
    void processHeadlessQueue();
  }
  return addedOrActive ?? [];
}

async function enqueueHeadlessJob(
  urlOrId: string,
  title?: string,
  channelName?: string
): Promise<QueueJob | null> {
  const res = await enqueueHeadlessBatch([{ urlOrId, title, channelName }]);
  return res[0] ?? null;
}

async function runSingleHeadlessJob(videoId: string): Promise<void> {
  const startedAt = Date.now();
  try {
    await updateQueueJob(videoId, { status: 'fetching_transcript', error: undefined });
    const settings = await loadSettings();

    const fromOpenTab = await tryCaptureFromExistingYouTubeTab(videoId);
    let capture = fromOpenTab ?? (await fetchWatchPageDataHeadless(videoId));
    if (fromOpenTab) {
      addActivityLog(
        'transcript',
        'info',
        `Captured ${fromOpenTab.transcript.length} cues from open tab`,
        videoId
      );
    } else if (capture.transcript.length > 0) {
      addActivityLog(
        'transcript',
        'info',
        `Watch-HTML fast path extracted ${capture.transcript.length} cues`,
        videoId
      );
    }
    if (capture.meta?.title) {
      await updateQueueJob(videoId, {
        title: capture.meta.title,
        channelName: capture.meta.channelName,
      });
    }

    if (!capture.meta || capture.transcript.length === 0) {
      addActivityLog('transcript', 'info', 'Opening silent &cm_headless=1 tab...', videoId);
      const tabCapture = await captureViaHeadlessTab(videoId);
      capture = {
        meta: tabCapture.meta ?? capture.meta,
        transcript:
          tabCapture.transcript.length > 0 ? tabCapture.transcript : capture.transcript,
        youtubeChapters:
          tabCapture.youtubeChapters.length > 0
            ? tabCapture.youtubeChapters
            : capture.youtubeChapters,
        error: tabCapture.error ?? capture.error,
      };
      if (capture.transcript.length > 0) {
        addActivityLog(
          'transcript',
          'info',
          `Headless tab captured ${capture.transcript.length} cues`,
          videoId
        );
      }
    }

    if (!capture.meta || capture.transcript.length === 0) {
      throw new Error(capture.error || 'No captions/transcript available for this video.');
    }

    await updateQueueJob(videoId, {
      status: 'analyzing',
      title: capture.meta.title,
      channelName: capture.meta.channelName,
    });

    const sponsorSegments = settings.sponsorBlockEnabled
      ? await fetchSponsorBlockSegments(videoId, settings.usePrivacyPrefix)
      : [];
    // #18: same pipeline as ANALYZE_VIDEO_API (strict 'analysis' schema, same settings honoured).
    const entry = await analyzeAndSave(
      settings,
      {
        meta: capture.meta,
        transcript: capture.transcript,
        youtubeChapters: capture.youtubeChapters,
        sponsorSegments,
      },
      { logScope: 'queue', startedAt }
    );

    await updateQueueJob(videoId, {
      status: 'done',
      title: entry.title,
      channelName: entry.channelName,
      chapterCount: entry.chapters.length,
      entityCount: entry.entities.length,
      error: undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addActivityLog('queue', 'error', message, videoId);
    await updateQueueJob(videoId, { status: 'error', error: message });
  }
}

async function processHeadlessQueue(): Promise<void> {
  if (inFlightQueueVideoIds.size >= MAX_CONCURRENT_QUEUE_JOBS) return;

  const jobs = await recoverStaleQueueJobs();
  const candidates = [...jobs]
    .reverse()
    .filter((j) => j.status === 'queued' && !inFlightQueueVideoIds.has(j.videoId));

  for (const job of candidates) {
    if (inFlightQueueVideoIds.size >= MAX_CONCURRENT_QUEUE_JOBS) break;
    inFlightQueueVideoIds.add(job.videoId);
    syncQueueKeepalive();
    void runSingleHeadlessJob(job.videoId).finally(() => {
      inFlightQueueVideoIds.delete(job.videoId);
      syncQueueKeepalive();
      void processHeadlessQueue();
    });
  }
}

function ensureContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_QUEUE_ID,
        title: 'ChapterMind: Queue & Analyze (Headless)',
        contexts: ['link', 'image', 'page', 'video'],
        documentUrlPatterns: ['https://www.youtube.com/*'],
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  });
}

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== CONTEXT_MENU_QUEUE_ID) return;
    const rawUrl = info.linkUrl || info.pageUrl || tab?.url || '';
    const videoId = extractYouTubeVideoId(rawUrl);
    if (!videoId) return;
    const fallbackTitle = !info.linkUrl && tab?.title ? tab.title.replace(/\s*-\s*YouTube$/, '') : undefined;
    void enqueueHeadlessJob(videoId, fallbackTitle);
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((closedTabId) => {
    for (const [videoId, pending] of pendingHeadlessCaptures.entries()) {
      if (pending.tabId === closedTabId) {
        pendingHeadlessCaptures.delete(videoId);
        clearTimeout(pending.timer);
        pending.reject(new Error('Background capture tab was closed before transcript finished.'));
      }
    }
  });
}

chrome.runtime.onInstalled?.addListener(() => {
  ensureContextMenus();
});

chrome.runtime.onStartup?.addListener(() => {
  ensureContextMenus();
  void recoverStaleQueueJobs().then((jobs) => {
    if (jobs.some((j) => j.status === 'queued')) {
      void processHeadlessQueue();
    }
  });
});

// #17: retry queued search-index work on the alarm tick (when the "alarms" permission exists) and
// on every service-worker start (covers suspension mid-queue and the no-alarms fallback).
(chrome as { alarms?: typeof chrome.alarms }).alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === RAG_OUTBOX_ALARM) void kbSync.drainDue();
});
void kbSync.drainDue().finally(() => scheduleRagOutboxDrain());

ensureContextMenus();
void recoverStaleQueueJobs().then((jobs) => {
  if (jobs.some((j) => j.status === 'queued')) {
    void processHeadlessQueue();
  }
});

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, sender, sendResponse) => {
  // Only accept messages from this extension, and only the types each sender origin may send
  // (extension pages: all; YouTube content script / AI-site bridge: their own small allow-lists).
  const decision = evaluateSenderPolicy(msg, sender, chrome.runtime.id, EXTENSION_ORIGIN);
  if (decision.action === 'ignore') return false;
  if (decision.action === 'reject') {
    sendResponse({ ok: false, error: decision.error });
    return false;
  }

  handleMessage(msg, sender, decision.context)
    .then((result) => sendResponse(result))
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return true;
});
