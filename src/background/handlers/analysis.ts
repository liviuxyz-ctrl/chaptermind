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
import { getActiveEntries, getAllEntries } from '../../shared/kb-storage';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { runAi } from '../services/ai';
import { setBridgeTask, getBridgeTask } from '../services/bridge-store';
import {
  buildKnowledgeEntryFromAnalysis,
  analyzeAndSave,
  pushAnalysisToYouTubeTabs,
} from '../services/analysis';
import { maybeAutoPushGithub } from '../services/github';
import { saveEntry } from '../services/kb-sync';
import type { PartialHandlerRegistry } from '../router';

export const analysisHandlers = {
  CHECK_VIDEO_NOVELTY: async (msg) => {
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
  },

  DEEP_SKIP_SCAN: async (msg) => {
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
  },

  ANALYZE_VIDEO_API: async (msg) => {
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
  },

  PARSE_MANUAL_ANALYSIS: async (msg) => {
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
  },

  IMPORT_BRIDGE_RESPONSE: async (msg, { bridgeProvider }) => {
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
  },
} satisfies PartialHandlerRegistry;
