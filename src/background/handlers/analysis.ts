/** Analysis: API analyze, manual and bridge import, Deep Skip Scan, novelty check. */

import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTranscriptForPrompt } from '../../shared/transcript';
import {
  buildLocalNoveltyFallback,
  buildNoveltyDiffPrompt,
  findRelatedKeptEntries,
  parseNoveltyDiffResponse,
} from '../../shared/novelty';
import { buildDeepSkipScanPrompt, parseDeepSkipScanResponse } from '../../shared/prompts';
import { withModelChoice } from '../../shared/ai-cost';
import { getActiveSpaceId, loadSpaces } from '../../shared/spaces';
import { getActiveEntries, getAllEntries } from '../../shared/kb-storage';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { runAi } from '../services/ai';
import { clearBridgeTask, getBridgeTask, requireWebTabs, webTabSignal } from '../services/bridge-store';
import { analyzeAndSave, saveValidatedAnalysis } from '../services/analysis';
import { runCancellable, throwIfCancelled } from '../services/jobs';
import { runSearchIndexNovelty } from '../services/novelty-rag';
import { clearSavedDeepScan, getSavedDeepScan, sanitizeDeepScanSegments, saveDeepScan } from '../services/deep-scan-store';
import type { PartialHandlerRegistry } from '../router';

// Closing and reopening the side panel must not create another paid request.
const scans = new Set<string>();
async function runScan<T>(videoId: string, jobId: string | undefined, run: (s: AbortSignal | undefined) => Promise<T>) {
  if (scans.has(videoId)) throw new Error('Deep Scan is already running for this video.');
  scans.add(videoId);
  try {
    return await runCancellable(jobId, run);
  } finally {
    scans.delete(videoId);
  }
}

export const analysisHandlers = {
  CHECK_VIDEO_NOVELTY: async (msg) => {
    const settings = await loadSettings();
    const allActive = getActiveEntries(await getAllEntries());

    // #25 / G-12: search-index check first (exact kept timestamps); any failure → local check below.
    const viaIndex = await runSearchIndexNovelty(settings, msg, allActive.length);
    if (viaIndex.ok) {
      addActivityLog(
        'ai',
        'success',
        `Novelty check (search index): ${viaIndex.report.noveltyScore}% new`,
        msg.meta.videoId
      );
      return { ok: true, report: viaIndex.report, usedAi: false, method: 'search-index' as const };
    }
    let fallbackReason: string = viaIndex.reason;
    if (
      viaIndex.reason === 'timeout' ||
      viaIndex.reason === 'search-error' ||
      viaIndex.reason === 'worker-too-old' ||
      viaIndex.reason === 'rag-permission'
    ) {
      addActivityLog(
        'ai',
        'warn',
        `Novelty search-index check failed (${viaIndex.reason}) — using local check${viaIndex.detail ? `: ${viaIndex.detail}` : ''}`,
        msg.meta.videoId
      );
    }

    const related = findRelatedKeptEntries(msg.meta, msg.transcript, allActive, 5);
    const hasApiKey = Boolean(settings.apiKey?.trim() || settings.providerKeys?.[settings.apiProvider]?.trim());

    if (hasApiKey && related.length > 0) {
      try {
        const request = buildNoveltyDiffPrompt(msg.meta, msg.chapters, msg.transcript, related);
        const { text: raw } = await runAi(settings, request.prompt, true, 'any');
        const report = parseNoveltyDiffResponse(raw, request);
        addActivityLog(
          'ai',
          'success',
          `Novelty check: ${report.noveltyScore}% new vs ${related.length} kept video(s)`,
          msg.meta.videoId
        );
        return {
          ok: true,
          report,
          usedAi: true,
          method: 'provider' as const,
        };
      } catch {
        fallbackReason = 'provider-unverified';
        addActivityLog(
          'ai',
          'warn',
          'Could not verify an AI comparison. Showing a local estimate.',
          msg.meta.videoId
        );
      }
    }

    const report = buildLocalNoveltyFallback(
      msg.meta,
      msg.chapters,
      msg.transcript,
      related,
      related.length
    );
    return {
      ok: true,
      report: { ...report, method: 'local' as const, fallbackReason },
      usedAi: false,
      method: 'local' as const,
      fallbackReason,
    };
  },

  DEEP_SKIP_SCAN: (msg) => runScan(msg.meta.videoId, msg.jobId, async (signal) => {
    const startedAt = Date.now();
    if (msg.tabId) {
      const ready = await chrome.tabs.sendMessage(msg.tabId, {
        type: 'DEEP_SCAN_READY', videoId: msg.meta.videoId,
      }).catch(() => null);
      if (!ready?.ok || !msg.jobId) throw new Error('Check the video tab or finish the existing review before scanning.');
    }
    const settings = await loadSettings();
    const stripped = stripSponsorSegmentsFromTranscript(msg.transcript, msg.sponsorSegments);
    const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
    if (!formatted.text) {
      throw new Error('Transcript is empty — cannot run Deep Skip Scan.');
    }
    const [allSpaces, activeSpId] = await Promise.all([loadSpaces(), getActiveSpaceId()]);
    const activeSpace = allSpaces.find((s) => s.id === activeSpId);
    const mergedIgnores = Array.from(
      new Set([...(settings.topicsIgnore ?? []), ...(activeSpace?.customIgnores ?? [])])
    );
    const prompt = buildDeepSkipScanPrompt(
      msg.meta,
      formatted.text,
      mergedIgnores,
      settings.smartJunkRules
    );
    addActivityLog(
      'ai',
      'info',
      `Deep Skip Scan (${stripped.cleanedCues.length} cues, ephemeral — not saved to Library)`,
      msg.meta.videoId
    );
    throwIfCancelled(signal);
    const { text: rawReply } = await runAi(settings, prompt, true, 'any', signal, 'deepScan');
    throwIfCancelled(signal);
    const segments = sanitizeDeepScanSegments(parseDeepSkipScanResponse(rawReply, msg.meta.durationSec));
    // Only the originating watch tab gets the draft. It can survive closing the panel,
    // but no player receives replacement ranges until the user chooses Keep scan.
    let delivered = false;
    if (segments.length && msg.tabId && msg.jobId) {
      const reply = await chrome.tabs.sendMessage(msg.tabId, {
        type: 'REVIEW_DEEP_SCAN', videoId: msg.meta.videoId, draftId: msg.jobId, segments,
      }).catch(() => null);
      delivered = reply?.ok === true;
    }
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    addActivityLog(
      'ai',
      'success',
      `Deep Skip Scan found ${segments.length} skip/fluff segment(s) in ${elapsedSec}s`,
      msg.meta.videoId
    );
    return { ok: true, segments, delivered };
  }),

  DEEP_SCAN_GET: async (msg) => {
    if (typeof msg.videoId !== 'string' || !msg.videoId) return { saved: false, segments: [] };
    return getSavedDeepScan(msg.videoId);
  },

  DEEP_SCAN_SAVE: async (msg) => {
    if (typeof msg.videoId !== 'string' || !msg.videoId || msg.videoId.length > 32) {
      throw new Error('Invalid video id for Deep Scan save.');
    }
    const segments = await saveDeepScan(msg.videoId, Array.isArray(msg.segments) ? msg.segments : [], msg.draftId, msg.expected);
    addActivityLog('ai', 'success', `Kept Deep Scan (${segments.length} segment(s))`, msg.videoId);
    return { ok: true, segments };
  },

  DEEP_SCAN_CLEAR: async (msg) => {
    if (typeof msg.videoId !== 'string' || !msg.videoId || msg.videoId.length > 32) {
      throw new Error('Invalid video id for Deep Scan clear.');
    }
    const segments = await clearSavedDeepScan(msg.videoId, msg.expected);
    addActivityLog('ai', 'info', 'Cleared saved Deep Scan', msg.videoId);
    return { ok: true, segments };
  },

  ANALYZE_VIDEO_API: (msg) => runCancellable(msg.jobId, async (signal) => {
    const startedAt = Date.now();
    const settings = withModelChoice(await loadSettings(), msg.modelChoice);
    try {
      const entry = await analyzeAndSave(
        settings,
        {
          meta: msg.meta,
          transcript: msg.transcript,
          youtubeChapters: msg.youtubeChapters,
          sponsorSegments: msg.sponsorSegments,
          heatmapPeaks: msg.heatmapPeaks,
        },
        { logScope: 'ai', startedAt, signal }
      );
      return { ok: true, entry };
    } catch (err) {
      const cancelled = signal?.aborted === true;
      addActivityLog(
        'ai',
        cancelled ? 'warn' : 'error',
        cancelled ? 'Analyze cancelled by user' : err instanceof Error ? err.message : String(err),
        msg.meta.videoId
      );
      throw err;
    }
  }),

  PARSE_MANUAL_ANALYSIS: async (msg) => {
    const signal = webTabSignal();
    const settings = await loadSettings();
    await requireWebTabs(settings, signal);
    const stripped = settings.stripSponsorsFromAi
      ? stripSponsorSegmentsFromTranscript(msg.transcript, msg.sponsorSegments)
      : { cleanedCues: msg.transcript, removedCueCount: 0, removedDurationSec: 0 };
    const sbCount = msg.sponsorSegments.filter((s) => s.category !== 'chapter').length;
    // Same validation and entry rules as analyzeAndSave (strict schema, aiFallbackSponsorDetection).
    const entry = await saveValidatedAnalysis(
      settings,
      {
        meta: msg.meta,
        cleanedCues: stripped.cleanedCues,
        sponsorBlockCount: sbCount,
        sponsorTimeStrippedSec: stripped.removedDurationSec,
        rawReply: msg.rawText,
        label: msg.providerLabel || 'subscription-manual',
      },
      { logScope: 'ai', signal }
    );
    throwIfCancelled(signal);
    return { ok: true, entry };
  },

  IMPORT_BRIDGE_RESPONSE: async (msg, { bridgeProvider, sender }) => {
    const signal = webTabSignal();
    const settings = await loadSettings();
    await requireWebTabs(settings, signal);
    if (!bridgeProvider || settings.bridgePillEnabled !== true) return { ok: false };
    const task = await getBridgeTask(bridgeProvider, sender.tab?.id);
    if (!task || task.id !== msg.taskId) {
      return { ok: false, error: 'Bridge task expired or not found.' };
    }

    if (task.kind === 'analyze_video' && task.meta) {
      // An invalid reply throws here and keeps the task, so the reply can be captured again.
      const entry = await saveValidatedAnalysis(
        settings,
        {
          meta: task.meta,
          cleanedCues: task.cleanedTranscript ?? [],
          sponsorBlockCount: task.sponsorBlockCount ?? 0,
          sponsorTimeStrippedSec: task.sponsorTimeStrippedSec ?? 0,
          rawReply: msg.rawText,
          label: `subscription:${task.provider}`,
        },
        { logScope: 'ai', completedMessage: 'BRIDGE_ANALYSIS_READY', signal }
      );
      await clearBridgeTask(task);
      throwIfCancelled(signal);
      if (task.tabId && (await loadSettings()).autoReturnAfterBridgeCapture === true) {
        const source = await chrome.tabs.get(task.tabId).catch(() => undefined);
        throwIfCancelled(signal);
        if (source?.url?.startsWith('https://www.youtube.com/')) {
          chrome.tabs.update(task.tabId, { active: true }).catch(() => {});
        }
      }
      // The chat tab needs a confirmation, never the saved Library entry.
      return { ok: true, chapterCount: entry.chapters.length };
    }

    if (task.kind === 'ask_kb') {
      const allEntries = getActiveEntries(await getAllEntries());
      const usedEntries = task.matchedVideoIds?.length
        ? allEntries.filter((e) => task.matchedVideoIds?.includes(e.videoId))
        : allEntries.slice(0, 5);
      await clearBridgeTask(task);
      throwIfCancelled(signal);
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
  },
} satisfies PartialHandlerRegistry;
