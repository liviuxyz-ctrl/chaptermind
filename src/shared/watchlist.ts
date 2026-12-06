/**
 * Topic watchlist (F2, docs/review/03-roadmap.md §3). Pure and deterministic: no AI call, no I/O.
 *
 * Given a video's cheap metadata (title, channel, optionally description / chapter titles /
 * transcript sample) it says whether the video
 *   - matches a topic the user starred (`settings.topicsCare`)          -> level 'match'
 *   - is about something already in the Library (shared entity / model) -> level 'maybe'
 *   - may update something the user saved (update cue in the title AND a
 *     saved entity named in the title)                                  -> level 'match'
 *   - matches a topic the user muted (`settings.topicsIgnore`)          -> level 'ignored'
 *
 * Conflict rule: an ignored topic wins over a care topic and over Library matches, exactly like
 * chapter relevance in interests.ts (ignore is checked before care). The care topics that also
 * matched are kept in the reason ("also matches ...") so the conflict is visible to the user.
 *
 * Where topics are looked for: a care topic found in the title or chapter titles is a 'match';
 * one found only in the description / transcript sample is a 'maybe' ("Mentions: ..."). Ignored
 * topics are only looked for in the title and chapter titles, so a passing mention in a
 * description never mutes a video.
 *
 * "May update what you saved" is never stated as a contradiction: it is a hint, worded as such.
 */
import type { KnowledgeEntry } from './types';
import { matchTopics } from './interests';

export type WatchlistLevel = 'match' | 'maybe' | 'none' | 'ignored';

export interface WatchlistVideoInput {
  /** When given, the Library entry for the same video is never reported as related. */
  videoId?: string;
  title: string;
  channelName?: string;
  description?: string;
  chapterTitles?: string[];
  transcriptSample?: string;
}

export interface WatchlistRelatedEntry {
  videoId: string;
  title: string;
  reason: string;
}

export interface WatchlistScore {
  level: WatchlistLevel;
  matchedTopics: string[];
  relatedEntries: WatchlistRelatedEntry[];
  reason: string;
  /** True when the title carries an update cue and names something already saved. */
  mayUpdate: boolean;
}

export interface WatchlistLibraryItem {
  videoId: string;
  title: string;
  savedAt: number;
  /** Strong terms: entity names and model-like names from key takeaways (normalised). */
  entities: string[];
  /** Weak terms: tags (normalised, generic tags dropped). */
  tags: string[];
}

export interface WatchlistLibraryIndex {
  /** Version stamp of the Library the index was built from (opaque to this module). */
  version: string;
  items: WatchlistLibraryItem[];
}

export interface WatchlistOptions {
  topicsCare: readonly string[];
  topicsIgnore: readonly string[];
  libraryIndex: WatchlistLibraryIndex | null;
  /** Clock for the recency note; defaults to Date.now(). */
  now?: number;
}

/** Input bounds: long inputs are truncated, never rejected. */
export const WATCHLIST_LIMITS = {
  title: 300,
  channelName: 120,
  description: 2000,
  chapterTitles: 50,
  chapterTitle: 160,
  transcriptSample: 4000,
  topics: 100,
  matchedTopics: 5,
  relatedEntries: 3,
  reason: 160,
  indexEntries: 500,
  termsPerEntry: 24,
  termLength: 60,
} as const;

/** Tags too generic to say two videos share a subject. */
const GENERIC_TAGS = new Set([
  'ai', 'llm', 'llms', 'tech', 'technology', 'news', 'video', 'videos', 'youtube', 'tutorial',
  'review', 'general', 'misc', 'update', 'updates', 'coding', 'programming', 'software', 'demo',
  'clip highlight', 'artificial intelligence', 'machine learning', 'ml', 'open source', 'tools',
  'productivity', 'release', 'new',
]);

/**
 * Comparative / update cues. Only checked in the title. Deliberately excludes very weak words
 * ("best", "how") to stay conservative.
 */
const UPDATE_CUE =
  /\b(vs\.?|versus|new|newer|update[sd]?|wrong|debunk(?:ed|s|ing)?|replaces?|replaced|replacing|beats?|better than|worse than|outdated|obsolete|no longer|changed?|changes|upgrade[sd]?|released?|launch(?:es|ed)?|finally|killer|instead of|myths?|actually)\b/i;

/** Model-like names inside free text: "GLM 5.4", "GPT-5", "Llama 3.1", "Qwen3". */
const MODEL_NAME = /\b([A-Z][A-Za-z]{1,15}(?:[- ]?\d+(?:\.\d+)*[A-Za-z]?))\b/g;

/** Capitalised words followed by a number that are not product names ("In 2024", "Step 3"). */
const NOT_A_MODEL = new Set([
  'in', 'on', 'at', 'by', 'the', 'of', 'to', 'for', 'from', 'since', 'until', 'top', 'step',
  'part', 'chapter', 'version', 'page', 'day', 'days', 'week', 'weeks', 'year', 'years', 'month',
  'months', 'about', 'over', 'under', 'up', 'only', 'around', 'and', 'or', 'with', 'after',
  'before', 'is', 'was', 'all', 'its', 'it', 'than', 'level', 'phase', 'episode', 'ep', 'no',
  'number', 'section', 'figure', 'table',
]);

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** Lower-case, punctuation to spaces (keeps . + # inside tokens), single-spaced, space-padded. */
export function normalizeForMatch(text: string): string {
  const body = text
    .toLowerCase()
    .replace(/[^a-z0-9.+#]+/g, ' ')
    .replace(/(^|\s)[.]+|[.]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return body ? ` ${body} ` : ' ';
}

function normalizeTerm(raw: string): string {
  return normalizeForMatch(raw.slice(0, WATCHLIST_LIMITS.termLength)).trim();
}

function containsTerm(paddedHaystack: string, term: string): boolean {
  return term.length >= 3 && paddedHaystack.includes(` ${term} `);
}

/** Builds the compact Library index (active entries only, most recently saved first, bounded). */
export function buildWatchlistLibraryIndex(
  entries: readonly KnowledgeEntry[],
  version: string,
  maxEntries: number = WATCHLIST_LIMITS.indexEntries
): WatchlistLibraryIndex {
  const active = entries
    .filter((e) => e && typeof e.videoId === 'string' && !e.trashedAt)
    .slice()
    .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0))
    .slice(0, Math.max(0, maxEntries));

  const items: WatchlistLibraryItem[] = active.map((entry) => {
    const entities = new Set<string>();
    for (const en of entry.entities ?? []) {
      const term = normalizeTerm(String(en?.name ?? ''));
      if (term.length >= 3) entities.add(term);
    }
    for (const tk of entry.keyTakeaways ?? []) {
      const text = String(tk?.text ?? '').slice(0, 400);
      for (const m of text.matchAll(MODEL_NAME)) {
        const name = m[1] ?? '';
        const word = (name.match(/^[A-Za-z]+/)?.[0] ?? '').toLowerCase();
        if (NOT_A_MODEL.has(word)) continue;
        const term = normalizeTerm(name);
        if (term.length >= 3) entities.add(term);
      }
    }
    const tags = new Set<string>();
    for (const tag of entry.tags ?? []) {
      const term = normalizeTerm(String(tag).replace(/[-_]+/g, ' '));
      if (term.length >= 3 && !GENERIC_TAGS.has(term)) tags.add(term);
    }
    return {
      videoId: entry.videoId,
      title: clip(entry.title, WATCHLIST_LIMITS.title) || entry.videoId,
      savedAt: typeof entry.savedAt === 'number' ? entry.savedAt : 0,
      entities: [...entities].slice(0, WATCHLIST_LIMITS.termsPerEntry),
      tags: [...tags].slice(0, WATCHLIST_LIMITS.termsPerEntry),
    };
  });
  return { version, items };
}

function relativeAge(savedAt: number, now: number): string {
  const days = Math.floor(Math.max(0, now - savedAt) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? '1 month ago' : `${months} months ago`;
}

function displayTerm(term: string): string {
  return term.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function capReason(text: string): string {
  return text.length <= WATCHLIST_LIMITS.reason ? text : `${text.slice(0, WATCHLIST_LIMITS.reason - 1)}…`;
}

interface LibraryHit {
  item: WatchlistLibraryItem;
  entities: string[];
  titleEntities: string[];
  tags: string[];
  strength: number;
}

function findLibraryHits(
  video: { id?: string; padded: string; paddedTitle: string },
  index: WatchlistLibraryIndex | null
): LibraryHit[] {
  if (!index || index.items.length === 0) return [];
  const hits: LibraryHit[] = [];
  for (const item of index.items) {
    if (video.id && item.videoId === video.id) continue;
    const entities = item.entities.filter((t) => containsTerm(video.padded, t));
    const titleEntities = entities.filter((t) => containsTerm(video.paddedTitle, t));
    const tags = item.tags.filter((t) => containsTerm(video.padded, t));
    // One shared entity, or two shared (non-generic) tags, makes an entry related.
    if (entities.length === 0 && tags.length < 2) continue;
    const strength = entities.length * 3 + titleEntities.length * 2 + tags.length;
    hits.push({ item, entities, titleEntities, tags, strength });
  }
  hits.sort((a, b) => b.strength - a.strength || b.item.savedAt - a.item.savedAt);
  return hits;
}

/** Scores one video. Deterministic for the same input and `options.now`. */
export function scoreVideoForWatchlist(input: WatchlistVideoInput, options: WatchlistOptions): WatchlistScore {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const title = clip(input.title, WATCHLIST_LIMITS.title);
  const channel = clip(input.channelName, WATCHLIST_LIMITS.channelName);
  const description = clip(input.description, WATCHLIST_LIMITS.description);
  const chapterTitles = (Array.isArray(input.chapterTitles) ? input.chapterTitles : [])
    .slice(0, WATCHLIST_LIMITS.chapterTitles)
    .map((t) => clip(t, WATCHLIST_LIMITS.chapterTitle));
  const transcript = clip(input.transcriptSample, WATCHLIST_LIMITS.transcriptSample);
  const care = (options.topicsCare ?? []).slice(0, WATCHLIST_LIMITS.topics);
  const ignore = (options.topicsIgnore ?? []).slice(0, WATCHLIST_LIMITS.topics);

  const primaryText = [title, ...chapterTitles].join(' \n ').toLowerCase();
  const secondaryText = [channel, description, transcript].join(' \n ').toLowerCase();

  const ignoredTopics = matchTopics(primaryText, ignore).slice(0, WATCHLIST_LIMITS.matchedTopics);
  const carePrimary = matchTopics(primaryText, care);
  const careSecondary = matchTopics(secondaryText, care).filter((t) => !carePrimary.includes(t));

  const padded = normalizeForMatch([title, channel, description, ...chapterTitles, transcript].join(' \n '));
  const paddedTitle = normalizeForMatch(title);
  const hits = findLibraryHits({ id: input.videoId, padded, paddedTitle }, options.libraryIndex);

  const hasUpdateCue = UPDATE_CUE.test(title);
  const updateHits = hasUpdateCue ? hits.filter((h) => h.titleEntities.length > 0) : [];
  const mayUpdate = updateHits.length > 0;

  const relatedSource = mayUpdate ? [...updateHits, ...hits.filter((h) => !updateHits.includes(h))] : hits;
  const relatedEntries: WatchlistRelatedEntry[] = relatedSource
    .slice(0, WATCHLIST_LIMITS.relatedEntries)
    .map((h) => {
      const shared = (h.entities.length > 0 ? h.entities : h.tags).slice(0, 2).map(displayTerm).join(', ');
      const prefix = mayUpdate && updateHits.includes(h) ? 'May update: shares' : 'Shares';
      return { videoId: h.item.videoId, title: h.item.title, reason: `${prefix} ${shared}` };
    });

  // Library note: "You saved 2 videos about GLM 5.4 (latest 3 days ago)".
  let libraryNote = '';
  if (hits.length > 0) {
    const top = hits[0]!;
    const term = top.entities[0] ?? top.tags[0] ?? '';
    const about = hits.filter((h) => h.entities.includes(term) || h.tags.includes(term));
    const latest = about.reduce((m, h) => Math.max(m, h.item.savedAt), 0);
    const n = about.length;
    libraryNote = `You saved ${n} video${n === 1 ? '' : 's'} about ${displayTerm(term)} (latest ${relativeAge(latest, now)})`;
  }

  if (ignoredTopics.length > 0) {
    const also = carePrimary.length > 0 ? `; also matches ${carePrimary.slice(0, 2).join(', ')}` : '';
    return {
      level: 'ignored',
      matchedTopics: ignoredTopics,
      relatedEntries,
      reason: capReason(`Skip topic: ${ignoredTopics.slice(0, 2).join(', ')}${also}`),
      mayUpdate,
    };
  }

  if (carePrimary.length > 0) {
    const parts = [`Matches: ${carePrimary.slice(0, 3).join(', ')}`];
    if (mayUpdate) parts.push(`may update what you saved: ${updateHits[0]!.item.title}`);
    else if (libraryNote) parts.push(libraryNote);
    return {
      level: 'match',
      matchedTopics: carePrimary.slice(0, WATCHLIST_LIMITS.matchedTopics),
      relatedEntries,
      reason: capReason(parts.join(' · ')),
      mayUpdate,
    };
  }

  if (mayUpdate) {
    return {
      level: 'match',
      matchedTopics: [],
      relatedEntries,
      reason: capReason(`May update what you saved: ${updateHits[0]!.item.title}`),
      mayUpdate,
    };
  }

  if (careSecondary.length > 0 || hits.length > 0) {
    const parts: string[] = [];
    if (careSecondary.length > 0) parts.push(`Mentions: ${careSecondary.slice(0, 3).join(', ')}`);
    if (libraryNote) parts.push(libraryNote);
    return {
      level: 'maybe',
      matchedTopics: careSecondary.slice(0, WATCHLIST_LIMITS.matchedTopics),
      relatedEntries,
      reason: capReason(parts.join(' · ')),
      mayUpdate: false,
    };
  }

  return { level: 'none', matchedTopics: [], relatedEntries: [], reason: '', mayUpdate: false };
}

/** What the service worker sends back per video: no transcripts, no ids beyond the video's own. */
export interface WatchlistScoreView {
  level: WatchlistLevel;
  matchedTopics: string[];
  reason: string;
  relatedTitles: string[];
  mayUpdate: boolean;
}

export function toWatchlistScoreView(score: WatchlistScore): WatchlistScoreView {
  return {
    level: score.level,
    matchedTopics: score.matchedTopics.slice(0, WATCHLIST_LIMITS.matchedTopics),
    reason: capReason(score.reason),
    relatedTitles: score.relatedEntries.map((r) => r.title.slice(0, 120)).slice(0, WATCHLIST_LIMITS.relatedEntries),
    mayUpdate: score.mayUpdate,
  };
}

/**
 * The view sent to the YouTube content script. The badge's title/aria-label live in youtube.com's
 * DOM, where page scripts can read them, so nothing from the Library or the user's topic lists may
 * appear: saved titles, topic names and counts are replaced by a generic label chosen from the
 * level (and the mayUpdate flag, so the badge keeps its "May update" wording).
 */
export function toPageSafeWatchlistView(view: WatchlistScoreView): WatchlistScoreView {
  let reason = '';
  if (view.level === 'ignored') reason = 'Skip topic';
  else if (view.level === 'match') reason = view.mayUpdate ? 'May update something in your Library' : 'Matches your topics';
  else if (view.level === 'maybe') reason = 'Related to your Library';
  return { level: view.level, matchedTopics: [], reason, relatedTitles: [], mayUpdate: view.mayUpdate };
}

export interface WatchlistBadgeModel {
  /** Short visible text. */
  label: string;
  /** Tone class suffix: `is-match`, `is-update`, `is-maybe`, `is-ignored`. */
  tone: 'match' | 'update' | 'maybe' | 'ignored';
  /** Tooltip and aria-label, e.g. "Matches: coding agents". */
  title: string;
}

function shortLabel(text: string, max = 18): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Shared badge model for the thumbnail badge and the panel pill. `null` means no badge. */
export function describeWatchlistBadge(score: WatchlistScoreView | null | undefined): WatchlistBadgeModel | null {
  if (!score || score.level === 'none') return null;
  const reason = score.reason || '';
  if (score.level === 'ignored') {
    return { label: 'Skip topic', tone: 'ignored', title: `ChapterMind: ${reason || 'Skip topic'}` };
  }
  if (score.level === 'match') {
    if (score.matchedTopics.length > 0) {
      return { label: `★ ${shortLabel(score.matchedTopics[0]!)}`, tone: 'match', title: `ChapterMind: ${reason}` };
    }
    if (score.mayUpdate) return { label: 'May update', tone: 'update', title: `ChapterMind: ${reason}` };
    // A topic match whose topic names were withheld (page-safe view).
    return { label: '★ Your topic', tone: 'match', title: `ChapterMind: ${reason || 'Matches your topics'}` };
  }
  return { label: 'Related', tone: 'maybe', title: `ChapterMind: ${reason || 'Related to your Library'}` };
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export const WATCHLIST_BATCH_MAX = 50;

export interface WatchlistRequestVideo {
  videoId: string;
  title: string;
  channelName?: string;
}

/** Validates, de-duplicates and caps a WATCHLIST_SCORE batch (untrusted content-script input). */
export function sanitizeWatchlistRequest(videos: unknown): WatchlistRequestVideo[] {
  if (!Array.isArray(videos)) return [];
  const seen = new Set<string>();
  const out: WatchlistRequestVideo[] = [];
  for (const raw of videos) {
    if (out.length >= WATCHLIST_BATCH_MAX) break;
    if (!raw || typeof raw !== 'object') continue;
    const v = raw as Record<string, unknown>;
    const videoId = typeof v.videoId === 'string' ? v.videoId : '';
    if (!VIDEO_ID_RE.test(videoId) || seen.has(videoId)) continue;
    const title = clip(v.title, WATCHLIST_LIMITS.title).trim();
    if (!title) continue;
    seen.add(videoId);
    const channelName = clip(v.channelName, WATCHLIST_LIMITS.channelName).trim();
    out.push(channelName ? { videoId, title, channelName } : { videoId, title });
  }
  return out;
}
