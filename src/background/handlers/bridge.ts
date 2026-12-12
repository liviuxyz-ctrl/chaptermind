/** Subscription bridge tasks. */

import type { BridgeTask, KnowledgeEntry } from '../../shared/types';
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTranscriptForPrompt } from '../../shared/transcript';
import { buildKbQuestionPrompt, buildVideoAnalysisPrompt } from '../../shared/prompts';
import { formatHeatmapForPrompt } from '../../shared/heatmap';
import { filterByTag, getActiveEntries, getAllEntries, searchKnowledgeBase } from '../../shared/kb-storage';
import { buildRagQuestionPrompt, searchRag } from '../../shared/rag-client';
import { toBridgeTaskView } from '../../shared/sender-policy';
import { captureAnalysisTarget } from '../services/analysis';
import { addActivityLog } from '../services/logs';
import { workerInferenceFetch } from '../services/worker-inference';
import { loadSettings } from '../services/settings-store';
import { setBridgeTask, getBridgeTask, openOrFocusSubscriptionTab } from '../services/bridge-store';
import { ragAuthFrom } from '../services/kb-sync';
import type { PartialHandlerRegistry } from '../router';

async function publishTask(task: BridgeTask) {
  if ((await loadSettings()).aiLocalOnly) throw new Error('Local-only AI blocks subscription tabs.');
  await setBridgeTask(task);
  if ((await loadSettings()).aiLocalOnly) {
    await setBridgeTask(null, task.provider);
    throw new Error('Local-only AI blocks subscription tabs.');
  }
  await openOrFocusSubscriptionTab(task.provider);
}

export const bridgeHandlers = {
  START_SUBSCRIPTION_BRIDGE: async (msg) => {
    const analysisTarget = msg.kind === 'analyze_video' && msg.meta
      ? await captureAnalysisTarget(msg.meta.videoId) : undefined;
    const settings = await loadSettings();
    if (settings.aiLocalOnly) throw new Error('Local-only AI blocks subscription tabs.');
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
      const heatmapSummary = formatHeatmapForPrompt(msg.heatmapPeaks, stripped.cleanedCues);
      prompt = buildVideoAnalysisPrompt(
        msg.meta,
        formatted.text,
        msg.youtubeChapters ?? [],
        sbCount,
        {
          topicsCare: settings.topicsCare,
          topicsIgnore: settings.topicsIgnore,
          categories: settings.kbCategories,
        },
        heatmapSummary || undefined
      );
      task = {
        id: `bridge-${Date.now()}`,
        kind: 'analyze_video',
        analysisTarget,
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

      const tagged = filterByTag(allEntries, msg.tagFilter);
      if (!tagged.length) throw new Error('No videos match the selected tag.');
      let targetEntries: KnowledgeEntry[] = [];
      let ragUsed = false;
      if (settings.ragEnabled && settings.ragEndpointUrl.trim()) {
        try {
          if ((await loadSettings()).aiLocalOnly) throw new Error('Local-only AI blocks subscription tabs.');
          const rawHits = await searchRag(
            settings.ragEndpointUrl,
            ragAuthFrom(settings),
            question,
            {
              category: msg.categoryFilter,
              tag: msg.tagFilter,
              entityType: msg.entityTypeFilter,
            },
            10,
            workerInferenceFetch
          );
          // Older indexes treat "all" as unfiltered and fold case.
          const hits = msg.tagFilter === undefined ? rawHits :
            rawHits.filter(hit => tagged.some(entry => entry.videoId === hit.chunk.videoId));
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
          tagged,
          question,
          msg.entityTypeFilter ?? 'all',
          msg.categoryFilter ?? 'all'
        ).slice(0, 6);
        targetEntries = matched.length > 0 ? matched.map((m) => m.entry) : tagged.slice(0, 5);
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
      await publishTask(task);
      return { ok: true, prompt, taskId: task.id, ragUsed };
    }

    await publishTask(task);
    return { ok: true, prompt, taskId: task.id };
  },

  GET_BRIDGE_TASK: async (msg, { bridgeProvider }) => {
    const task = await getBridgeTask(bridgeProvider ?? msg.provider);
    const settings = await loadSettings();
    if (settings.aiLocalOnly) return { task: null, bridgePillEnabled: false };
    // The bridge runs on a third-party site: send only what it needs, never meta/transcript.
    return { task: toBridgeTaskView(task), bridgePillEnabled: settings.bridgePillEnabled };
  },

  CLEAR_BRIDGE_TASK: async (msg, { fromExtensionPage, bridgeProvider }) => {
    if (!fromExtensionPage && !bridgeProvider) return { ok: false };
    await setBridgeTask(null, bridgeProvider ?? msg.provider);
    return { ok: true };
  },
} satisfies PartialHandlerRegistry;
