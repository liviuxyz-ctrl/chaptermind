/**
 * What an AI analysis cost: token counts from the provider's reply, a price table, and a small
 * per-video record. Records stay in this browser; they are never part of a Library entry, so
 * they are not synced, exported or indexed.
 */
import { isModel } from './account-providers';
import { replaceRetiredModel } from './claude-models';
import type { AiProvider, ExtensionSettings } from './types';

export interface TokenUsage {
  /** All prompt tokens, including cached ones. */
  inputTokens: number;
  cachedInputTokens: number;
  /** Includes reasoning tokens, which are billed as output. */
  outputTokens: number;
  /** USD, when the provider reports what it charged (OpenRouter). */
  costUsd?: number;
}

export interface AiModelChoice {
  provider: AiProvider;
  model: string;
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
const object = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** Reads the usage block of any supported provider's reply. Null when it reports no tokens. */
export function parseUsage(provider: AiProvider, reply: unknown): TokenUsage | null {
  const usage = object(object(reply)[provider === 'gemini' ? 'usageMetadata' : 'usage']);
  let parsed: TokenUsage;
  if (provider === 'gemini') {
    parsed = {
      inputTokens: count(usage.promptTokenCount),
      cachedInputTokens: count(usage.cachedContentTokenCount),
      outputTokens: count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount),
    };
  } else if (provider === 'anthropic') {
    const cached = count(usage.cache_read_input_tokens);
    parsed = {
      inputTokens: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached,
      cachedInputTokens: cached,
      outputTokens: count(usage.output_tokens),
    };
  } else {
    parsed = {
      inputTokens: count(usage.prompt_tokens),
      cachedInputTokens: count(object(usage.prompt_tokens_details).cached_tokens) || count(usage.prompt_cache_hit_tokens),
      outputTokens: count(usage.completion_tokens),
    };
    if (provider === 'openrouter' && typeof usage.cost === 'number' && usage.cost >= 0) parsed.costUsd = usage.cost;
  }
  return parsed.inputTokens || parsed.outputTokens ? parsed : null;
}

/** USD per million tokens: input, cached input, output. */
type Price = readonly [input: number, cached: number, output: number];

/**
 * Standard prices from the providers' pricing pages, checked 2026-12-28. Analysis prompts are capped
 * at 48,000 transcript characters, far below every long-prompt surcharge, so those are left out.
 */
const PRICES: Record<string, Price> = {
  'gpt-6.3-astra': [8, 0.4, 40],
  'gpt-6.2-astra': [8, 0.4, 40],
  'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-astra': [10, 1, 50],
  'gpt-6-sol': [2, 0.2, 10],
  'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-5.6-sol': [5, 0.5, 30],
  'gpt-5.6-terra': [2, 0.2, 12],
  'gpt-5.6-luna': [0.2, 0.02, 1.2],
  'gpt-4.1': [2, 0.5, 8],
  'gpt-4.1-mini': [0.4, 0.1, 1.6],
  'claude-fable-5-2': [8, 0.2, 40],
  'claude-opus-5-6': [4, 0.2, 20],
  'claude-opus-5-5': [4, 0.2, 20],
  'claude-opus-5': [5, 0.5, 25],
  'claude-sonnet-5-6': [2, 0.1, 10],
  'claude-sonnet-5-5': [2, 0.1, 10],
  'claude-sonnet-5': [2, 0.2, 10],
  'claude-sonnet-4-6': [3, 0.3, 15],
  'claude-haiku-5-5': [0.1, 0.01, 0.5],
  'claude-haiku-4-5': [1, 0.1, 5],
  'gemini-4-carbon': [4, 0.2, 20],
  'gemini-4-neon': [3, 0.15, 15],
  'gemini-4-hydrogen': [1.5, 0.075, 7.5],
  'gemini-helium': [1.5, 0.075, 7.5],
  'gemini-3.8-flash': [1.5, 0.15, 7.5],
  'gemini-3.6-flash': [1.5, 0.15, 7.5],
  'deepseek-flash': [0.3, 0.006, 1.2],
  'deepseek-v4-pro': [1.32, 0.044, 3.96],
};

/** Gemini 3.6 and 3.8 Flash cost half as much until 2027. */
const GEMINI_FLASH_FULL_PRICE_AT = Date.UTC(2027, 0, 1);

/** DeepSeek charges half outside 01:00-04:00 and 06:00-10:00 UTC on weekdays. */
function deepSeekOffPeak(at: number): boolean {
  const date = new Date(at);
  const hour = date.getUTCHours();
  const weekend = date.getUTCDay() % 6 === 0;
  return weekend || !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

/** Null when the price is not known: local servers and models missing from the table. */
export function modelPrice(provider: AiProvider, model: string, at = Date.now()): Price | null {
  if (provider === 'custom') return null;
  if (provider === 'openrouter' && (model === 'openrouter/free' || model.endsWith(':free'))) return [0, 0, 0];
  let id = model.toLowerCase().split('/').pop()!.replace(/-\d{4}-?\d{2}-?\d{2}$/, '');
  if (id.startsWith('claude-')) id = id.replaceAll('.', '-');
  const price = Object.hasOwn(PRICES, id) ? PRICES[id]! : null;
  const half =
    (id.startsWith('deepseek-') && deepSeekOffPeak(at)) ||
    (/^gemini-3\.[68]-flash$/.test(id) && at < GEMINI_FLASH_FULL_PRICE_AT);
  return price && half ? [price[0] / 2, price[1] / 2, price[2] / 2] : price;
}

export function usageCostUsd(provider: AiProvider, model: string, usage: TokenUsage, at = Date.now()): number | null {
  if (usage.costUsd !== undefined) return usage.costUsd;
  const price = modelPrice(provider, model, at);
  if (!price) return null;
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  return ((usage.inputTokens - cached) * price[0] + cached * price[1] + usage.outputTokens * price[2]) / 1_000_000;
}

export function formatUsd(usd: number): string {
  if (usd <= 0) return 'Free';
  const cents = usd * 100;
  if (cents < 0.1) return '<0.1¢';
  if (cents < 0.95) return `${cents.toFixed(1)}¢`;
  if (cents < 99.5) return `${Math.round(cents)}¢`;
  return `$${usd.toFixed(2)}`;
}

/** Typical size of one analysis, for videos analyzed before costs were recorded. */
export function guessUsage(transcriptChars: number): TokenUsage {
  return {
    inputTokens: Math.round(Math.min(48_000, transcriptChars) / 4) + 1_700,
    cachedInputTokens: 0,
    outputTokens: 4_000,
  };
}

// ---------------------------------------------------------------- model picker

const CHOICES: Partial<Record<AiProvider, string[]>> = {
  openai: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra'],
  anthropic: ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'],
  gemini: ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'],
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  openrouter: [
    'openai/gpt-6-luna', 'openai/gpt-6.1-terra', 'openai/gpt-6.2-sol', 'openai/gpt-6.3-astra',
    'anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.6', 'anthropic/claude-opus-5.6',
    'google/gemini-4-hydrogen', 'google/gemini-4-carbon',
  ],
};
const PROVIDERS = Object.keys(CHOICES) as AiProvider[];

type KeySettings = Pick<ExtensionSettings,
  'apiProvider' | 'apiKey' | 'apiModel' | 'providerKeys' | 'openrouterFreeOnly'>;

const providerKey = (s: KeySettings, p: AiProvider) =>
  (s.providerKeys?.[p] ?? '').trim() || (p === s.apiProvider ? (s.apiKey ?? '').trim() : '');

/** Models offered for one redo: only providers with a key, the current provider first. */
export function redoChoices(settings: KeySettings): AiModelChoice[] {
  return [...PROVIDERS]
    .sort((a, b) => Number(b === settings.apiProvider) - Number(a === settings.apiProvider))
    .filter((provider) => providerKey(settings, provider))
    .flatMap((provider) => {
      const models = provider === 'openrouter' && settings.openrouterFreeOnly !== false
        ? ['openrouter/free'] : [...CHOICES[provider]!];
      const own = replaceRetiredModel(settings.apiModel);
      if (provider === settings.apiProvider && !models.includes(own) && isChoice({ provider, model: own }) &&
          !(provider === 'openrouter' && settings.openrouterFreeOnly !== false && !own.endsWith(':free'))) models.push(own);
      return models.map((model) => ({ provider, model }));
    });
}

function isChoice(choice: AiModelChoice): boolean {
  return PROVIDERS.includes(choice.provider) && isModel(choice.provider as Exclude<AiProvider, 'custom'>, choice.model);
}

/** Suggests the next step up from the model used last; otherwise the first model offered. */
export function suggestedChoice(choices: AiModelChoice[], usedLabel: string): AiModelChoice | undefined {
  const cost = (c: AiModelChoice) => modelPrice(c.provider, c.model)?.[2] ?? 0;
  const at = usedLabel.indexOf(':');
  const used = { provider: usedLabel.slice(0, at) as AiProvider, model: usedLabel.slice(at + 1) };
  return choices
    .filter((c) => c.provider === used.provider && cost(c) > cost(used))
    .sort((a, b) => cost(a) - cost(b))[0] ?? choices[0];
}

/** Settings for a single run with another model. Nothing is saved, and the free-only guard still applies. */
export function withModelChoice(settings: ExtensionSettings, choice: AiModelChoice | undefined): ExtensionSettings {
  if (!choice) return settings;
  if (!isChoice(choice)) throw new Error('Choose a model from the list.');
  if (!providerKey(settings, choice.provider)) throw new Error('Add an API key for this provider in Settings first.');
  return {
    ...settings,
    aiRouting: {
      ...settings.aiRouting,
      routes: { ...settings.aiRouting?.routes, chapters: { provider: choice.provider, model: choice.model } },
    },
  };
}

// ---------------------------------------------------------------- per-video record

export const AI_COST_KEY = 'chaptermind_analysis_costs_v1';
const MAX_VIDEOS = 2_000;

export interface AnalysisRun {
  /** Same form as KnowledgeEntry.aiProviderUsed: "openai:gpt-6.1-terra". */
  label: string;
  usage: TokenUsage;
  /** Null when the price is not known. */
  usd: number | null;
  at: number;
}

export interface AnalysisCost {
  /** Sum of every run with a known price, including runs whose reply could not be used. */
  usd: number;
  runs: number;
  unpricedRuns: number;
  /** The last run that produced an analysis. */
  last?: AnalysisRun;
  at: number;
}

export type AnalysisCosts = Record<string, AnalysisCost>;

export function addRuns(costs: AnalysisCosts, videoId: string, runs: AnalysisRun[], usable: boolean): AnalysisCosts {
  if (!runs.length) return costs;
  const before = costs[videoId];
  const last = usable ? runs.at(-1) : before?.last;
  const next: AnalysisCosts = {
    ...costs,
    [videoId]: {
      usd: runs.reduce((sum, run) => sum + (run.usd ?? 0), before?.usd ?? 0),
      runs: (before?.runs ?? 0) + runs.length,
      unpricedRuns: (before?.unpricedRuns ?? 0) + runs.filter((run) => run.usd === null).length,
      ...(last ? { last } : {}),
      at: runs.at(-1)!.at,
    },
  };
  const ids = Object.keys(next);
  if (ids.length <= MAX_VIDEOS) return next;
  return Object.fromEntries(Object.entries(next).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_VIDEOS));
}

export async function loadAnalysisCosts(): Promise<AnalysisCosts> {
  const stored = await chrome.storage.local.get(AI_COST_KEY);
  return object(stored?.[AI_COST_KEY]) as AnalysisCosts;
}

let writing: Promise<void> = Promise.resolve();

/** Never rejects: losing a cost record must not lose the analysis it belongs to. */
export function recordAnalysisRuns(videoId: string, runs: AnalysisRun[], usable: boolean): Promise<void> {
  if (!runs.length) return Promise.resolve();
  writing = writing
    .then(async () => {
      await chrome.storage.local.set({ [AI_COST_KEY]: addRuns(await loadAnalysisCosts(), videoId, runs, usable) });
    })
    .catch(() => {});
  return writing;
}
