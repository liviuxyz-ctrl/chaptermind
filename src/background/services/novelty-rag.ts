/** Search-index ("RAG") path of the novelty check (#25, G-12). Falls back to the local check on any failure. */

import type { ExtensionSettings, TranscriptCue, VideoMetadata } from '../../shared/types';
import type { NoveltyReport } from '../../shared/novelty';
import { assertRagOriginPermission, searchRag } from '../../shared/rag-client';
import {
  NOVELTY_RAG_DEFAULTS,
  NoveltyDeadlineError,
  buildNoveltyWindows,
  buildRagNoveltyReport,
  classifyNoveltyWindows,
  hitsLackSimilarity,
  mergeNoveltySpans,
  runBoundedSearches,
  searchableWindows,
} from '../../shared/novelty-rag';
import { workerInferenceFetch } from './worker-inference';
import { loadSettings } from './settings-store';
import { ragAuthFrom } from './kb-sync';

/** At most this many `/search` calls in flight. */
export const NOVELTY_RAG_CONCURRENCY = 4;
/** Whole search-index check must finish within this, else the local check runs. */
export const NOVELTY_RAG_DEADLINE_MS = 12_000;

export type NoveltyFallbackReason =
  | 'rag-disabled'
  | 'rag-not-configured'
  | 'rag-permission'
  | 'no-transcript'
  | 'timeout'
  | 'search-error'
  /** The Worker answered but sends no `similarity` on hits (too old for this check). */
  | 'worker-too-old';

export type SearchIndexNoveltyResult =
  | { ok: true; report: NoveltyReport }
  | { ok: false; reason: NoveltyFallbackReason; detail?: string };

export async function runSearchIndexNovelty(
  settings: ExtensionSettings,
  input: { meta: VideoMetadata; transcript: TranscriptCue[] },
  comparedCount: number
): Promise<SearchIndexNoveltyResult> {
  if (settings.aiLocalOnly || !settings.ragEnabled) return { ok: false, reason: 'rag-disabled' };
  const url = settings.ragEndpointUrl?.trim();
  if (!url) return { ok: false, reason: 'rag-not-configured' };
  try {
    await assertRagOriginPermission(url);
  } catch (err) {
    return { ok: false, reason: 'rag-permission', detail: err instanceof Error ? err.message : String(err) };
  }

  const windows = buildNoveltyWindows(input.transcript ?? []);
  const searchable = searchableWindows(windows);
  if (searchable.length === 0) return { ok: false, reason: 'no-transcript' };

  const auth = ragAuthFrom(settings);
  let hitLists;
  try {
    hitLists = await runBoundedSearches(
      searchable.map((w) => w.query),
      async (q) => {
        if ((await loadSettings()).aiLocalOnly) throw new Error('Local-only AI blocks Worker novelty search.');
        return searchRag(url, auth, q, {}, NOVELTY_RAG_DEFAULTS.topK, workerInferenceFetch);
      },
      { concurrency: NOVELTY_RAG_CONCURRENCY, deadlineMs: NOVELTY_RAG_DEADLINE_MS }
    );
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof NoveltyDeadlineError ? 'timeout' : 'search-error',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (hitsLackSimilarity(hitLists)) {
    return {
      ok: false,
      reason: 'worker-too-old',
      detail: 'The search Worker returned hits without similarity scores (an older Worker?); redeploy it to use this check.',
    };
  }

  const byIndex = new Map(searchable.map((w, i) => [w.index, hitLists[i]]));
  const classified = classifyNoveltyWindows(
    windows,
    windows.map((w) => byIndex.get(w.index)),
    input.meta.videoId
  );
  const report = buildRagNoveltyReport({
    meta: input.meta,
    spans: mergeNoveltySpans(classified),
    comparedCount,
  });
  return { ok: true, report };
}
