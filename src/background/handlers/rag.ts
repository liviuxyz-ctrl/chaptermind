/** Semantic RAG: outbox status/retry, connection test, index-all, Ask the Library. */

import type { KnowledgeEntry } from '../../shared/types';
import { buildKbQuestionPrompt } from '../../shared/prompts';
import { getActiveEntries, getAllEntries, searchKnowledgeBase } from '../../shared/kb-storage';
import { buildRagQuestionPrompt, searchRag, testRagConnection } from '../../shared/rag-client';
import {
  filterAndWeightRagHits,
  filterEntriesForSpaceAndStance,
  loadSpaces,
  sortEntriesByStancePriority,
} from '../../shared/spaces';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { runAi } from '../services/ai';
import { ragAuthFrom, kbSync } from '../services/kb-sync';
import { runJobAndWait } from '../services/bulk-jobs';
import type { PartialHandlerRegistry } from '../router';

export const ragHandlers = {
  RAG_OUTBOX_STATUS: async () => {
    return { ok: true, status: await kbSync.outboxStatus() };
  },

  RAG_OUTBOX_RETRY: async () => {
    // Runs in the background; poll RAG_OUTBOX_STATUS for progress.
    void kbSync.retryNow();
    return { ok: true, status: await kbSync.outboxStatus() };
  },

  RAG_TEST_CONNECTION: async (msg) => {
    const settings = await loadSettings();
    const url = (msg.endpointUrl ?? settings.ragEndpointUrl).trim();
    const health = await testRagConnection(url, {
      apiKey: (msg.apiKey ?? settings.ragApiKey).trim(),
      cfAccessClientId: (msg.cfAccessClientId ?? settings.ragCfAccessClientId).trim(),
      cfAccessClientSecret: (msg.cfAccessClientSecret ?? settings.ragCfAccessClientSecret).trim(),
    });
    return { ok: true, health };
  },

  /**
   * #23: runs as the persisted 'rag-index-all' job (resumes after a worker restart, CANCEL_JOB
   * with the jobId cancels it) and still answers when it has finished, as before.
   */
  RAG_INDEX_ALL: async () => {
    const job = await runJobAndWait('rag-index-all');
    return {
      ok: true,
      indexed: job.stats.indexed ?? 0,
      skipped: job.stats.skipped ?? 0,
      totalChunks: job.stats.totalChunks ?? 0,
      totalVideos: job.total,
      failed: job.failedCount,
      jobId: job.id,
    };
  },

  ASK_KB_API: async (msg) => {
    const settings = await loadSettings();
    const allEntries = getActiveEntries(await getAllEntries());
    if (allEntries.length === 0) {
      throw new Error('Your Knowledge Base is empty. Save at least one video first.');
    }

    const spaces = msg.spaceId && msg.spaceId !== 'all' ? await loadSpaces() : undefined;
    const scopedEntries = filterEntriesForSpaceAndStance(allEntries, {
      spaceId: msg.spaceId,
      spaces,
      includeExcluded: false,
    });
    if (scopedEntries.length === 0) {
      throw new Error('No eligible videos in this Space (check if videos are muted as Low Signal or in another Space).');
    }

    const entryMap = new Map(allEntries.map((e) => [e.videoId, e]));
    let prompt = '';
    let entries: KnowledgeEntry[] = [];
    let ragUsed = false;

    if (settings.ragEnabled && settings.ragEndpointUrl.trim()) {
      try {
        const rawHits = await searchRag(
          settings.ragEndpointUrl,
          ragAuthFrom(settings),
          msg.question,
          {
            category: msg.categoryFilter,
            tag: msg.tagFilter,
            entityType: msg.entityTypeFilter,
          },
          12
        );
        const hits = filterAndWeightRagHits(rawHits, entryMap, {
          spaceId: msg.spaceId,
          spaces,
        }).slice(0, 10);
        if (hits.length > 0) {
          prompt = buildRagQuestionPrompt(msg.question, hits, entryMap);
          const hitIds = new Set(hits.map((h) => h.chunk.videoId));
          entries = sortEntriesByStancePriority(scopedEntries.filter((e) => hitIds.has(e.videoId)));
          ragUsed = true;
        }
      } catch (err) {
        addActivityLog(
          'ai',
          'warn',
          `RAG search fallback to local: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (!prompt) {
      const ranked = searchKnowledgeBase(
        scopedEntries,
        msg.question,
        msg.entityTypeFilter ?? 'all',
        msg.categoryFilter ?? 'all',
        msg.tagFilter ?? 'all'
      ).slice(0, 6);
      entries = sortEntriesByStancePriority(
        ranked.length > 0 ? ranked.map((r) => r.entry) : scopedEntries.slice(0, 5)
      );
      prompt = buildKbQuestionPrompt(msg.question, entries);
    }

    const { text: answer } = await runAi(settings, prompt, false, 'any', undefined, 'ragSynthesis');
    return { ok: true, answer, entries, ragUsed };
  },
} satisfies PartialHandlerRegistry;
