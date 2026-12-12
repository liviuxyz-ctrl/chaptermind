/**
 * Topic watchlist pill for the side panel's open-tabs bar (F2). 
 * calls `fetchWatchlistScores` once per tab list change and appends `renderWatchlistBadge(score)`
 * to each tab chip. Styles live in ../features-watchlist.css.
 */
import type { RuntimeMessage } from '../../shared/types';
import {
  WATCHLIST_BATCH_MAX,
  describeWatchlistBadge,
  type WatchlistRequestVideo,
  type WatchlistScoreView,
} from '../../shared/watchlist';

/** Minimal document surface used here, so tests can pass a fake. */
export interface PillDoc {
  createElement(tag: 'span'): HTMLElement;
}

/**
 * Returns a pill element for a scored tab, or `null` when there is nothing to say (level 'none',
 * or no score yet) so the tabs bar stays uncluttered.
 */
export function renderWatchlistBadge(
  score: WatchlistScoreView | null | undefined,
  doc: PillDoc = document
): HTMLElement | null {
  const model = describeWatchlistBadge(score);
  if (!model) return null;
  const pill = doc.createElement('span');
  pill.className = `cm-wl-pill is-${model.tone}`;
  pill.textContent = model.label;
  pill.title = model.title;
  pill.setAttribute('aria-label', model.title);
  pill.setAttribute('role', 'note');
  return pill;
}

/**
 * Scores videos through the service worker (WATCHLIST_SCORE), in batches of 50, de-duplicated by
 * videoId. Never throws: a failed batch just leaves its videos out of the result. Returns an empty
 * map when the user switched `watchlistBadges` off.
 */
export async function fetchWatchlistScores(
  videos: ReadonlyArray<WatchlistRequestVideo>,
  sendMessage: (msg: RuntimeMessage) => Promise<unknown>
): Promise<Record<string, WatchlistScoreView>> {
  const unique: WatchlistRequestVideo[] = [];
  const seen = new Set<string>();
  for (const v of videos) {
    if (!v?.videoId || seen.has(v.videoId)) continue;
    seen.add(v.videoId);
    unique.push(v);
  }
  const out: Record<string, WatchlistScoreView> = {};
  for (let i = 0; i < unique.length; i += WATCHLIST_BATCH_MAX) {
    const batch = unique.slice(i, i + WATCHLIST_BATCH_MAX);
    try {
      const res = (await sendMessage({ type: 'WATCHLIST_SCORE', videos: batch })) as
        | { ok?: boolean; enabled?: boolean; scores?: Record<string, WatchlistScoreView> }
        | undefined;
      if (res?.enabled === false) return {};
      for (const v of batch) {
        const score = res?.scores?.[v.videoId];
        if (score) out[v.videoId] = score;
      }
    } catch {
      // Leave this batch unscored.
    }
  }
  return out;
}

/** The tab key can stay identical across Spaces. Only the current request may publish scores. */
export function createTabWatchlist() {
  let scores: Record<string, WatchlistScoreView> = {};
  let current: { key: string } | null = null;
  return {
    score(videoId: string) {
      return scores[videoId];
    },
    invalidate() {
      current = null;
      scores = {};
    },
    async refresh(key: string, fetchScores: () => Promise<Record<string, WatchlistScoreView>>, render: () => void) {
      if (current?.key === key) return;
      const request = { key };
      current = request;
      const next = await fetchScores();
      if (current !== request) return;
      const changed = JSON.stringify(scores) !== JSON.stringify(next);
      scores = next;
      if (changed) render();
    },
  };
}
