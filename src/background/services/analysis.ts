/** The analysis pipeline: entry build from an AI reply, analyzeAndSave, push to YouTube tabs. */

import type {
  Chapter,
  ExtensionSettings,
  HeatmapPeak,
  KnowledgeEntry,
  SponsorSegment,
  TranscriptCue,
  VideoMetadata,
  LogScope,
} from '../../shared/types';
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTranscriptForPrompt } from '../../shared/transcript';
import { buildVideoAnalysisPrompt, parseAiAnalysisResponse } from '../../shared/prompts';
import { formatHeatmapForPrompt } from '../../shared/heatmap';
import { editVideo, getEntry, normalizeCategoryPath } from '../../shared/kb-storage';
import { getActiveSpaceId, loadSpaces, type Space } from '../../shared/spaces';
import { addActivityLog } from './logs';
import { isStrictValidAnalysisJson, runAi } from './ai';
import { maybeAutoPushGithub } from './github';
import { saveAnalysisUpdate } from './kb-sync';
import { versionForEntry } from './entry-version';
import { throwIfCancelled } from './jobs';

export function buildKnowledgeEntryFromAnalysis(
  meta: VideoMetadata,
  cleanedTranscript: TranscriptCue[],
  sponsorBlockCount: number,
  sponsorTimeStrippedSec: number,
  rawText: string,
  aiProviderUsed: string,
  allowedCategories?: string[],
  allowedSpaces?: Space[],
  fallbackSpaceId?: string
): KnowledgeEntry {
  const parsed = parseAiAnalysisResponse(rawText, meta.durationSec, allowedCategories, allowedSpaces);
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

  const resolvedSpaceId = parsed.spaceId ?? fallbackSpaceId;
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
    ...(resolvedSpaceId ? { spaceId: resolvedSpaceId } : {}),
    ...(parsed.knowledgeCards?.length ? { knowledgeCards: parsed.knowledgeCards } : {}),
  };
}

export interface AnalyzeInput {
  meta: VideoMetadata;
  transcript: TranscriptCue[];
  youtubeChapters: Chapter[];
  sponsorSegments: SponsorSegment[];
  heatmapPeaks?: HeatmapPeak[];
}

export interface AnalysisReplyInput {
  meta: VideoMetadata;
  /** The transcript the prompt was built from (after any sponsor strip). */
  cleanedCues: TranscriptCue[];
  sponsorBlockCount: number;
  sponsorTimeStrippedSec: number;
  rawReply: string;
  /** Who answered, e.g. "openai:gpt-4.1-mini" or "subscription:chatgpt". */
  label: string;
  spaces?: Space[];
  activeSpaceId?: string;
}

const changedTarget = 'The Library entry changed or was removed. Reopen the video and try again.';

// updatedAt also moves on a viewer edit. Pin the saved record and the analysis
// being replaced instead, including restores that kept the same savedAt.
function analysisSource(entry: KnowledgeEntry | null | undefined): string | null {
  if (!entry) return null;
  if (entry.trashedAt) throw new Error(changedTarget);
  return JSON.stringify([entry.videoId, entry.savedAt, entry.url, entry.title, entry.channelName,
    entry.channelUrl, entry.durationSec, entry.aiProviderUsed, entry.tldr, entry.chapters, entry.entities,
    entry.cleanedTranscript, entry.sponsorBlockCount, entry.sponsorTimeStrippedSec, entry.aiSponsors]);
}

async function sourceDigest(version: string, source: string | null): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([version, source])));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

export async function captureAnalysisTarget(videoId: string): Promise<string> {
  return editVideo(videoId, async () => {
    const source = analysisSource(await getEntry(videoId));
    const version = await versionForEntry(videoId);
    return (source === null ? 'new.' : 'saved.') + await sourceDigest(version, source);
  });
}

export interface SaveAnalysisOptions {
  /** Captured when the request starts. Legacy unversioned replies must be retried. */
  analysisTarget?: string | null;
  logScope: LogScope;
  startedAt?: number;
  /** Cancelled jobs stop here, before anything is saved. */
  signal?: AbortSignal;
  /** Panel broadcast after the save (the bridge path has its own). Default ANALYSIS_COMPLETED. */
  completedMessage?: 'ANALYSIS_COMPLETED' | 'BRIDGE_ANALYSIS_READY';
  /** YouTube tab to update first (the tab the analysis was started from). */
  preferredTabId?: number;
}

/**
 * The one way an analysis reply becomes a Library entry, for every source (API, queue, pasted
 * manual reply, subscription bridge): strict validation -> entry build -> aiFallbackSponsorDetection
 * -> save -> notify -> auto-push. Throws, and saves nothing, when the reply is not an analysis.
 */
export async function saveValidatedAnalysis(
  settings: ExtensionSettings,
  input: AnalysisReplyInput,
  opts: SaveAnalysisOptions
): Promise<KnowledgeEntry> {
  throwIfCancelled(opts.signal);
  const entry = buildValidatedEntry(settings, input);
  return persistAnalyzedEntry(settings, entry, opts);
}

/** Strict validation -> entry build -> aiFallbackSponsorDetection. No side effects. Throws on a non-analysis reply. */
export function buildValidatedEntry(settings: ExtensionSettings, input: AnalysisReplyInput): KnowledgeEntry {
  if (!isStrictValidAnalysisJson(input.rawReply)) {
    throw new Error(
      `AI reply from ${input.label} failed strict analysis validation (no chapters or summary) — nothing saved.`
    );
  }
  const entry = buildKnowledgeEntryFromAnalysis(
    input.meta,
    input.cleanedCues,
    input.sponsorBlockCount,
    input.sponsorTimeStrippedSec,
    input.rawReply,
    input.label,
    settings.kbCategories,
    input.spaces,
    input.activeSpaceId
  );
  if (!settings.aiFallbackSponsorDetection) {
    entry.aiSponsors = [];
  }
  return entry;
}

// Unmarked legacy cards may be manual edits, even when their ID looks generated.
// Keep them and separately extracted cards ahead of generated suggestions on ID or capacity conflicts.
function mergeAnalysis(entry: KnowledgeEntry, current?: KnowledgeEntry): KnowledgeEntry {
  const kept = (current?.knowledgeCards ?? []).filter(card => card.origin !== 'analysis');
  const ids = new Set(kept.map(card => card.id));
  for (const card of entry.knowledgeCards ?? []) {
    if (kept.length >= 40) break;
    if (ids.has(card.id)) continue;
    ids.add(card.id);
    kept.push({ ...card, origin: 'analysis' });
  }
  // Legacy clips and ordinary model takeaways shared the same shape. Keep ambiguous
  // rows and apply SAVE_CLIP_HIGHLIGHT's three-second tolerance to incoming suggestions.
  const highlights = (current?.keyTakeaways ?? []).filter(t => t.origin !== 'analysis');
  const suggestions = entry.keyTakeaways
    .filter(t => !highlights.some(h => h.text === t.text && Math.abs(h.timestampSec - t.timestampSec) <= 3))
    .map(t => ({ ...t, origin: 'analysis' as const }));
  const keepTags = current && (current.tagsOrigin === 'viewer' ||
    (!current.tagsOrigin && current.tags?.length));
  const refreshed: KnowledgeEntry = {
    ...entry,
    knowledgeCards: kept.length ? kept : undefined,
    keyTakeaways: [...highlights, ...suggestions],
    tags: keepTags ? current.tags : entry.tags,
    tagsOrigin: keepTags ? current.tagsOrigin : 'analysis',
  };
  if (!current) return refreshed;
  return {
    ...refreshed,
    savedAt: current.savedAt ?? entry.savedAt,
    updatedAt: Math.max(Date.now(), (current.updatedAt ?? 0) + 1),
    category: current.category,
    spaceId: current.spaceId,
    trashedAt: current.trashedAt,
    watchStatus: current.watchStatus,
    watchedSec: current.watchedSec,
    watchedPercent: current.watchedPercent,
    stance: current.stance,
    myTake: current.myTake,
    frameArtifacts: current.frameArtifacts,
  };
}

/** Publish exactly the snapshot committed by the Library transaction. */
export async function persistAnalyzedEntry(
  settings: ExtensionSettings,
  built: KnowledgeEntry,
  opts: SaveAnalysisOptions
): Promise<KnowledgeEntry> {
  const startedAt = opts.startedAt ?? Date.now();
  const entry = await editVideo(built.videoId, async () => {
    const prior = await getEntry(built.videoId);
    const source = analysisSource(prior);
    if (opts.analysisTarget !== undefined) {
      const version = await versionForEntry(built.videoId);
      const first = opts.analysisTarget?.startsWith('new.');
      // A viewer may save a clip or frame during a first analysis.
      const partial = prior?.aiProviderUsed === 'clip-highlight' || prior?.aiProviderUsed === 'frame-artifact';
      if (first && prior && !partial) throw new Error(changedTarget);
      const target = (first ? 'new.' : 'saved.') + await sourceDigest(version, first ? null : source);
      if (opts.analysisTarget !== target) throw new Error(changedTarget);
    }
    return saveAnalysisUpdate(built.videoId, current => {
      throwIfCancelled(opts.signal);
      if (analysisSource(current) !== source) throw new Error(changedTarget);
      return mergeAnalysis(built, current);
    }, settings);
  });
  await pushAnalysisToYouTubeTabs(entry, opts.preferredTabId);
  chrome.runtime
    .sendMessage({ type: opts.completedMessage ?? 'ANALYSIS_COMPLETED', entry })
    .catch(() => {});
  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  addActivityLog(
    opts.logScope,
    'success',
    `Saved ${entry.chapters.length} ch, ${entry.entities.length} ent in ${elapsedSec}s`,
    entry.videoId
  );
  // maybeAutoPushGithub never rejects; it logs its own failures.
  void maybeAutoPushGithub(settings);
  return entry;
}

/**
 * #18 (A-2, K15): the one analysis pipeline for the API path and the headless queue:
 * sponsor strip (per settings) -> prompt -> AI call with the strict 'analysis' schema ->
 * saveValidatedAnalysis. Throws on any failure, and on cancel (signal) before saving.
 */
export async function analyzeAndSave(
  settings: ExtensionSettings,
  input: AnalyzeInput,
  opts: SaveAnalysisOptions
): Promise<KnowledgeEntry> {
  const startedAt = opts.startedAt ?? Date.now();
  const analysisTarget = opts.analysisTarget === undefined
    ? await captureAnalysisTarget(input.meta.videoId) : opts.analysisTarget;
  const reply = await requestAnalysisReply(settings, input, opts.signal);
  return saveValidatedAnalysis(settings, reply, { ...opts, startedAt, analysisTarget });
}

/**
 * The same strict pipeline without touching the Library (Try without saving):
 * sponsor strip -> prompt -> AI call -> strict validation -> entry build.
 */
export async function buildAnalyzedEntry(
  settings: ExtensionSettings,
  input: AnalyzeInput,
  signal?: AbortSignal
): Promise<KnowledgeEntry> {
  const entry = buildValidatedEntry(settings, await requestAnalysisReply(settings, input, signal));
  return mergeAnalysis(entry); // Session previews carry the same provenance as a first save.
}

/** Sponsor strip (per settings) -> prompt -> AI call with the strict 'analysis' schema. */
async function requestAnalysisReply(
  settings: ExtensionSettings,
  input: AnalyzeInput,
  signal?: AbortSignal
): Promise<AnalysisReplyInput> {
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
  const heatmapSummary = formatHeatmapForPrompt(input.heatmapPeaks, stripped.cleanedCues);
  const [spaces, activeSpaceId] = await Promise.all([
    loadSpaces().catch(() => [] as Space[]),
    getActiveSpaceId().catch(() => 'dev'),
  ]);
  const prompt = buildVideoAnalysisPrompt(
    input.meta,
    formatted.text,
    input.youtubeChapters,
    sbCount,
    {
      topicsCare: settings.topicsCare,
      topicsIgnore: settings.topicsIgnore,
      categories: settings.kbCategories,
      spaces,
      activeSpaceId,
    },
    heatmapSummary || undefined
  );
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

  throwIfCancelled(signal);
  const { text: rawReply, label } = await runAi(settings, prompt, true, 'analysis', signal, 'chapters');
  // runAi validates OpenRouter replies; buildValidatedEntry validates every provider the same way.
  return {
    meta: input.meta,
    cleanedCues: stripped.cleanedCues,
    sponsorBlockCount: sbCount,
    sponsorTimeStrippedSec: stripped.removedDurationSec,
    rawReply,
    label,
    spaces,
    activeSpaceId,
  };
}

export async function pushAnalysisToYouTubeTabs(entry: KnowledgeEntry, preferredTabId?: number) {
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
