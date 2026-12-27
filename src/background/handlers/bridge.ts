/** Subscription bridge tasks. */

import type { BridgeTask, KnowledgeEntry } from '../../shared/types';
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTranscriptForPrompt } from '../../shared/transcript';
import { buildKbQuestionPrompt, buildVideoAnalysisPrompt } from '../../shared/prompts';
import { formatHeatmapForPrompt } from '../../shared/heatmap';
import { getActiveEntries, getAllEntries, searchKnowledgeBase } from '../../shared/kb-storage';
import { buildRagQuestionPrompt, searchRag } from '../../shared/rag-client';
import { toBridgeTaskView } from '../../shared/sender-policy';
import { WEB_APPS } from '../../shared/web-tabs';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { clearBridgeTask, getBridgeTask, openOrFocusSubscriptionTab, requireWebTabs, webTabSignal } from '../services/bridge-store';
import { throwIfCancelled } from '../services/jobs';
import { ragAuthFrom } from '../services/kb-sync';
import type { PartialHandlerRegistry } from '../router';

export const bridgeHandlers = {
  START_SUBSCRIPTION_BRIDGE: async (msg) => {
    const signal = webTabSignal();
    const settings = await loadSettings();
    await requireWebTabs(settings, signal);
    if (!Object.hasOwn(WEB_APPS, msg.provider)) throw new Error('Unknown web app.');
    let prompt = '';
    let task: Omit<BridgeTask, 'chatTabId'>;
    let ragUsed = false;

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
        id: crypto.randomUUID(),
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
      const allEntries = getActiveEntries(await getAllEntries());
      throwIfCancelled(signal);
      if (allEntries.length === 0) {
        throw new Error('Your Knowledge Base is empty. Analyze at least one video first.');
      }

      let targetEntries: KnowledgeEntry[] = [];
      if (settings.ragEnabled && settings.ragEndpointUrl.trim()) {
        try {
          const hits = await searchRag(
            settings.ragEndpointUrl,
            ragAuthFrom(settings),
            question,
            {
              category: msg.categoryFilter,
              tag: msg.tagFilter,
              entityType: msg.entityTypeFilter,
            },
            10,
            fetch,
            signal
          );
          throwIfCancelled(signal);
          if (hits.length > 0) {
            prompt = buildRagQuestionPrompt(question, hits);
            const hitIds = new Set(hits.map((h) => h.chunk.videoId));
            targetEntries = allEntries.filter((e) => hitIds.has(e.videoId));
            ragUsed = true;
          }
        } catch (err) {
          throwIfCancelled(signal);
          addActivityLog(
            'ai',
            'warn',
            `Bridge RAG fallback to local: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      if (!prompt) {
        const matched = searchKnowledgeBase(
          allEntries,
          question,
          msg.entityTypeFilter ?? 'all',
          msg.categoryFilter ?? 'all',
          msg.tagFilter ?? 'all'
        ).slice(0, 6);
        targetEntries = matched.length > 0 ? matched.map((m) => m.entry) : allEntries.slice(0, 5);
        prompt = buildKbQuestionPrompt(question, targetEntries);
      }

      task = {
        id: crypto.randomUUID(),
        kind: 'ask_kb',
        provider: msg.provider,
        prompt,
        createdAt: Date.now(),
        question,
        matchedVideoIds: targetEntries.map((e) => e.videoId),
      };
    }

    await openOrFocusSubscriptionTab(task, settings.bridgePillEnabled === true, signal);
    throwIfCancelled(signal);
    return { ok: true, prompt, taskId: task.id, ragUsed };
  },

  GET_BRIDGE_TASK: async (_msg, { bridgeProvider, sender }) => {
    const signal = webTabSignal();
    const settings = await loadSettings();
    if (!bridgeProvider || !settings.webTabsEnabled || settings.bridgePillEnabled !== true) {
      return { task: null, bridgePillEnabled: false };
    }
    await requireWebTabs(settings, signal);
    const task = await getBridgeTask(bridgeProvider, sender.tab?.id);
    throwIfCancelled(signal);
    // The bridge runs on a third-party site: send only what it needs, never meta/transcript.
    return { task: toBridgeTaskView(task), bridgePillEnabled: settings.bridgePillEnabled };
  },

  CLEAR_BRIDGE_TASK: async (msg, { sender, bridgeProvider }) => {
    if (!bridgeProvider) return { ok: false };
    const signal = webTabSignal();
    await requireWebTabs(await loadSettings(), signal);
    const task = await getBridgeTask(bridgeProvider, sender.tab?.id);
    if (!task || task.id !== msg.taskId) return { ok: false };
    await clearBridgeTask(task);
    return { ok: true };
  },
} satisfies PartialHandlerRegistry;
