/** Topic watchlist (F2): batch-scores videos against care/ignore topics and a cached Library index. */

import { getAllEntries, getLibrarySignature } from '../../shared/kb-storage';
import {
  buildWatchlistLibraryIndex,
  sanitizeWatchlistRequest,
  scoreVideoForWatchlist,
  toPageSafeWatchlistView,
  toWatchlistScoreView,
  type WatchlistLibraryIndex,
  type WatchlistScoreView,
} from '../../shared/watchlist';
import { loadSettings } from '../services/settings-store';
import type { PartialHandlerRegistry } from '../router';

/**
 * One cached index, stamped with the Library signature it was built from (count + newest
 * updatedAt). Bounded: a single slot, and the index itself holds at most WATCHLIST_LIMITS.indexEntries
 * entries with a capped number of terms each. Rebuilt whenever the signature changes.
 */
let cachedIndex: WatchlistLibraryIndex | null = null;
let inFlight: { version: string; promise: Promise<WatchlistLibraryIndex> } | null = null;

export async function getWatchlistLibraryIndex(): Promise<WatchlistLibraryIndex> {
  const version = await getLibrarySignature();
  if (cachedIndex && cachedIndex.version === version) return cachedIndex;
  if (inFlight && inFlight.version === version) return inFlight.promise;
  const promise = getAllEntries()
    .then((entries) => {
      const index = buildWatchlistLibraryIndex(entries, version);
      cachedIndex = index;
      return index;
    })
    .finally(() => {
      if (inFlight?.promise === promise) inFlight = null;
    });
  inFlight = { version, promise };
  return promise;
}

/** Drops the cached index (tests; future explicit invalidation on Library writes). */
export function resetWatchlistIndexCache(): void {
  cachedIndex = null;
  inFlight = null;
}

export const watchlistHandlers = {
  WATCHLIST_SCORE: async (msg, ctx) => {
    // Only extension pages get the detailed reason, topic names and saved titles; anything sent
    // to a content script can end up in youtube.com's DOM.
    const detailed = ctx?.fromExtensionPage === true;
    const videos = sanitizeWatchlistRequest(msg.videos);
    const settings = await loadSettings();
    const enabled = settings.watchlistBadges !== false;
    const scores: Record<string, WatchlistScoreView> = {};
    if (videos.length === 0) return { ok: true as const, enabled, scores };
    const libraryIndex = await getWatchlistLibraryIndex();
    const now = Date.now();
    for (const v of videos) {
      const score = scoreVideoForWatchlist(
        { videoId: v.videoId, title: v.title, channelName: v.channelName },
        {
          topicsCare: settings.topicsCare ?? [],
          topicsIgnore: settings.topicsIgnore ?? [],
          libraryIndex,
          now,
        }
      );
      const view = toWatchlistScoreView(score);
      scores[v.videoId] = detailed ? view : toPageSafeWatchlistView(view);
    }
    return { ok: true as const, enabled, scores };
  },
} satisfies PartialHandlerRegistry;
