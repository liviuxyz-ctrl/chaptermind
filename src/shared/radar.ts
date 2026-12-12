import { matchTopics } from './interests';
import { resolveEntrySpaceId, type Space } from './spaces';
import type { KnowledgeEntry } from './types';
import {
  buildWatchlistLibraryIndex,
  scoreVideoForWatchlist,
  toPageSafeWatchlistView,
  toWatchlistScoreView,
  WATCHLIST_LIMITS,
  type WatchlistScore,
} from './watchlist';

export interface RadarCandidate {
  videoId: string;
  title: string;
  publishedAt: string | null;
  description?: string;
  channelName?: string;
}

export interface RadarPick {
  videoId: string;
  title: string;
  publishedAt: string | null;
  reason: string;
  mayUpdate: boolean;
}

export interface RadarInput {
  spaceId: string;
  spaces: readonly Space[];
  now: number;
  topicsCare: readonly string[];
  topicsIgnore: readonly string[];
  entries: readonly KnowledgeEntry[];
  candidates: readonly RadarCandidate[];
}

interface Eligible {
  pick: RadarPick;
  match: boolean;
}

function publicationDay(day: string | null, now: number): string | null {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const time = Date.parse(day);
  // Date.parse can roll an impossible day into the next month.
  return time <= now && new Date(time).toISOString().startsWith(day) ? day : null;
}

function newest(a: Eligible, b: Eligible): number {
  const left = a.pick.publishedAt ?? '';
  const right = b.pick.publishedAt ?? '';
  if (left !== right) return left > right ? -1 : 1;
  return a.pick.videoId < b.pick.videoId ? -1 : a.pick.videoId > b.pick.videoId ? 1 : 0;
}

function sameMetadata(a: RadarCandidate, b: RadarCandidate): boolean {
  return a.title === b.title && a.publishedAt === b.publishedAt &&
    a.description === b.description && a.channelName === b.channelName;
}

// Retain the signal without exposing saved titles, topic strings or library counts.
function explain(score: WatchlistScore): string {
  if (score.level === 'maybe' && score.matchedTopics.length) {
    return 'Channel or description mentions a priority topic';
  }
  return toPageSafeWatchlistView(toWatchlistScoreView(score)).reason;
}

/** Rank one caller-supplied, bounded snapshot. Counts account for each input row once. */
export function rankRadar(input: RadarInput) {
  const { spaceId, spaces, entries, candidates, topicsCare, topicsIgnore, now } = input;
  const exclusions = { ignored: 0, noSignal: 0, duplicate: 0, invalid: 0, belowCut: 0 };
  const eligible: Eligible[] = [];
  if (!spaceId.trim() || spaceId === 'all' || !spaces.some((s) => s.id === spaceId) || !Number.isFinite(now)) {
    exclusions.invalid = candidates.length;
    return { shortlist: [], newestFirst: [], nextEligible: null, exclusions };
  }

  const scoped = entries.filter((entry) => {
    if (entry.trashedAt || entry.stance === 'exclude') return false;
    return (entry.spaceId?.trim() || resolveEntrySpaceId(entry, spaces)) === spaceId;
  });
  const libraryIndex = buildWatchlistLibraryIndex(scoped, spaceId);
  const groups = new Map<string, RadarCandidate[]>();
  for (const row of candidates) {
    if (typeof row?.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(row.videoId)) {
      exclusions.invalid++;
      continue;
    }
    const group = groups.get(row.videoId);
    if (group) group.push(row);
    else groups.set(row.videoId, [row]);
  }

  for (const [videoId, rows] of groups) {
    const row = rows[0]!;
    if (typeof row.title !== 'string' || !row.title.trim() || rows.some((r) => !sameMetadata(row, r))) {
      // A conflict invalidates the entire group, including any repeated variants.
      exclusions.invalid += rows.length;
      continue;
    }
    exclusions.duplicate += rows.length - 1;
    const { description, channelName } = row;
    const title = row.title.trim();
    // A mute beyond the scorer's clipping boundary must still win.
    if (matchTopics(title.toLowerCase(), topicsIgnore).length) {
      exclusions.ignored++;
      continue;
    }
    const score = scoreVideoForWatchlist(
      { videoId, title, description, channelName },
      { topicsCare, topicsIgnore, libraryIndex, now }
    );
    if (score.level === 'ignored' || score.level === 'none') {
      exclusions[score.level === 'ignored' ? 'ignored' : 'noSignal']++;
      continue;
    }
    eligible.push({
      match: score.level === 'match',
      pick: {
        videoId,
        title: title.slice(0, WATCHLIST_LIMITS.title),
        publishedAt: publicationDay(row.publishedAt, now),
        reason: explain(score),
        mayUpdate: score.mayUpdate,
      },
    });
  }

  const newestFirst = [...eligible].sort(newest).slice(0, 5).map((item) => item.pick);
  eligible.sort((a, b) => Number(b.match) - Number(a.match) ||
    Number(b.pick.mayUpdate) - Number(a.pick.mayUpdate) || newest(a, b));
  const shortlist = eligible.slice(0, 5).map((item) => item.pick);
  exclusions.belowCut = eligible.length - shortlist.length;
  return { shortlist, newestFirst, nextEligible: eligible[5]?.pick ?? null, exclusions };
}
