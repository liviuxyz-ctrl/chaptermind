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
import { formatTranscriptForPrompt } from '../shared/transcript';
import {
  buildKbQuestionPrompt,
  buildVideoAnalysisPrompt,
  parseAiAnalysisResponse,
} from '../shared/prompts';
import { AiProviderError, callAiProviderDetailed } from '../shared/ai-client';
import {
  buildAutoFreeCandidates,
  checkBudget,
  effectiveDailyLimit,
  emptyUsage,
  fetchOpenRouterKeyInfo,
  fetchOpenRouterModels,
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
  getAllEntries,
  getEntry,
  putEntry,
  searchKnowledgeBase,
} from '../shared/kb-storage';
import {
  fetchKnowledgeBaseFromGithub,
  pushKnowledgeBaseToGithub,
  testGithubConnection,
} from '../shared/github-sync';

const SETTINGS_STORAGE_KEY = 'chaptermind_settings';
const BRIDGE_TASK_KEY = 'chaptermind_bridge_task';
const OR_USAGE_KEY = 'chaptermind_or_usage';
const OR_MODELS_KEY = 'chaptermind_or_free_models';
const OR_MODELS_TTL_MS = 6 * 60 * 60 * 1000;
const OR_KEYINFO_TTL_MS = 10 * 60 * 1000;
const EXTENSION_ORIGIN = chrome.runtime.getURL('');

/** Messages content scripts (YouTube / AI chat pages) are allowed to send. Everything else is extension-page only. */
const CONTENT_SCRIPT_ALLOWED = new Set<RuntimeMessage['type']>([
  'SETTINGS_GET',
  'FETCH_SPONSORBLOCK',
  'KB_GET',
  'OPEN_SIDEPANEL',
  'GET_BRIDGE_TASK',
  'CLEAR_BRIDGE_TASK',
  'IMPORT_BRIDGE_RESPONSE',
]);
/** Broadcasts meant for the side panel — the service worker ignores them. */
const BROADCAST_ONLY = new Set<RuntimeMessage['type']>([
  'VIDEO_STATE_CHANGED',
  'BRIDGE_KB_ANSWER_READY',
  'BRIDGE_ANALYSIS_READY',
  'OPENROUTER_USAGE_UPDATED',
]);

let keyInfoCache: { keyFingerprint: string; info: OpenRouterKeyInfo } | null = null;

const sponsorCache = new Map<string, { fetchedAt: number; segments: SponsorSegment[] }>();
let memoryBridgeTask: BridgeTask | null = null;

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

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
  if (out.apiProvider && !['openrouter', 'gemini', 'openai', 'anthropic', 'custom'].includes(out.apiProvider)) {
    delete out.apiProvider;
  }
  for (const k of ['apiKey', 'apiModel', 'customBaseUrl', 'githubToken', 'githubRepo'] as const) {
    if (typeof out[k] === 'string') out[k] = (out[k] as string).trim().slice(0, 500);
  }
  return out;
}

async function saveSettings(rawPartial: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const partial = sanitizeSettingsPatch(rawPartial);
  const current = await loadSettings();
  const next: ExtensionSettings = {
    ...current,
    ...partial,
    providerKeys: { ...current.providerKeys, ...(partial.providerKeys ?? {}) },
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

  // Notify any open YouTube tabs — never ship secrets into web-page content scripts.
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
    resetAt: nextUtcMidnight(),
    keyInfo,
    keyError,
    hasKey: Boolean(apiKey.trim()),
  };
}

/**
 * Single entry point for every AI API call. For OpenRouter it enforces the daily budget,
 * paces to the free RPM limit, picks the free fallback chain and records usage.
 */
async function runAi(
  settings: ExtensionSettings,
  prompt: string,
  expectJson: boolean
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
  const dailyLimit = effectiveDailyLimit(settings.openrouterDailyCap, keyInfo);
  const budget = checkBudget(usage, dailyLimit);
  if (!budget.ok) throw new Error(budget.reason);
  if (budget.waitMs > 0) {
    if (budget.waitMs > 30_000) {
      throw new Error(`Free models allow 20 requests/minute — try again in ${Math.ceil(budget.waitMs / 1000)}s.`);
    }
    await new Promise((r) => setTimeout(r, budget.waitMs));
  }

  let chain: string[] | undefined;
  if (settings.openrouterAutoFree) {
    try {
      const { models } = await getFreeModels();
      chain = buildAutoFreeCandidates(models);
    } catch {
      chain = buildAutoFreeCandidates([]); // just the free router
    }
  }

  try {
    const res = await callAiProviderDetailed(settings, prompt, expectJson, fetch, {
      openrouterModels: chain,
    });
    usage = recordRequest(await loadUsage(), { ok: true, model: res.model, rateLimit: res.rateLimit });
    await saveUsage(usage);
    return { text: res.text, label: `openrouter:${res.model}` };
  } catch (err) {
    if (err instanceof AiProviderError && err.status > 0 && err.status !== 401) {
      usage = recordRequest(await loadUsage(), {
        ok: false,
        cooldownUntil: err.status === 429 ? err.resetAt : undefined,
      });
      await saveUsage(usage);
    }
    throw err;
  }
}

async function setBridgeTask(task: BridgeTask | null) {
  memoryBridgeTask = task;
  try {
    if (task) {
      await chrome.storage.session.set({ [BRIDGE_TASK_KEY]: task });
    } else {
      await chrome.storage.session.remove(BRIDGE_TASK_KEY);
    }
  } catch {
    // storage.session fallback to memoryBridgeTask
  }
}

async function getBridgeTask(): Promise<BridgeTask | null> {
  try {
    const res = await chrome.storage.session.get(BRIDGE_TASK_KEY);
    if (res[BRIDGE_TASK_KEY]) {
      return res[BRIDGE_TASK_KEY] as BridgeTask;
    }
  } catch {
    // fallback
  }
  return memoryBridgeTask;
}

function buildKnowledgeEntryFromAnalysis(
  meta: VideoMetadata,
  cleanedTranscript: TranscriptCue[],
  sponsorBlockCount: number,
  sponsorTimeStrippedSec: number,
  rawText: string,
  aiProviderUsed: string
): KnowledgeEntry {
  const parsed = parseAiAnalysisResponse(rawText, meta.durationSec);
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

async function maybeAutoPushGithub(settings: ExtensionSettings) {
  if (!settings.githubAutoPush || !settings.githubRepo.trim() || !settings.githubToken.trim()) {
    return;
  }
  const allEntries = await getAllEntries();
  await pushKnowledgeBaseToGithub(settings, allEntries);
}

async function handleMessage(
  msg: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  fromExtensionPage: boolean
): Promise<unknown> {
  switch (msg.type) {
    case 'SETTINGS_GET': {
      const settings = await loadSettings();
      return { settings: fromExtensionPage ? settings : redactSecrets(settings) };
    }

    case 'SETTINGS_SAVE': {
      const settings = await saveSettings(msg.settings);
      return { settings };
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
      const entries = await getAllEntries();
      return { entries };
    }

    case 'KB_SAVE': {
      await putEntry(msg.entry);
      return { ok: true };
    }

    case 'KB_DELETE': {
      await deleteEntry(msg.videoId);
      return { ok: true };
    }

    case 'KB_IMPORT_BULK': {
      for (const entry of msg.entries) {
        if (entry?.videoId) {
          await putEntry(entry);
        }
      }
      return { ok: true, count: msg.entries.length };
    }

    case 'ANALYZE_VIDEO_API': {
      const settings = await loadSettings();
      const stripped = settings.stripSponsorsFromAi
        ? stripSponsorSegmentsFromTranscript(msg.transcript, msg.sponsorSegments)
        : { cleanedCues: msg.transcript, removedCueCount: 0, removedDurationSec: 0 };

      const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
      if (!formatted.text) {
        throw new Error('Transcript is empty — cannot analyze video.');
      }

      const sbCount = msg.sponsorSegments.filter((s) => s.category !== 'chapter').length;
      const prompt = buildVideoAnalysisPrompt(msg.meta, formatted.text, msg.youtubeChapters, sbCount, {
        topicsCare: settings.topicsCare,
        topicsIgnore: settings.topicsIgnore,
      });
      const { text: rawReply, label } = await runAi(settings, prompt, settings.apiProvider === 'gemini');

      const entry = buildKnowledgeEntryFromAnalysis(
        msg.meta,
        stripped.cleanedCues,
        sbCount,
        stripped.removedDurationSec,
        rawReply,
        label
      );
      if (!settings.aiFallbackSponsorDetection) {
        entry.aiSponsors = [];
      }

      await putEntry(entry);
      await pushAnalysisToYouTubeTabs(entry);
      void maybeAutoPushGithub(settings).catch(() => {});
      return { ok: true, entry };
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
        msg.providerLabel || 'subscription-manual'
      );
      await putEntry(entry);
      await pushAnalysisToYouTubeTabs(entry);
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
        const allEntries = await getAllEntries();
        if (allEntries.length === 0) {
          throw new Error('Your Knowledge Base is empty. Analyze at least one video first.');
        }
        const matched = searchKnowledgeBase(allEntries, question).slice(0, 6);
        const targetEntries =
          matched.length > 0 ? matched.map((m) => m.entry) : allEntries.slice(0, 5);
        prompt = buildKbQuestionPrompt(question, targetEntries);
        task = {
          id: `bridge-${Date.now()}`,
          kind: 'ask_kb',
          provider: msg.provider,
          prompt,
          createdAt: Date.now(),
          question,
          matchedVideoIds: targetEntries.map((e) => e.videoId),
        };
      }

      await setBridgeTask(task);
      await openOrFocusSubscriptionTab(msg.provider);
      return { ok: true, prompt, taskId: task.id };
    }

    case 'GET_BRIDGE_TASK': {
      const [task, settings] = await Promise.all([getBridgeTask(), loadSettings()]);
      return { task, bridgePillEnabled: settings.bridgePillEnabled };
    }

    case 'CLEAR_BRIDGE_TASK': {
      await setBridgeTask(null);
      return { ok: true };
    }

    case 'IMPORT_BRIDGE_RESPONSE': {
      const task = await getBridgeTask();
      if (!task || task.id !== msg.taskId) {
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
          `subscription:${task.provider}`
        );
        await putEntry(entry);
        await pushAnalysisToYouTubeTabs(entry, task.tabId);
        await setBridgeTask(null);
        chrome.runtime.sendMessage({ type: 'BRIDGE_ANALYSIS_READY', entry }).catch(() => {});
        void maybeAutoPushGithub(settings).catch(() => {});
        if (settings.autoReturnAfterBridgeCapture && task.tabId) {
          chrome.tabs.update(task.tabId, { active: true }).catch(() => {});
        }
        return { ok: true, entry };
      }

      if (task.kind === 'ask_kb') {
        const allEntries = await getAllEntries();
        const usedEntries = task.matchedVideoIds?.length
          ? allEntries.filter((e) => task.matchedVideoIds?.includes(e.videoId))
          : allEntries.slice(0, 5);
        await setBridgeTask(null);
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
      const allEntries = await getAllEntries();
      if (allEntries.length === 0) {
        throw new Error('Your Knowledge Base is empty. Save at least one video first.');
      }
      const ranked = searchKnowledgeBase(allEntries, msg.question).slice(0, 6);
      const entries = ranked.length > 0 ? ranked.map((r) => r.entry) : allEntries.slice(0, 5);
      const prompt = buildKbQuestionPrompt(msg.question, entries);
      const { text: answer } = await runAi(settings, prompt, false);
      return { ok: true, answer, entries };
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

    case 'GITHUB_TEST_CONNECTION': {
      const base = await loadSettings();
      const settings = msg.settings ? { ...base, ...sanitizeSettingsPatch(msg.settings) } : base;
      const info = await testGithubConnection(settings);
      return { ok: true, info };
    }

    case 'GITHUB_PUSH_ALL': {
      const settings = await loadSettings();
      const entries = await getAllEntries();
      const result = await pushKnowledgeBaseToGithub(settings, entries);
      return { ok: true, ...result };
    }

    case 'GITHUB_FETCH_ALL': {
      const settings = await loadSettings();
      const localEntries = await getAllEntries();
      const result = await fetchKnowledgeBaseFromGithub(settings, localEntries);
      for (const entry of result.entriesToSave) {
        await putEntry(entry);
      }
      if (result.remoteInterests) {
        const mergedIgnore = Array.from(
          new Set([...settings.topicsIgnore, ...(result.remoteInterests.topicsIgnore ?? [])])
        );
        const mergedCare = Array.from(
          new Set([...settings.topicsCare, ...(result.remoteInterests.topicsCare ?? [])])
        );
        await saveSettings({ topicsIgnore: mergedIgnore, topicsCare: mergedCare });
      }
      return {
        ok: true,
        fetchedCount: result.fetchedCount,
        totalRemote: result.totalRemote,
      };
    }

    case 'OPEN_SIDEPANEL': {
      if (sender.tab?.windowId && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId: sender.tab.windowId });
      }
      return { ok: true };
    }

    default:
      return { ok: false };
  }
}

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, sender, sendResponse) => {
  // Only accept messages from this extension (its pages or its own content scripts).
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    return false;
  }
  if (BROADCAST_ONLY.has(msg.type)) return false;

  const fromExtensionPage = !sender.tab && (sender.url ?? '').startsWith(EXTENSION_ORIGIN);
  if (!fromExtensionPage && !CONTENT_SCRIPT_ALLOWED.has(msg.type)) {
    sendResponse({ ok: false, error: `Message "${msg.type}" is not allowed from web pages.` });
    return false;
  }

  handleMessage(msg, sender, fromExtensionPage)
    .then((result) => sendResponse(result))
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return true;
});
