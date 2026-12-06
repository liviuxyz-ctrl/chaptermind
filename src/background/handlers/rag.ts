/** Semantic RAG: outbox status/retry, connection test, index-all, Ask the Library. */

import type { KnowledgeEntry } from '../../shared/types';
import { buildKbQuestionPrompt } from '../../shared/prompts';
import { getActiveEntries, getAllEntries, searchKnowledgeBase } from '../../shared/kb-storage';
import {
  buildRagQuestionPrompt,
  indexEntryToRag,
  searchRag,
  testRagConnection,
} from '../../shared/rag-client';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { runAi } from '../services/ai';
import { ragAuthFrom, kbSync } from '../services/kb-sync';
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

  RAG_INDEX_ALL: async () => {
    const settings = await loadSettings();
    if (!settings.ragEndpointUrl.trim()) {
      throw new Error('Configure a RAG Endpoint URL in Settings → Semantic RAG first.');
    }
    const active = getActiveEntries(await getAllEntries());
    let indexed = 0;
    let skipped = 0;
    let totalChunks = 0;
    for (const entry of active) {
      const res = await indexEntryToRag(settings.ragEndpointUrl, ragAuthFrom(settings), entry);
      if (res.skipped) skipped += 1;
      else indexed += 1;
      totalChunks += res.chunkCount;
    }
    addActivityLog(
      'ai',
      'success',
      `RAG indexed ${indexed} video(s) (${skipped} unchanged, ${totalChunks} chunks)`
    );
    return { ok: true, indexed, skipped, totalChunks, totalVideos: active.length };
  },

  ASK_KB_API: async (msg) => {
    const settings = await loadSettings();
    const allEntries = getActiveEntries(await getAllEntries());
    if (allEntries.length === 0) {
      throw new Error('Your Knowledge Base is empty. Save at least one video first.');
    }

    let prompt = '';
    let entries: KnowledgeEntry[] = [];
    let ragUsed = false;

    if (settings.ragEnabled && settings.ragEndpointUrl.trim()) {
      try {
        const hits = await searchRag(
          settings.ragEndpointUrl,
          ragAuthFrom(settings),
          msg.question,
          {
            category: msg.categoryFilter,
            tag: msg.tagFilter,
            entityType: msg.entityTypeFilter,
          },
          10
        );
        if (hits.length > 0) {
          prompt = buildRagQuestionPrompt(msg.question, hits);
          const hitIds = new Set(hits.map((h) => h.chunk.videoId));
          entries = allEntries.filter((e) => hitIds.has(e.videoId));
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
        allEntries,
        msg.question,
        msg.entityTypeFilter ?? 'all',
        msg.categoryFilter ?? 'all',
        msg.tagFilter ?? 'all'
      ).slice(0, 6);
      entries = ranked.length > 0 ? ranked.map((r) => r.entry) : allEntries.slice(0, 5);
      prompt = buildKbQuestionPrompt(msg.question, entries);
    }

    const { text: answer } = await runAi(settings, prompt, false);
    return { ok: true, answer, entries, ragUsed };
  },
} satisfies PartialHandlerRegistry;
