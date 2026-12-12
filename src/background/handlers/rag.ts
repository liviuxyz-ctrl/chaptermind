/** Semantic RAG: outbox status/retry, connection test, index-all, Ask the Library. */

import type { KnowledgeEntry } from '../../shared/types';
import { buildKbQuestionPrompt } from '../../shared/prompts';
import { filterByTag, getActiveEntries, getAllEntries, searchKnowledgeBase } from '../../shared/kb-storage';
import { buildRagQuestionPrompt, searchRag, searchSpaceRag, testRagConnection } from '../../shared/rag-client';
import {
  filterAndWeightRagHits,
  filterEntriesForSpaceAndStance,
  DEFAULT_SPACES,
  SPACES_STORAGE_KEY,
  sanitizeSpace,
  sortEntriesByStancePriority,
} from '../../shared/spaces';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { workerInferenceFetch } from '../services/worker-inference';
import { runAi } from '../services/ai';
import { ragAuthFrom, kbSync } from '../services/kb-sync';
import { runJobAndWait } from '../services/bulk-jobs';
import type { PartialHandlerRegistry } from '../router';

// A storage failure or a removed explicit membership must never route to the first Space.
async function askEntries(spaceId?: string) {
  const all = getActiveEntries(await getAllEntries());
  if (!all.length) throw new Error('Your Knowledge Base is empty. Save at least one video first.');
  if (spaceId === undefined || spaceId === 'all') {
    return { all, spaces: undefined, eligible: filterEntriesForSpaceAndStance(all) };
  }
  const raw = (await chrome.storage.local.get(SPACES_STORAGE_KEY))[SPACES_STORAGE_KEY];
  const spaces = raw === undefined ? DEFAULT_SPACES : Array.isArray(raw) ? raw.map(sanitizeSpace) : [];
  if (!spaceId || spaces.some(s => !s) || new Set(spaces.map(s => s?.id)).size !== spaces.length ||
      !spaces.some(s => s?.id === spaceId)) throw new Error('Space is unavailable.');
  const directory = spaces.filter(s => s !== null);
  const eligible = filterEntriesForSpaceAndStance(all, { spaceId, spaces: directory })
    .filter(e => e.spaceId === undefined || e.spaceId === spaceId);
  return { all, spaces: directory, eligible };
}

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
    const { all: allEntries, spaces, eligible: scopedEntries } = await askEntries(msg.spaceId);
    const signature = (entries: KnowledgeEntry[]) => JSON.stringify(entries.map(e => [e.videoId, e.updatedAt, e.stance]));
    const pinned = spaces ? signature(scopedEntries) : undefined;
    async function recheck() {
      if (!spaces) return;
      const [current, fresh] = await Promise.all([askEntries(msg.spaceId), loadSettings()]);
      if (pinned !== signature(current.eligible) || Boolean(fresh.aiLocalOnly) !== Boolean(settings.aiLocalOnly) ||
          fresh.ragEnabled !== settings.ragEnabled || fresh.ragEndpointUrl !== settings.ragEndpointUrl ||
          JSON.stringify(ragAuthFrom(fresh)) !== JSON.stringify(ragAuthFrom(settings))) {
        throw new Error('Space or search settings changed. Ask again.');
      }
    }
    if (scopedEntries.length === 0) {
      throw new Error('No eligible videos in this Space (check if videos are muted as Low Signal or in another Space).');
    }

    const tagged = filterByTag(scopedEntries, msg.tagFilter);
    if (!tagged.length) throw new Error('No videos match the selected tag.');
    const entryMap = new Map(allEntries.map((e) => [e.videoId, e]));
    let prompt = '';
    let entries: KnowledgeEntry[] = [];
    let ragUsed = false;

    if (!settings.aiLocalOnly && settings.ragEnabled && settings.ragEndpointUrl.trim()) {
      try {
        const filters = { category: msg.categoryFilter, tag: msg.tagFilter, entityType: msg.entityTypeFilter };
        const auth = ragAuthFrom(settings);
        const rawHits = spaces
          ? await searchSpaceRag(
              settings.ragEndpointUrl, auth, msg.question, filters,
              tagged.map(e => e.videoId), recheck, workerInferenceFetch
            )
          : await searchRag(settings.ragEndpointUrl, auth, msg.question, filters, 12, workerInferenceFetch);
        const hits = filterAndWeightRagHits(rawHits, entryMap, {
          spaceId: msg.spaceId,
          spaces,
        }).filter(hit => msg.tagFilter === undefined ||
          tagged.some(entry => entry.videoId === hit.chunk.videoId)).slice(0, 10);
        if (hits.length > 0) {
          prompt = buildRagQuestionPrompt(msg.question, hits, entryMap);
          const hitIds = new Set(hits.map((h) => h.chunk.videoId));
          entries = sortEntriesByStancePriority(tagged.filter((e) => hitIds.has(e.videoId)));
          ragUsed = true;
        }
      } catch (err) {
        addActivityLog(
          'ai',
          'warn',
          spaces ? 'Space search unavailable. Using local retrieval.' : `RAG search fallback to local: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (!prompt) {
      const ranked = searchKnowledgeBase(
        tagged,
        msg.question,
        msg.entityTypeFilter ?? 'all',
        msg.categoryFilter ?? 'all'
      ).slice(0, 6);
      entries = sortEntriesByStancePriority(
        ranked.length > 0 ? ranked.map((r) => r.entry) : tagged.slice(0, 5)
      );
      prompt = buildKbQuestionPrompt(msg.question, entries);
    }

    await recheck();
    const { text: answer } = await runAi(settings, prompt, false, 'any', undefined, 'ragSynthesis');
    await recheck();
    return { ok: true, answer, entries, ragUsed };
  },
} satisfies PartialHandlerRegistry;
