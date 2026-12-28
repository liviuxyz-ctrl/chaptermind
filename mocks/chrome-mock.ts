/**
 * Fake `chrome` for the mock tool. Loaded before the real side panel bundle, so the panel runs
 * unchanged on sample data. Nothing leaves the page and nothing is saved.
 * URL options: scenario=analyzed|new|empty, theme=dark|light.
 */
import { AI_COST_KEY, addRuns, usageCostUsd, type AiModelChoice, type AnalysisCosts } from '../src/shared/ai-cost';
import { buildDigest, digestFilename, renderDigestMarkdown, resolveDigestPeriod } from '../src/shared/digest';
import type { KnowledgeEntry, RuntimeMessage } from '../src/shared/types';
import { sampleEntry, sampleSettings, sampleState, VIDEO_URL, type Scenario } from './sample-data';

const params = new URLSearchParams(location.search);
const scenario = (params.get('scenario') ?? 'analyzed') as Scenario;
localStorage.setItem('cm-theme', params.get('theme') === 'light' ? 'light' : 'dark');

const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
const state = sampleState(scenario);
const tab = { id: 1, windowId: 1, active: true, url: VIDEO_URL, title: `${state.meta?.title} - YouTube` };
let settings = sampleSettings();
let saved: KnowledgeEntry | null = scenario === 'analyzed' ? sampleEntry : null;
let costs: AnalysisCosts = {};

/** Pretends one analysis ran, priced from the real table. */
function fakeRun({ provider, model }: AiModelChoice) {
  const usage = { inputTokens: 13_500, cachedInputTokens: 0, outputTokens: 5_100 };
  const label = `${provider}:${model}`;
  costs = addRuns(costs, sampleEntry.videoId,
    [{ label, usage, usd: usageCostUsd(provider, model, usage), at: Date.now() }], true);
  return label;
}
if (saved) fakeRun({ provider: 'openai', model: 'gpt-6.1-terra' });

function reply(msg: RuntimeMessage): unknown {
  switch (msg.type) {
    case 'SETTINGS_GET':
      return { settings };
    case 'SETTINGS_SAVE':
      settings = { ...settings, ...msg.settings };
      return { ok: true, settings };
    case 'KB_LIST':
      return { entries: saved ? [saved] : [] };
    case 'ANALYZE_VIDEO_API': {
      const label = fakeRun(msg.modelChoice ?? { provider: settings.apiProvider, model: settings.apiModel });
      saved = { ...sampleEntry, aiProviderUsed: label, updatedAt: Date.now() };
      void mock.storage.local.set({ [AI_COST_KEY]: costs });
      return { ok: true, entry: saved };
    }
    case 'DIGEST_BUILD': {
      // Invented: the sample video counts as saved an hour ago, with 150 s of sponsor time removed.
      const entries = saved ? [{ ...saved, savedAt: Date.now() - 3_600_000, sponsorTimeStrippedSec: 150 }] : [];
      const period = resolveDigestPeriod(msg.preset ?? 'this_week', Date.now(), msg.weekStartsOn ?? 1);
      const digest = buildDigest(entries, { ...period, now: Date.now(), categories: settings.kbCategories });
      return { ok: true, digest, markdown: renderDigestMarkdown(digest), filename: digestFilename(digest) };
    }
    case 'QUEUE_LIST':
      return { jobs: [] };
    case 'LOGS_GET':
      return { logs: [] };
    default:
      return { ok: false, error: `Not available in the mock (${msg.type}).` };
  }
}

type StorageListener = (changes: Record<string, { newValue: unknown }>, area: string) => void;
const storageListeners = new Set<StorageListener>();

function area(name: string, data: Record<string, unknown> = {}) {
  return {
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      if (keys == null) return { ...data };
      const defaults = typeof keys === 'object' && !Array.isArray(keys) ? keys : {};
      const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return { ...defaults, ...Object.fromEntries(names.filter((k) => k in data).map((k) => [k, data[k]])) };
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data, items);
      const changes = Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, { newValue }]));
      for (const listener of storageListeners) listener(changes, name);
    },
    async remove(keys: string | string[]) {
      for (const key of [keys].flat()) delete data[key];
    },
    onChanged: event(),
  };
}

const answer = (value: unknown, cb?: (value: unknown) => void) => {
  if (cb) setTimeout(() => cb(value));
  return Promise.resolve(value);
};

const mock = {
  runtime: {
    id: 'chaptermind-mock',
    lastError: undefined,
    getURL: (path: string) => `/${path}`,
    getManifest: () => ({ version: 'mock' }),
    reload: () => location.reload(),
    sendMessage: (msg: RuntimeMessage, cb?: (value: unknown) => void) => answer(reply(msg), cb),
    onMessage: event(),
  },
  tabs: {
    query: (_query: unknown, cb?: (value: unknown) => void) => answer(scenario === 'empty' ? [] : [tab], cb),
    sendMessage: (_id: number, msg: RuntimeMessage, cb?: (value: unknown) => void) =>
      answer(msg.type === 'GET_ACTIVE_VIDEO_STATE' ? { state } : { ok: true }, cb),
    connect: () => ({ onMessage: event(), onDisconnect: event(), postMessage() {}, disconnect() {} }),
    update: async () => tab,
    create: async () => tab,
    onActivated: event(),
    onCreated: event(),
    onRemoved: event(),
    onUpdated: event(),
  },
  windows: { update: async () => ({}), onFocusChanged: event() },
  storage: {
    local: area('local', { [AI_COST_KEY]: costs }),
    session: area('session'),
    onChanged: { ...event(), addListener: (listener: StorageListener) => storageListeners.add(listener) },
  },
  permissions: {
    contains: async () => true,
    request: async () => false,
    onAdded: event(),
    onRemoved: event(),
  },
};

// Browsers may define a partial, read-only `chrome`; replace it for this page only.
Object.defineProperty(globalThis, 'chrome', { value: mock, configurable: true });
