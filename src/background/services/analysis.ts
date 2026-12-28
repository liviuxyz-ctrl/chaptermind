/** The analysis pipeline: entry build from an AI reply, analyzeAndSave, push to YouTube tabs. */

import type {
  Chapter,
  ExtensionSettings,
  HeatmapPeak,
  KnowledgeEntry,
  SponsorBlockRange,
  SponsorSegment,
  TranscriptCue,
  VideoMetadata,
  LogScope,
} from '../../shared/types';
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { isReviewedRange, respectExclusions, sameRanges } from '../../shared/deep-scan';
import { formatTranscriptForPrompt } from '../../shared/transcript';
import { buildVideoAnalysisPrompt, parseAiAnalysisResponse } from '../../shared/prompts';
import { formatHeatmapForPrompt } from '../../shared/heatmap';
import { savedHeatmap } from '../../shared/saved-heatmap';
import { projectSponsorBlockRanges, retainSponsorBlockRanges, validSponsorBlockRanges } from '../../shared/saved-sponsor-ranges';
import { getSponsorCache } from '../state';
import { getEntry, normalizeCategoryPath } from '../../shared/kb-storage';
import { getActiveSpaceId, loadSpaces, type Space } from '../../shared/spaces';
import { addActivityLog } from './logs';
import { recordAnalysisRuns, type AnalysisRun } from '../../shared/ai-cost';
import { isStrictValidAnalysisJson, runAi } from './ai';
import { maybeAutoPushGithub } from './github';
import { saveEntry } from './kb-sync';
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
    keyTakeaways: parsed.keyTakeaways.map(item => ({ ...item, source: 'analysis' as const })),
    entities: parsed.entities,
    tags: parsed.tags,
    cleanedTranscript,
    ...(resolvedSpaceId ? { spaceId: resolvedSpaceId } : {}),
    ...(parsed.knowledgeCards?.length
      ? { knowledgeCards: parsed.knowledgeCards.map(card => ({ ...card, source: 'analysis' as const })) } : {}),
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
  /** Existing SponsorBlock evidence from this video, separate from the model's reply. */
  sponsorBlockRanges?: SponsorBlockRange[];
  /** Sourced from the current video, never from the generated answer. */
  heatmapPeaks?: HeatmapPeak[];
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

export interface SaveAnalysisOptions {
  logScope: LogScope;
  startedAt?: number;
  /** Do not re-create a video purged while the provider was working. */
  startedWithEntry?: boolean;
  /** Detect a later Keep, exclusion or restore without overwriting it with the chapter reply. */
  initialRanges?: SponsorSegment[];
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
  await persistAnalyzedEntry(settings, entry, opts);
  return entry;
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
  const peaks = savedHeatmap(input.heatmapPeaks, entry.durationSec);
  if (peaks) entry.heatmapPeaks = peaks;
  if (validSponsorBlockRanges(input.sponsorBlockRanges, entry.durationSec))
    entry.sponsorBlockRanges = input.sponsorBlockRanges;
  if (!settings.aiFallbackSponsorDetection) {
    entry.aiSponsors = [];
  }
  return entry;
}

/** Refresh generated content without losing work done in the Library or on a phone. */
export function retainViewerData(entry: KnowledgeEntry, existing: KnowledgeEntry, initialRanges?: SponsorSegment[]): void {
  if (entry.videoId !== existing.videoId) throw new Error('Cannot combine different videos.');
  if (existing.trashedAt) throw new Error('Restore this video from Trash before re-analyzing it.');
  if (!entry.title?.trim() || entry.title === entry.videoId || entry.title === 'Saved YouTube video') {
    entry.title = existing.title || entry.title;
  }
  entry.channelName ||= existing.channelName;
  entry.channelUrl ||= existing.channelUrl;
  if (!entry.durationSec) entry.durationSec = existing.durationSec;
  // A queue or reanalysis may have no live page. Retain the previous measurement
  // only for the same cut, allowing one second for duration rounding.
  if (!entry.heatmapPeaks && Math.abs(entry.durationSec - existing.durationSec) <= 1) {
    const saved = savedHeatmap(existing.heatmapPeaks, entry.durationSec);
    if (saved) entry.heatmapPeaks = saved;
  }
  const ranges = retainSponsorBlockRanges(entry, existing).sponsorBlockRanges;
  if (ranges) entry.sponsorBlockRanges = ranges;
  const previous = existing.aiSponsors ?? [];
  // Only reuse skip timings on the same cut. A phone may have explicitly cleared
  // every range while the provider was working, so [] is a meaningful decision.
  if (!existing.durationSec || Math.abs(entry.durationSec - existing.durationSec) <= 1) {
    if (previous.some(isReviewedRange) || (initialRanges && !sameRanges(previous, initialRanges))) {
      entry.aiSponsors = previous;
    } else if (previous.some(row => row.disabled)) {
      entry.aiSponsors = respectExclusions(entry.aiSponsors, previous);
    }
  }
  entry.savedAt = existing.savedAt ?? entry.savedAt;
  entry.updatedAt = Math.max(entry.updatedAt, (existing.updatedAt ?? 0) + 1);
  if (existing.phoneAnalysis) entry.phoneAnalysis = existing.phoneAnalysis;
  // Retain the complete phone selection separately, even if the new transcript is shorter or
  // a different language. Never attach a translation to a different cue at the same second.
  if (!entry.cleanedTranscript.length && existing.cleanedTranscript?.length) entry.cleanedTranscript = existing.cleanedTranscript;
  const translations = new Map<string, string>();
  for (const lines of [existing.cleanedTranscript ?? [], existing.phoneAnalysis?.lines ?? []]) {
    for (const cue of lines) if (cue.translation) translations.set(JSON.stringify([cue.startSec, cue.text]), cue.translation);
  }
  if (translations.size) entry.cleanedTranscript = entry.cleanedTranscript.map(cue => {
    const translation = translations.get(JSON.stringify([cue.startSec, cue.text]));
    return translation && !cue.translation ? { ...cue, translation } : cue;
  });
  if (existing.frameArtifacts?.length) entry.frameArtifacts = existing.frameArtifacts;
  if (existing.stance) entry.stance = existing.stance;
  if (existing.myTake) entry.myTake = existing.myTake;
  if (existing.spaceId) entry.spaceId = existing.spaceId;
  if (existing.category) entry.category = existing.category;
  if (existing.watchStatus) entry.watchStatus = existing.watchStatus;
  if (existing.watchedSec != null) entry.watchedSec = existing.watchedSec;
  if (existing.watchedPercent != null) entry.watchedPercent = existing.watchedPercent;
  entry.tags = [...new Set([...(existing.tags ?? []), ...entry.tags])];
  // Older saves did not distinguish bookmarks from generated takeaways. Keep unmarked text.
  const kept = (existing.keyTakeaways ?? []).filter(item => item.source !== 'analysis');
  const seen = new Set(kept.map(item => JSON.stringify([item.timestampSec, item.text])));
  for (const item of entry.keyTakeaways) {
    const key = JSON.stringify([item.timestampSec, item.text]);
    if (seen.has(key)) continue;
    kept.push(item);
    seen.add(key);
  }
  entry.keyTakeaways = kept;
  const cards = (existing.knowledgeCards ?? []).filter(card => card.source !== 'analysis');
  if (cards.length) {
    const ids = new Set(cards.map(card => card.id));
    entry.knowledgeCards = [...cards, ...(entry.knowledgeCards ?? []).filter(card => !ids.has(card.id))];
  }
}

/** The normal save path: Library save (+ index outbox), push to YouTube tabs, broadcast, log, GitHub auto-push. */
export async function persistAnalyzedEntry(
  settings: ExtensionSettings,
  entry: KnowledgeEntry,
  opts: SaveAnalysisOptions
): Promise<void> {
  const startedAt = opts.startedAt ?? Date.now();
  // A read failure, concurrent edit or purge must stop the write before any success notification.
  const original = await getEntry(entry.videoId);
  if (!original && opts.startedWithEntry) throw new Error('This video was deleted during analysis. Nothing was saved.');
  if (original) retainViewerData(entry, original, opts.initialRanges);
  throwIfCancelled(opts.signal);
  await saveEntry(entry, settings, original ?? null);
  const handoff = opts.completedMessage === 'BRIDGE_ANALYSIS_READY' ? opts.signal : undefined;
  throwIfCancelled(handoff);
  await pushAnalysisToYouTubeTabs(entry, opts.preferredTabId, handoff);
  throwIfCancelled(handoff);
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
}

/**
 * #18 (A-2, K15): the one analysis pipeline for the API path and the headless queue:
 * sponsor strip (per settings) -> prompt -> AI call with the strict 'analysis' schema ->
 * saveValidatedAnalysis. Throws on any failure, and on cancel (signal) before saving.
 */
export async function analyzeAndSave(
  settings: ExtensionSettings,
  input: AnalyzeInput,
  opts: { logScope: LogScope; startedAt?: number; signal?: AbortSignal; queueSponsorVideo?: string }
): Promise<KnowledgeEntry> {
  const startedAt = opts.startedAt ?? Date.now();
  const before = await getEntry(input.meta.videoId);
  if (before?.trashedAt) throw new Error('Restore this video from Trash before re-analyzing it.');
  const initialRanges = before?.aiSponsors ?? [];
  const reply = await requestAnalysisReply(settings, input, opts.signal, opts.queueSponsorVideo);
  return saveValidatedAnalysis(settings, reply, {
    logScope: opts.logScope, startedAt, signal: opts.signal, startedWithEntry: !!before, initialRanges,
  });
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
  return buildValidatedEntry(settings, await requestAnalysisReply(settings, input, signal));
}

/** The queue fetched its rows under this exact id. For a tab use only matches in the worker's
 * existing, unexpired FETCH_SPONSORBLOCK cache. Never fetch to fill in missing timings. */
export function analysisSponsorRanges(
  input: Pick<AnalyzeInput, 'meta' | 'sponsorSegments'>, queueSponsorVideo?: string
): SponsorBlockRange[] | undefined {
  const { videoId, durationSec } = input.meta;
  if (typeof videoId !== 'string' || !/^[\w-]{11}$/.test(videoId)) return;
  if (queueSponsorVideo !== undefined) {
    if (queueSponsorVideo !== videoId) return;
    return projectSponsorBlockRanges(input.sponsorSegments, input.sponsorSegments, durationSec);
  }
  const cached = getSponsorCache().get(videoId);
  if (!cached) return;
  const age = Date.now() - cached.fetchedAt;
  if (!(age >= 0 && age < 10 * 60 * 1000)) return;
  return projectSponsorBlockRanges(input.sponsorSegments, cached.segments, durationSec);
}

/** Sponsor strip (per settings) -> prompt -> AI call with the strict 'analysis' schema. */
async function requestAnalysisReply(
  settings: ExtensionSettings,
  input: AnalyzeInput,
  signal?: AbortSignal,
  queueSponsorVideo?: string
): Promise<AnalysisReplyInput> {
  const videoId = input.meta.videoId;
  const sponsorBlockRanges = settings.sponsorBlockEnabled === true
    ? analysisSponsorRanges(input, queueSponsorVideo) : undefined;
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
  const route = settings.aiRouting?.routes?.chapters;
  const providerLabel = route?.model
    ? `${route.provider ?? settings.apiProvider}:${route.model}`
    : settings.apiProvider === 'openrouter' && settings.openrouterAutoFree
      ? 'openrouter:auto-free'
      : `${settings.apiProvider}:${settings.apiModel || 'default'}`;
  addActivityLog(
    'ai',
    'info',
    `Analyze via ${providerLabel} (${stripped.cleanedCues.length} cues, ${prompt.length} chars)`,
    videoId
  );

  throwIfCancelled(signal);
  const runs: AnalysisRun[] = [];
  let usable = false;
  let reply: { text: string; label: string };
  try {
    reply = await runAi(settings, prompt, true, 'analysis', signal, 'chapters', (run) => runs.push(run));
    usable = isStrictValidAnalysisJson(reply.text);
  } finally {
    // A reply that could not be used was still paid for.
    await recordAnalysisRuns(videoId, runs, usable);
  }
  const { text: rawReply, label } = reply;
  // runAi validates OpenRouter replies; buildValidatedEntry validates every provider the same way.
  return {
    meta: input.meta,
    heatmapPeaks: input.heatmapPeaks,
    sponsorBlockRanges,
    cleanedCues: stripped.cleanedCues,
    sponsorBlockCount: sbCount,
    sponsorTimeStrippedSec: stripped.removedDurationSec,
    rawReply,
    label,
    spaces,
    activeSpaceId,
  };
}

export async function pushAnalysisToYouTubeTabs(entry: KnowledgeEntry, preferredTabId?: number, signal?: AbortSignal) {
  if (preferredTabId) {
    chrome.tabs.sendMessage(preferredTabId, { type: 'APPLY_ANALYSIS', entry }).catch(() => {});
  }
  const ytTabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  throwIfCancelled(signal);
  for (const t of ytTabs) {
    if (t.id && t.id !== preferredTabId) {
      chrome.tabs.sendMessage(t.id, { type: 'APPLY_ANALYSIS', entry }).catch(() => {});
    }
  }
}
