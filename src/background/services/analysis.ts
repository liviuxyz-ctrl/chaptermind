/** The analysis pipeline: entry build from an AI reply, analyzeAndSave, push to YouTube tabs. */

import type {
  Chapter,
  ExtensionSettings,
  KnowledgeEntry,
  SponsorSegment,
  TranscriptCue,
  VideoMetadata,
  LogScope,
} from '../../shared/types';
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTranscriptForPrompt } from '../../shared/transcript';
import { buildVideoAnalysisPrompt, parseAiAnalysisResponse } from '../../shared/prompts';
import { normalizeCategoryPath } from '../../shared/kb-storage';
import { addActivityLog } from './logs';
import { isStrictValidAnalysisJson, runAi } from './ai';
import { maybeAutoPushGithub } from './github';
import { saveEntry } from './kb-sync';

export function buildKnowledgeEntryFromAnalysis(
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

export interface AnalyzeInput {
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
export async function analyzeAndSave(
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
