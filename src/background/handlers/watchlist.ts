/** Topic watchlist (F2): batch-scores videos against care/ignore topics and a cached Library index. */

import {
  ACTIVE_SPACE_STORAGE_KEY,
  SPACES_STORAGE_KEY,
  cloneDefaultSpaces,
  resolveEntrySpaceId,
  sanitizeSpace,
} from '../../shared/spaces';
import { HOME_RADAR_KEY, homePicks } from '../../shared/home-radar';
import { loadChannel } from '../../shared/channel';
import { WATCHLIST_REVISION_KEY } from '../../shared/watchlist-scope';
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

// Read scope and revision together. Only absent settings mean first use: a failed read or
// a deleted selection must never silently select the first Space.
async function readScope() {
  const stored = await chrome.storage.local.get([SPACES_STORAGE_KEY, ACTIVE_SPACE_STORAGE_KEY, WATCHLIST_REVISION_KEY]);
  const raw: unknown = stored[SPACES_STORAGE_KEY];
  if (raw !== undefined && !Array.isArray(raw)) return null;
  const spaces = raw === undefined ? cloneDefaultSpaces() : [];
  for (const item of raw ?? []) {
    const space = sanitizeSpace(item);
    if (!space) return null;
    spaces.push(space);
  }
  if (!spaces.length) return null;
  const selected = stored[ACTIVE_SPACE_STORAGE_KEY];
  const id = selected === undefined ? spaces[0]?.id : typeof selected === 'string' && selected.trim();
  if (!id || id === 'all' || !spaces.some((space) => space.id === id)) return null;
  // Legacy resolution also depends on membership and which Space comes first.
  return { id, spaces, key: JSON.stringify([id, spaces.map((space) => space.id), stored[WATCHLIST_REVISION_KEY]]) };
}

let cachedIndex: WatchlistLibraryIndex | null = null;
let inFlight: { version: string; promise: Promise<WatchlistLibraryIndex> } | null = null;

export async function getWatchlistLibraryIndex(): Promise<WatchlistLibraryIndex> {
  const empty = () => buildWatchlistLibraryIndex([], '');
  try {
    const signature = await getLibrarySignature();
    const scope = await readScope();
    if (!scope) return empty();
    const version = JSON.stringify([scope.key, signature]);
    if (cachedIndex?.version === version) return cachedIndex;
    if (inFlight?.version === version) return await inFlight.promise;
    const promise = getAllEntries()
      .then(async (entries) => {
        if ((await readScope())?.key !== scope.key) return empty();
        const eligible = entries.filter((entry) => {
          if (entry.trashedAt || entry.stance === 'exclude') return false;
          // Only legacy entries may fall back to category or the first Space.
          return (entry.spaceId?.trim() || resolveEntrySpaceId(entry, scope.spaces)) === scope.id;
        });
        const index = buildWatchlistLibraryIndex(eligible, version);
        if (inFlight?.promise === promise) cachedIndex = index;
        return index;
      })
      .finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
    inFlight = { version, promise };
    return await promise;
  } catch {
    // Topic-only scoring remains available when storage is unavailable.
    return empty();
  }
}

/** Drops the cached index (tests; future explicit invalidation on Library writes). */
export function resetWatchlistIndexCache(): void {
  cachedIndex = null;
  inFlight = null;
}

export const watchlistHandlers = {
  HOME_RADAR_GET: async (_msg, { sender, senderContext }) => {
    if (senderContext.kind !== 'youtube' || sender.frameId !== 0 || !sender.tab || sender.tab.incognito) return [];
    try {
      for (const address of [sender.tab.url, sender.url ?? sender.tab.url]) {
        const url = new URL(address ?? '');
        if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/' || url.searchParams.has('cm_headless')) return [];
      }
      const enabled = async () => (await chrome.storage.local.get(HOME_RADAR_KEY))[HOME_RADAR_KEY] === true;
      if (!await enabled()) return [];
      const scope = await readScope();
      if (!scope) return [];
      const allowsHome = (s: Awaited<ReturnType<typeof loadSettings>>) =>
        s.inPageHudEnabled && s.watchlistBadges && (s.workFocusMode ?? 'off') === 'off';
      if (!allowsHome(await loadSettings())) return [];
      const source = await loadChannel(scope.id);
      if ((await readScope())?.key !== scope.key || !await enabled()) return [];
      const settings = await loadSettings();
      if (!allowsHome(settings)) return [];
      return homePicks(source, {
        spaces: scope.spaces, spaceId: scope.id, now: Date.now(),
        topicsCare: settings.topicsCare, topicsIgnore: settings.topicsIgnore,
      });
    } catch { return []; }
  },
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
