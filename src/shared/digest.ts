/**
 * F3 Weekly digest: a deterministic summary of what was saved to the Library in a period, grouped by
 * category, with new entities and "possible updates" (an entity saved before that shows up again).
 * Pure: no chrome.*, no clock reads (pass `now`). Trashed entries are always excluded.
 */
import type { EntityType, KnowledgeEntry } from './types';
import { normalizeCategoryPath } from './kb-storage';
import { escapeMarkdownInline } from './markdown-escape';
import { buildYouTubeTimestampUrl, formatTimestampLabel } from './youtube-url';

export type DigestPreset = 'this_week' | 'last_week' | 'last_30_days';
export const DIGEST_PRESETS: readonly DigestPreset[] = ['this_week', 'last_week', 'last_30_days'];

export const DIGEST_LIMITS = {
  entries: 200,
  takeawaysPerEntry: 3,
  newEntities: 30,
  possibleUpdates: 20,
  tldrChars: 400,
  takeawayChars: 300,
} as const;

export const UNCATEGORIZED = 'Uncategorized';

export interface DigestPeriod {
  from: number;
  /** Exclusive. */
  to: number;
  preset?: DigestPreset;
  label: string;
}

export interface DigestTakeaway {
  text: string;
  sec: number;
  url: string;
}

export interface DigestEntry {
  videoId: string;
  title: string;
  channel: string;
  url: string;
  savedAt: number;
  tldr: string;
  topTakeaways: DigestTakeaway[];
}

export interface DigestGroup {
  category: string;
  entries: DigestEntry[];
}

export interface DigestNewEntity {
  name: string;
  type: EntityType;
  firstSeenIn: string;
}

export interface DigestPossibleUpdate {
  entity: string;
  earlier: { title: string; date: string };
  later: { title: string; date: string };
}

export interface Digest {
  period: DigestPeriod;
  totals: {
    videos: number;
    /** Sponsor/filler time stripped from saved videos, in whole minutes (0 when no data). */
    minutesSaved: number;
    newEntities: number;
  };
  /** True when more than DIGEST_LIMITS.entries videos matched and the list was cut. */
  truncated: boolean;
  groups: DigestGroup[];
  newEntities: DigestNewEntity[];
  possibleUpdates: DigestPossibleUpdate[];
}

export interface BuildDigestOptions {
  from: number;
  to: number;
  now?: number;
  /** Preferred category order (e.g. settings.kbCategories). Others follow alphabetically. */
  categories?: string[];
  preset?: DigestPreset;
  label?: string;
}

// ---------------------------------------------------------------------------
// Periods (local time)
// ---------------------------------------------------------------------------

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d;
}

function addLocalDays(d: Date, days: number): Date {
  const out = new Date(d.getTime());
  out.setDate(out.getDate() + days);
  out.setHours(0, 0, 0, 0);
  return out;
}

/** Local-time start of the week containing `now`. weekStartsOn: 0 = Sunday … 6 = Saturday (default 1, Monday). */
export function startOfLocalWeek(now: number, weekStartsOn = 1): Date {
  const ws = Number.isInteger(weekStartsOn) && weekStartsOn >= 0 && weekStartsOn <= 6 ? weekStartsOn : 1;
  const day = startOfLocalDay(now);
  const diff = (day.getDay() - ws + 7) % 7;
  return addLocalDays(day, -diff);
}

export function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function rangeLabel(from: number, to: number): string {
  // `to` is exclusive: show the last included day.
  return `${formatLocalDate(from)} to ${formatLocalDate(Math.max(from, to - 1))}`;
}

/** Resolve a preset to a [from, to) window in local time. */
export function resolveDigestPeriod(preset: DigestPreset, now: number, weekStartsOn = 1): DigestPeriod {
  let from: Date;
  let to: Date;
  if (preset === 'last_week') {
    to = startOfLocalWeek(now, weekStartsOn);
    from = addLocalDays(to, -7);
  } else if (preset === 'last_30_days') {
    to = addLocalDays(startOfLocalDay(now), 1);
    from = addLocalDays(to, -30);
  } else {
    from = startOfLocalWeek(now, weekStartsOn);
    to = addLocalDays(from, 7);
  }
  const f = from.getTime();
  const t = to.getTime();
  return { from: f, to: t, preset, label: rangeLabel(f, t) };
}

export function isDigestPreset(v: unknown): v is DigestPreset {
  return typeof v === 'string' && (DIGEST_PRESETS as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function clip(text: unknown, max: number): string {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function categoryOf(e: KnowledgeEntry): string {
  return normalizeCategoryPath(e.category) || UNCATEGORIZED;
}

function entityKey(name: unknown): string {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/** Stable order: savedAt asc, then videoId. */
function byChrono(a: KnowledgeEntry, b: KnowledgeEntry): number {
  return a.savedAt - b.savedAt || (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0);
}

function toDigestEntry(e: KnowledgeEntry): DigestEntry {
  const takeaways = (Array.isArray(e.keyTakeaways) ? e.keyTakeaways : [])
    .filter((t) => t && typeof t.text === 'string' && t.text.trim())
    .slice(0, DIGEST_LIMITS.takeawaysPerEntry)
    .map((t) => {
      const sec = Number.isFinite(t.timestampSec) ? Math.max(0, Math.floor(t.timestampSec)) : 0;
      return { text: clip(t.text, DIGEST_LIMITS.takeawayChars), sec, url: buildYouTubeTimestampUrl(e.videoId, sec) };
    });
  return {
    videoId: e.videoId,
    title: clip(e.title, 300) || e.videoId,
    channel: clip(e.channelName, 120),
    url: buildYouTubeTimestampUrl(e.videoId, 0),
    savedAt: e.savedAt,
    tldr: clip(e.tldr, DIGEST_LIMITS.tldrChars),
    topTakeaways: takeaways,
  };
}

export function buildDigest(entries: KnowledgeEntry[], opts: BuildDigestOptions): Digest {
  const from = Number.isFinite(opts.from) ? opts.from : 0;
  const to = Number.isFinite(opts.to) && opts.to > from ? opts.to : from;
  const active = (Array.isArray(entries) ? entries : []).filter(
    (e) => e && typeof e.videoId === 'string' && !e.trashedAt && Number.isFinite(e.savedAt)
  );
  const inPeriodAll = active.filter((e) => e.savedAt >= from && e.savedAt < to).sort(byChrono);
  const before = active.filter((e) => e.savedAt < from).sort(byChrono);
  // Keep the most recent saves when the period is over the cap.
  const truncated = inPeriodAll.length > DIGEST_LIMITS.entries;
  const inPeriod = truncated ? inPeriodAll.slice(-DIGEST_LIMITS.entries) : inPeriodAll;

  // Groups: preferred category order, then alphabetical, Uncategorized last.
  const preferred = (opts.categories ?? []).map((c) => normalizeCategoryPath(c)).filter(Boolean);
  const rank = new Map<string, number>();
  preferred.forEach((c, i) => {
    if (!rank.has(c)) rank.set(c, i);
  });
  const byCat = new Map<string, KnowledgeEntry[]>();
  for (const e of inPeriod) {
    const c = categoryOf(e);
    const list = byCat.get(c) ?? [];
    list.push(e);
    byCat.set(c, list);
  }
  const cats = [...byCat.keys()].sort((a, b) => {
    if (a === UNCATEGORIZED || b === UNCATEGORIZED) return a === b ? 0 : a === UNCATEGORIZED ? 1 : -1;
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined || rb !== undefined) {
      if (ra === undefined) return 1;
      if (rb === undefined) return -1;
      return ra - rb;
    }
    return a.localeCompare(b, 'en');
  });
  const groups: DigestGroup[] = cats.map((category) => ({
    category,
    // Newest first inside a group; ties broken by videoId (byChrono reversed is still total).
    entries: [...(byCat.get(category) ?? [])].sort((a, b) => -byChrono(a, b)).map(toDigestEntry),
  }));

  // Entities seen before the period: key -> most recent earlier entry.
  const earlierSeen = new Map<string, KnowledgeEntry>();
  for (const e of before) {
    for (const ent of Array.isArray(e.entities) ? e.entities : []) {
      const k = entityKey(ent?.name);
      if (k) earlierSeen.set(k, e); // chrono order -> last write is the most recent
    }
  }
  const newMap = new Map<string, DigestNewEntity>();
  const updateMap = new Map<string, DigestPossibleUpdate>();
  for (const e of inPeriod) {
    for (const ent of Array.isArray(e.entities) ? e.entities : []) {
      const k = entityKey(ent?.name);
      if (!k) continue;
      const earlier = earlierSeen.get(k);
      if (earlier) {
        if (!updateMap.has(k)) {
          updateMap.set(k, {
            entity: clip(ent.name, 120),
            earlier: { title: clip(earlier.title, 300) || earlier.videoId, date: formatLocalDate(earlier.savedAt) },
            later: { title: clip(e.title, 300) || e.videoId, date: formatLocalDate(e.savedAt) },
          });
        }
      } else if (!newMap.has(k)) {
        newMap.set(k, { name: clip(ent.name, 120), type: ent.type, firstSeenIn: clip(e.title, 300) || e.videoId });
      }
    }
  }
  const byName = (a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
  const allNew = [...newMap.values()].sort((a, b) => byName(a.name, b.name));
  const allUpdates = [...updateMap.values()].sort((a, b) => byName(a.entity, b.entity));

  const strippedSec = inPeriod.reduce(
    (sum, e) => sum + (Number.isFinite(e.sponsorTimeStrippedSec) && e.sponsorTimeStrippedSec > 0 ? e.sponsorTimeStrippedSec : 0),
    0
  );

  return {
    period: {
      from,
      to,
      ...(opts.preset ? { preset: opts.preset } : {}),
      label: opts.label ?? rangeLabel(from, to),
    },
    totals: { videos: inPeriodAll.length, minutesSaved: Math.round(strippedSec / 60), newEntities: allNew.length },
    truncated,
    groups,
    newEntities: allNew.slice(0, DIGEST_LIMITS.newEntities),
    possibleUpdates: allUpdates.slice(0, DIGEST_LIMITS.possibleUpdates),
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const esc = escapeMarkdownInline;

function link(text: string, url: string): string {
  return url ? `[${esc(text)}](${url})` : esc(text);
}

export function renderDigestMarkdown(digest: Digest): string {
  const lines: string[] = [];
  lines.push(`# ChapterMind digest: ${digest.period.label}`, '');
  const t = digest.totals;
  const stats = [`${t.videos} video${t.videos === 1 ? '' : 's'} saved`];
  if (t.minutesSaved > 0) stats.push(`${t.minutesSaved} min of sponsors/filler skipped`);
  stats.push(`${t.newEntities} new entit${t.newEntities === 1 ? 'y' : 'ies'}`);
  lines.push(stats.join(' · '), '');
  if (digest.truncated) lines.push(`_Only the ${DIGEST_LIMITS.entries} most recent saves are listed._`, '');

  if (digest.groups.length === 0) {
    lines.push('_Nothing was saved in this period._', '');
  }
  for (const g of digest.groups) {
    lines.push(`## ${esc(g.category)} (${g.entries.length})`, '');
    for (const e of g.entries) {
      const channel = e.channel ? ` (${esc(e.channel)})` : '';
      lines.push(`### ${link(e.title, e.url)}${channel}`, '');
      if (e.tldr) lines.push(esc(e.tldr), '');
      for (const tk of e.topTakeaways) {
        const ts = formatTimestampLabel(tk.sec);
        lines.push(`- ${tk.url ? `[${ts}](${tk.url})` : ts} ${esc(tk.text)}`);
      }
      if (e.topTakeaways.length) lines.push('');
    }
  }

  if (digest.newEntities.length) {
    lines.push('## New this period', '');
    for (const n of digest.newEntities) {
      lines.push(`- **${esc(n.name)}** (${esc(n.type)}), first seen in ${esc(n.firstSeenIn)}`);
    }
    lines.push('');
  }
  if (digest.possibleUpdates.length) {
    lines.push('## May update earlier saves', '');
    for (const u of digest.possibleUpdates) {
      lines.push(
        `- **${esc(u.entity)}**: ${esc(u.earlier.title)} (${u.earlier.date}) → ${esc(u.later.title)} (${u.later.date})`
      );
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function digestFilename(digest: Digest): string {
  return `chaptermind-digest-${formatLocalDate(digest.period.from)}.md`;
}
