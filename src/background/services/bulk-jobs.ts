/**
 * The bulk Library jobs that run through the persisted job runner (roadmap #23):
 * search indexing of the whole Library, Cloudflare sync push, AI auto-tag and AI auto-categorize.
 * Each executor freezes its item list (video ids) when planned and re-reads every entry when its
 * batch runs, so an entry trashed or edited mid-job is handled with its current state.
 */

import type { ExtensionSettings, KnowledgeEntry } from '../../shared/types';
import { fenceUntrusted, UNTRUSTED_DATA_NOTICE } from '../../shared/prompts';
import { editVideo, getActiveEntries, getAllEntries, getEntry, normalizeCategoryPath, normalizeTag } from '../../shared/kb-storage';
import { indexEntryToRag, pushCloudSyncBatch } from '../../shared/rag-client';
import { JobFatalError, type JobFailedItem, type JobKind, type JobView } from '../../shared/job-store';
import { addActivityLog } from './logs';
import { WorkerInferenceBlocked } from '../../shared/kb-rag-sync';
import { workerInferenceFetch } from './worker-inference';
import { loadSettings } from './settings-store';
import { runAi } from './ai';
import { maybeAutoPushGithub } from './github';
import { ragAuthFrom, saveEntry } from './kb-sync';
import {
  chromeJobRunnerDeps,
  createJobRunner,
  jobOutcomeError,
  type JobBatchOutcome,
  type JobExecutor,
} from './job-runner';

const RAG_NOT_CONFIGURED = 'Configure a RAG Endpoint URL in Settings → Semantic RAG first.';
const CLOUD_NOT_CONFIGURED = 'Configure your Cloudflare Sync + RAG URL in Settings first.';
const SERVER_CHANGED =
  'The search server in Settings changed after this job started, so it was stopped. Start it again to use the new server.';

export function endpointOrigin(url: string): string {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return '';
  }
}

/** The job only ever talks to the origin it was started for. */
async function settingsForOrigin(origin: string | undefined): Promise<ExtensionSettings> {
  const settings = await loadSettings();
  const current = endpointOrigin(settings.ragEndpointUrl);
  if (!current || current !== origin) throw new JobFatalError(SERVER_CHANGED);
  return settings;
}

function isPermissionError(err: unknown): boolean {
  return err instanceof Error && err.name === 'RagPermissionError';
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cloudProfile(settings: ExtensionSettings): Record<string, unknown> {
  return {
    topicsIgnore: settings.topicsIgnore,
    topicsCare: settings.topicsCare,
    topicsAllow: settings.topicsAllow,
    kbCategories: settings.kbCategories,
    kbCategoryMeta: settings.kbCategoryMeta,
  };
}

async function activeEntriesFor(ids: string[]): Promise<KnowledgeEntry[]> {
  const out: KnowledgeEntry[] = [];
  for (const id of ids) {
    const e = await getEntry(id);
    if (e && !e.trashedAt) out.push(e);
  }
  return out;
}

// A batch can spend minutes in inference. Re-read inside the per-video
// lock and discard suggestions whose input or target changed meanwhile.
async function commitSuggestion(
  source: KnowledgeEntry,
  fields: Pick<KnowledgeEntry, 'category'> | Pick<KnowledgeEntry, 'tags' | 'tagsOrigin'>,
  settings: ExtensionSettings,
  signal: AbortSignal
): Promise<boolean> {
  return editVideo(source.videoId, async () => {
    const current = await getEntry(source.videoId);
    if (signal.aborted || !current || current.trashedAt || current.savedAt !== source.savedAt ||
        current.spaceId !== source.spaceId || current.title !== source.title ||
        current.channelName !== source.channelName || current.tldr !== source.tldr ||
        current.category !== source.category || current.tagsOrigin !== source.tagsOrigin ||
        JSON.stringify(current.tags) !== JSON.stringify(source.tags)) return false;
    await saveEntry({ ...current, ...fields, updatedAt: Date.now() }, settings);
    return true;
  });
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const NO_JSON = 'The AI reply had no usable JSON for this batch.';

export const NO_AI_ENGINE_FOR_JOB = 'Add an API key (or a local Custom endpoint) in Settings → AI engine first.';

/** True when runAi can be called: a key for the provider, or a Custom (local) endpoint. */
export function hasAiEngineForJob(
  settings: Pick<ExtensionSettings, 'apiProvider' | 'apiKey' | 'providerKeys' | 'customBaseUrl'>
): boolean {
  if (settings.apiProvider === 'custom') return Boolean(settings.customBaseUrl?.trim());
  return Boolean(settings.apiKey?.trim() || settings.providerKeys?.[settings.apiProvider]?.trim());
}

/**
 * Without an AI engine every batch would fail with the same "no API key" error and the job would
 * still end as "done"; stop it instead so it ends as Failed with one clear reason.
 */
function requireAiEngine(settings: ExtensionSettings): void {
  if (!hasAiEngineForJob(settings)) throw new JobFatalError(NO_AI_ENGINE_FOR_JOB);
}

function requireWorkerInference(settings: ExtensionSettings): void {
  if (settings.aiLocalOnly) throw new JobFatalError(new WorkerInferenceBlocked().message);
}

export const ragIndexAllExecutor: JobExecutor = {
  kind: 'rag-index-all',
  label: 'Search indexing',
  batchSize: 1,
  async plan() {
    const settings = await loadSettings();
    requireWorkerInference(settings);
    if (!settings.ragEndpointUrl.trim()) throw new Error(RAG_NOT_CONFIGURED);
    const origin = endpointOrigin(settings.ragEndpointUrl);
    if (!origin) throw new Error(RAG_NOT_CONFIGURED);
    const items = getActiveEntries(await getAllEntries()).map((e) => e.videoId);
    return { items, origin };
  },
  async runBatch({ job, items }): Promise<JobBatchOutcome> {
    const settings = await settingsForOrigin(job.origin);
    requireWorkerInference(settings);
    const stats = { indexed: 0, skipped: 0, totalChunks: 0, missing: 0 };
    const failed: JobFailedItem[] = [];
    for (const id of items) {
      const entry = await getEntry(id);
      if (!entry || entry.trashedAt) {
        stats.missing += 1;
        continue;
      }
      try {
        const res = await indexEntryToRag(settings.ragEndpointUrl, ragAuthFrom(settings), entry, workerInferenceFetch);
        if (res.skipped) stats.skipped += 1;
        else stats.indexed += 1;
        stats.totalChunks += res.chunkCount;
      } catch (err) {
        if (err instanceof WorkerInferenceBlocked || isPermissionError(err)) throw new JobFatalError(errMessage(err));
        failed.push({ id, error: errMessage(err) });
      }
    }
    return { failed, stats };
  },
  onSettled(job) {
    if (job.state !== 'done') return;
    const s = job.stats;
    addActivityLog(
      'ai',
      job.failedCount > 0 ? 'warn' : 'success',
      `RAG indexed ${s.indexed ?? 0} video(s) (${s.skipped ?? 0} unchanged, ${s.totalChunks ?? 0} chunks${job.failedCount ? `, ${job.failedCount} failed` : ''})`
    );
  },
};

export const cloudSyncPushExecutor: JobExecutor = {
  kind: 'cloud-sync-push',
  label: 'Cloud Sync push',
  // 3 videos per request keeps each request under the Workers subrequest limit (as pushCloudSync).
  batchSize: 3,
  async plan() {
    const settings = await loadSettings();
    requireWorkerInference(settings);
    if (!settings.ragEndpointUrl.trim()) throw new Error(CLOUD_NOT_CONFIGURED);
    const origin = endpointOrigin(settings.ragEndpointUrl);
    if (!origin) throw new Error(CLOUD_NOT_CONFIGURED);
    // Trashed entries are pushed too, so the server learns about the trash.
    const items = (await getAllEntries()).map((e) => e.videoId);
    return { items, origin };
  },
  async runBatch({ job, items }): Promise<JobBatchOutcome> {
    const settings = await settingsForOrigin(job.origin);
    requireWorkerInference(settings);
    const entries: KnowledgeEntry[] = [];
    for (const id of items) {
      const e = await getEntry(id);
      if (e) entries.push(e);
    }
    if (entries.length === 0) return { stats: { missing: items.length } };
    try {
      const part = await pushCloudSyncBatch(settings.ragEndpointUrl, ragAuthFrom(settings), entries, {}, workerInferenceFetch);
      return {
        stats: {
          syncedCount: part.syncedCount ?? 0,
          skippedCount: part.skippedCount ?? 0,
          indexedCount: part.indexedCount ?? 0,
          missing: items.length - entries.length,
        },
      };
    } catch (err) {
      if (err instanceof WorkerInferenceBlocked || isPermissionError(err)) throw new JobFatalError(errMessage(err));
      throw err;
    }
  },
  /** The profile and the GitHub backup request go with the final request, once all entries are in. */
  async finalize({ job }) {
    const settings = await settingsForOrigin(job.origin);
    requireWorkerInference(settings);
    const part = await pushCloudSyncBatch(settings.ragEndpointUrl, ragAuthFrom(settings), [], {
      profile: cloudProfile(settings),
      backupToGithub: true,
    }, workerInferenceFetch);
    return {
      stats: {
        syncedCount: part.syncedCount ?? 0,
        skippedCount: part.skippedCount ?? 0,
        indexedCount: part.indexedCount ?? 0,
        githubBackupQueued: part.githubBackupQueued ? 1 : 0,
      },
    };
  },
  onSettled(job) {
    if (job.state !== 'done') return;
    const s = job.stats;
    addActivityLog(
      'github',
      job.failedCount > 0 ? 'warn' : 'success',
      `CF Cloud Push: ${s.syncedCount ?? 0} synced, ${s.skippedCount ?? 0} unchanged, ${s.indexedCount ?? 0} RAG-indexed${s.githubBackupQueued ? ' (+ GitHub backup)' : ''}${job.failedCount ? `, ${job.failedCount} failed` : ''}`
    );
  },
};

export const AUTO_AI_BATCH_SIZE = 20;

export const autoTagAllExecutor: JobExecutor = {
  kind: 'kb-auto-tag-all',
  label: 'Auto-tagging',
  batchSize: AUTO_AI_BATCH_SIZE,
  async plan() {
    const active = getActiveEntries(await getAllEntries());
    // Existing tag vocabulary, so the AI normalizes and merges duplicates cleanly.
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
    return { items: active.map((e) => e.videoId), params: { topExistingTags } };
  },
  async runBatch({ job, items, signal }): Promise<JobBatchOutcome> {
    const settings = await loadSettings();
    requireAiEngine(settings);
    const batch = await activeEntriesFor(items);
    if (batch.length === 0) return { stats: { missing: items.length } };
    const topExistingTags = Array.isArray(job.params.topExistingTags)
      ? (job.params.topExistingTags as unknown[]).map(String)
      : [];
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

    const { text: raw } = await runAi(settings, prompt, true, 'any', signal);
    const parsed = parseJsonObject(raw);
    if (!parsed) return { failed: items.map((id) => ({ id, error: NO_JSON })) };
    const tagMap = (parsed.tags && typeof parsed.tags === 'object' ? parsed.tags : parsed) as Record<string, unknown>;
    let updated = 0;
    for (const entry of batch) {
      if (signal.aborted) break;
      const rawTags = tagMap?.[entry.videoId];
      if (!Array.isArray(rawTags)) continue;
      const cleanTags = Array.from(new Set(rawTags.map((t) => normalizeTag(String(t))).filter(Boolean))).slice(0, 8);
      if (cleanTags.length === 0) continue;
      const prevKey = [...(entry.tags ?? [])].sort().join(',');
      const nextKey = [...cleanTags].sort().join(',');
      if (prevKey === nextKey) continue;
      if (await commitSuggestion(entry, { tags: cleanTags, tagsOrigin: 'analysis' }, settings, signal)) updated += 1;
    }
    return { stats: { updated, missing: items.length - batch.length } };
  },
  async onSettled(job) {
    const updated = job.stats.updated ?? 0;
    if (updated <= 0) return;
    if (job.state === 'done') {
      addActivityLog('ai', 'success', `Auto-tagged & cleaned ${updated}/${job.total} Library video(s)`);
    }
    void maybeAutoPushGithub(await loadSettings()).catch(() => {});
  },
};

function allowedCategories(settings: ExtensionSettings): string[] {
  return (settings.kbCategories ?? []).map((c) => normalizeCategoryPath(c)).filter(Boolean);
}

const NO_CATEGORIES = 'Add at least one category in Settings before auto-categorizing.';

export const autoCategorizeAllExecutor: JobExecutor = {
  kind: 'kb-auto-categorize-all',
  label: 'Auto-categorizing',
  batchSize: AUTO_AI_BATCH_SIZE,
  async plan(params) {
    const settings = await loadSettings();
    if (allowedCategories(settings).length === 0) throw new Error(NO_CATEGORIES);
    const onlyUncategorized = params.onlyUncategorized !== false;
    const active = getActiveEntries(await getAllEntries());
    const candidates = onlyUncategorized ? active.filter((e) => !e.category) : active;
    return { items: candidates.map((e) => e.videoId), params: { onlyUncategorized } };
  },
  async runBatch({ job, items, signal }): Promise<JobBatchOutcome> {
    const settings = await loadSettings();
    const categories = allowedCategories(settings);
    if (categories.length === 0) throw new JobFatalError(NO_CATEGORIES);
    requireAiEngine(settings);
    const onlyUncategorized = job.params.onlyUncategorized !== false;
    // Skip entries categorized by hand since the job was planned.
    const batch = (await activeEntriesFor(items)).filter((e) => !onlyUncategorized || !e.category);
    if (batch.length === 0) return { stats: { missing: items.length } };
    const categoryMap = new Map(categories.map((c) => [c.toLowerCase(), c]));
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

    const { text: raw } = await runAi(settings, prompt, true, 'any', signal);
    const parsed = parseJsonObject(raw);
    if (!parsed) return { failed: items.map((id) => ({ id, error: NO_JSON })) };
    const assignments = (
      parsed.assignments && typeof parsed.assignments === 'object' ? parsed.assignments : parsed
    ) as Record<string, unknown>;
    let categorized = 0;
    for (const entry of batch) {
      if (signal.aborted) break;
      const rawCat = assignments?.[entry.videoId];
      if (typeof rawCat !== 'string' || !rawCat.trim()) continue;
      const norm = normalizeCategoryPath(rawCat);
      const matched = categoryMap.get(norm.toLowerCase()) ?? norm;
      if (!matched || matched === entry.category) continue;
      if (await commitSuggestion(entry, { category: matched }, settings, signal)) categorized += 1;
    }
    return { stats: { categorized, missing: items.length - batch.length } };
  },
  async onSettled(job) {
    const categorized = job.stats.categorized ?? 0;
    if (categorized <= 0) return;
    if (job.state === 'done') {
      addActivityLog('ai', 'success', `Auto-categorized ${categorized}/${job.total} Library video(s)`);
    }
    void maybeAutoPushGithub(await loadSettings()).catch(() => {});
  },
};

export const bulkJobExecutors: readonly JobExecutor[] = [
  ragIndexAllExecutor,
  cloudSyncPushExecutor,
  autoTagAllExecutor,
  autoCategorizeAllExecutor,
];

/** The service worker's runner. Resumed on worker start and on the JOBS_ALARM tick (index.ts). */
export const jobRunner = createJobRunner(chromeJobRunnerDeps(bulkJobExecutors));

/**
 * For the original awaitable messages (RAG_INDEX_ALL, CLOUD_SYNC_PUSH, KB_AUTO_TAG_ALL,
 * KB_AUTO_CATEGORIZE_ALL): run the job through the runner and resolve when it has finished.
 * Rejects when the job fails, is cancelled, or one of its kind is already running.
 */
export async function runJobAndWait(kind: JobKind, params: Record<string, unknown> = {}): Promise<JobView> {
  const started = await jobRunner.start(kind, params);
  if (!started.ok) throw new Error(started.error);
  const job = await jobRunner.wait(started.jobId);
  if (!job) throw new Error('The job record was removed before it finished.');
  if (job.state !== 'done') throw jobOutcomeError(job);
  return job;
}
