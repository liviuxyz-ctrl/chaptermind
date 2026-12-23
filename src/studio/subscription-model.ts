import type { KnowledgeEntry, WatchStatus } from '../shared/types';
import { effectiveWatchStatus, WATCH_STATUSES } from '../shared/watch-status';
import { extractYouTubeVideoId } from '../shared/youtube-url';

export type Channel = { url: string; name: string };
export type ChannelList = { id: string; name: string; channels: Channel[] };
// A list is referenced by ID so adding/removing bookmarks changes its feed immediately.
// No URL or list means a title filter across the whole Space.
export interface Subscription extends Channel {
  id: string;
  terms: string;
  until: string;
  listId?: string;
}

export interface SubscriptionData {
  revision: number;
  rules: Subscription[];
  lists: ChannelList[];
  history: string[];
}

export function emptySubscriptions(): SubscriptionData {
  return {
    revision: 0,
    rules: [],
    lists: [{ id: 'shortlist', name: 'Shortlist', channels: [] }],
    history: [],
  };
}

const hosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

function youtubeUrl(raw: string, short = false): URL | undefined {
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return;
    if (hosts.has(url.hostname) || (short && url.hostname === 'youtu.be')) return url;
  } catch {
    /* Invalid links are never opened or exported. */
  }
}

export function channelUrl(input: string): string {
  if (typeof input !== 'string') return '';
  const value = input.trim();
  const raw =
    value.startsWith('@') || value.startsWith('/')
      ? 'https://www.youtube.com/' + value.replace(/^\//, '')
      : value.replace(/^((?:www\.|m\.)?youtube\.com\/)/i, 'https://$1');
  const url = youtubeUrl(raw);
  if (!url) return '';
  let path: string;
  try {
    path = decodeURIComponent(url.pathname)
      .normalize('NFC')
      .replace(/\/(videos|featured|shorts|streams|playlists|about)?\/?$/, '');
  } catch {
    return '';
  }
  if (/^\/@[\p{L}\p{M}\p{N}._-]{1,60}$/u.test(path)) path = path.toLowerCase();
  else if (
    !/^\/channel\/UC[\w-]{22}$/.test(path) &&
    !/^\/(c|user)\/[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}._-]{0,99}$/u.test(path)
  )
    return '';
  return 'https://www.youtube.com' + path;
}

export function localDay(now = new Date()): string {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function active(rule: Subscription, day: string): boolean {
  return !rule.until || rule.until >= day;
}

export function phrases(terms: string): string[] {
  const unique = new Map<string, string>();
  for (const phrase of terms
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    if (!unique.has(phrase.toLowerCase())) unique.set(phrase.toLowerCase(), phrase);
  }
  return [...unique.values()];
}

export function sameSubscription(a: Subscription, b: Subscription): boolean {
  const key = (s: Subscription) => phrases(s.terms.toLowerCase()).sort().join(',');
  return a.url === b.url && a.listId === b.listId && key(a) === key(b);
}

export function subscriptionMatcher(rule: Subscription, lists: ChannelList[], day: string) {
  const urls = rule.listId
    ? new Set(lists.find((l) => l.id === rule.listId)?.channels.map((c) => c.url))
    : null;
  const terms = phrases(rule.terms.toLowerCase());
  const enabled = active(rule, day);
  return (entry: Pick<KnowledgeEntry, 'title' | 'channelUrl'>): boolean => {
    if (!enabled || (rule.url && entry.channelUrl !== rule.url) || (urls && !urls.has(entry.channelUrl)))
      return false;
    return !terms.length || terms.some((t) => entry.title.toLowerCase().includes(t));
  };
}

export function followedUrls(data: SubscriptionData, day: string): string[] {
  const urls = new Set<string>();
  for (const rule of data.rules) {
    if (!active(rule, day)) continue;
    if (rule.url) urls.add(rule.url);
    if (rule.listId) data.lists.find((l) => l.id === rule.listId)?.channels.forEach((c) => urls.add(c.url));
  }
  return [...urls];
}

export type FeedStatus = WatchStatus | 'progress' | 'played' | 'unknown';

export function feedStatus(
  v: Pick<KnowledgeEntry, 'videoId' | 'watchStatus' | 'watchedSec' | 'watchedPercent'>,
  played: ReadonlySet<string>
): FeedStatus {
  const status = effectiveWatchStatus(v);
  if (status !== 'unwatched') return status;
  if ((v.watchedSec ?? 0) > 0 || (v.watchedPercent ?? 0) > 0) return 'progress';
  if (v.watchStatus && WATCH_STATUSES.includes(v.watchStatus)) return 'unwatched';
  return played.has(v.videoId) ? 'played' : 'unknown';
}

export const HISTORY_LIMIT = 60 * 1024 * 1024;

// Never retain the file, timestamps, titles, other accounts' videos or unmatched IDs.
export function historyMatches(rows: unknown, saved: ReadonlySet<string>): string[] {
  if (!Array.isArray(rows)) throw new Error('Choose a YouTube watch-history.json file.');
  const result = new Set<string>();
  for (const row of rows) {
    const raw = row?.titleUrl ?? row?.url;
    if (typeof raw !== 'string') continue;
    const url = youtubeUrl(raw, true);
    if (!url || (url.hostname !== 'youtu.be' && !/^\/(watch\/?$|shorts\/|live\/|embed\/)/.test(url.pathname)))
      continue;
    const id = extractYouTubeVideoId(url.href);
    if (id && saved.has(id)) result.add(id);
  }
  return [...result];
}
