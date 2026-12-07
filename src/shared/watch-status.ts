/**
 * Pure watch-triage & playback-progress helpers for Library videos.
 * States: unwatched (default) | want (starred/important) | watched | tldr_only.
 */
import type { KnowledgeEntry, WatchStatus } from './types';

export const WATCH_STATUSES: readonly WatchStatus[] = ['unwatched', 'want', 'watched', 'tldr_only'];
/** Auto-mark a video as watched once playback reaches this percentage. */
export const WATCHED_AUTO_THRESHOLD_PCT = 80;

export function normalizeWatchStatus(raw: unknown): WatchStatus {
  return typeof raw === 'string' && (WATCH_STATUSES as readonly string[]).includes(raw)
    ? (raw as WatchStatus)
    : 'unwatched';
}

export function effectiveWatchStatus(
  entry: Pick<KnowledgeEntry, 'watchStatus' | 'watchedPercent'>
): WatchStatus {
  if (entry.watchStatus && (WATCH_STATUSES as readonly string[]).includes(entry.watchStatus)) {
    return entry.watchStatus;
  }
  if (typeof entry.watchedPercent === 'number' && entry.watchedPercent >= WATCHED_AUTO_THRESHOLD_PCT) {
    return 'watched';
  }
  return 'unwatched';
}

export function nextWatchStatus(current: WatchStatus): WatchStatus {
  const idx = WATCH_STATUSES.indexOf(current);
  return WATCH_STATUSES[(idx + 1) % WATCH_STATUSES.length]!;
}

export interface WatchProgressUpdate {
  watchedSec: number;
  watchedPercent: number;
  watchStatus: WatchStatus;
  changed: boolean;
}

/**
 * Compute updated watch progress for a saved video.
 * - Never overwrites an explicit `tldr_only` or downgrades `watched`.
 * - Only marks `changed: true` when progress moved meaningfully (>= 5% or >= 30s) or status flipped.
 */
export function computeWatchProgressUpdate(
  entry: Pick<KnowledgeEntry, 'watchStatus' | 'watchedSec' | 'watchedPercent' | 'durationSec'>,
  currentTimeSec: number,
  durationSec: number
): WatchProgressUpdate {
  const safeDur = Math.max(
    Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
    Number.isFinite(entry.durationSec) && entry.durationSec > 0 ? entry.durationSec : 0
  );
  const safeCur = Number.isFinite(currentTimeSec) && currentTimeSec > 0 ? Math.floor(currentTimeSec) : 0;
  const prevSec = typeof entry.watchedSec === 'number' && Number.isFinite(entry.watchedSec) ? entry.watchedSec : 0;
  const prevPct =
    typeof entry.watchedPercent === 'number' && Number.isFinite(entry.watchedPercent) ? entry.watchedPercent : 0;
  const prevStatus = effectiveWatchStatus(entry);

  if (safeDur <= 0 || safeCur < 5) {
    return { watchedSec: prevSec, watchedPercent: prevPct, watchStatus: prevStatus, changed: false };
  }

  const nextSec = Math.max(prevSec, Math.min(Math.round(safeDur), safeCur));
  const nextPct = Math.max(prevPct, Math.min(100, Math.round((nextSec / safeDur) * 100)));

  let nextStatus: WatchStatus = prevStatus;
  if (nextPct >= WATCHED_AUTO_THRESHOLD_PCT && prevStatus !== 'tldr_only' && prevStatus !== 'watched') {
    nextStatus = 'watched';
  }

  const changed =
    nextStatus !== prevStatus ||
    nextPct - prevPct >= 5 ||
    (prevPct === 0 && nextPct >= 2) ||
    nextSec - prevSec >= 45;

  return { watchedSec: nextSec, watchedPercent: nextPct, watchStatus: nextStatus, changed };
}

export interface WatchStatusCounts {
  all: number;
  want: number;
  unwatched: number;
  watched: number;
  tldr_only: number;
}

export function countByWatchStatus(
  entries: ReadonlyArray<Pick<KnowledgeEntry, 'watchStatus' | 'watchedPercent'>>
): WatchStatusCounts {
  const counts: WatchStatusCounts = { all: entries.length, want: 0, unwatched: 0, watched: 0, tldr_only: 0 };
  for (const e of entries) {
    counts[effectiveWatchStatus(e)] += 1;
  }
  return counts;
}
