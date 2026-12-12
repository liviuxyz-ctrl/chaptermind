import { matchTopics } from '../interests';
import { resolveEntrySpaceId, type Space } from '../spaces';
import type { KnowledgeEntry } from '../types';
import { buildWatchlistLibraryIndex, scoreVideoForWatchlist, type WatchlistScore } from '../watchlist';
import type { FeedEvent, FeedPage } from './protocol';

type Subject = Pick<FeedEvent, 'feedId' | 'itemId' | 'revision'>;

export interface Feedback extends Subject {
  id: string;
  spaceId: string;
  watchId: string;
  action: 'known' | 'useful' | 'mute' | 'undo' | 'wrongTopic' | 'save' | 'misleading';
  targetId?: string;
  /** A confirmed topic, otherwise mute this feed. */
  topic?: string;
}

export interface Story {
  id: string;
  lead: FeedEvent;
  members: FeedEvent[];
  reason: string;
  mayUpdate: boolean;
  latestDay: string | null;
  useful: boolean;
  saved: boolean;
  disputed: boolean;
  copies: number;
}

export interface BriefSource {
  /** Validated history of one active import. Never use page.items as a substitute. */
  events: readonly FeedEvent[];
  floor: number;
  cursor: number;
  /** Most recent authorized health envelope by coverageVersion. */
  page: FeedPage | null;
  feedId?: string;
  generation?: number;
  latestSeq?: number;
  requestedStart?: number;
  denied?: boolean;
  incomplete?: boolean;
}

export interface BriefInput extends BriefSource {
  spaceId: string;
  watchId: string;
  now: number;
  topicsCare: readonly string[];
  topicsIgnore: readonly string[];
  /** Durable append order, including undo actions. */
  feedback: readonly Feedback[];
  watchVersion?: number;
  timeZone?: string;
  morning?: string;
  spaces?: readonly Space[];
  entries?: readonly KnowledgeEntry[];
  additionalSources?: readonly BriefSource[];
  disabledFeeds?: readonly string[];
  /** Explicit local links, separate from the immutable CM-111 feed payload. */
  upstream?: readonly (Subject & { reference: string; version: string })[];
}

const states = ['Denied', 'Incomplete', 'Never checked', 'Delayed', 'Current'] as const;
export type Coverage = typeof states[number];

function morningKey({ now, timeZone = 'UTC', morning = '07:00', spaceId, watchId, watchVersion = 1 }: BriefInput) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(morning)) throw new RangeError('Invalid morning time');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const local = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const localDate = [local.year, local.month, local.day].join('-');
  return {
    localDate, due: [local.hour, local.minute].join(':') >= morning,
    snapshotKey: JSON.stringify([spaceId, watchId, watchVersion, timeZone, localDate]),
  };
}

function readSource(source: BriefSource, now: number) {
  const { page, cursor, requestedStart = 1 } = source;
  const feedId = source.feedId ?? page?.feedId;
  const generation = source.generation ?? page?.generation;
  const denied = source.denied || (page && (page.feedId !== feedId || page.generation !== generation));
  const floor = Math.max(source.floor, page?.floor ?? 1);
  const start = Math.max(requestedStart, floor);
  const latest = Math.max(source.latestSeq ?? 0, page?.latestSeq ?? 0, page?.highWater ?? 0);
  const pending = Math.max(0, latest - cursor);
  const current = new Map<string, FeedEvent>();
  const retained: FeedEvent[] = [];
  const seen = new Set<number>();
  if (!denied && feedId && generation) {
    for (const event of source.events) {
      if (event.feedId !== feedId || event.generation !== generation || event.seq < start || event.seq > cursor) continue;
      seen.add(event.seq);
      retained.push(event);
      if ((current.get(event.itemId)?.seq ?? 0) < event.seq) current.set(event.itemId, event);
    }
  }

  const gap = requestedStart < floor || (page?.historyGap && requestedStart <= page.historyGap[1]);
  const missed = page?.missedSlots && (page.lastMissedAfterSeq === undefined ||
    requestedStart <= page.lastMissedAfterSeq + 1);
  const missing = seen.size < cursor - start + 1;
  let coverage: Coverage;
  if (denied) coverage = 'Denied';
  else if (pending || gap || missing || source.incomplete || missed) coverage = 'Incomplete';
  else if (!page?.lastSuccessAt) coverage = 'Never checked';
  else if ((page.lastOutcome !== 'ok' && page.lastOutcome !== 'unchanged') ||
    !page.nextDueAt || !(Date.parse(page.nextDueAt) > now)) coverage = 'Delayed';
  else coverage = 'Current';

  return {
    current, retained,
    status: { feedId, generation, floor, cursor, pending, coverage, retryAt: page?.retryAt ?? null },
  };
}

export function activeFeedback(input: Pick<BriefInput, 'spaceId' | 'watchId' | 'feedback'>) {
  const active = new Map<string, Feedback>();
  const seen = new Set<string>();
  for (const f of input.feedback) {
    if (f.spaceId !== input.spaceId || f.watchId !== input.watchId || seen.has(f.id)) continue;
    seen.add(f.id);
    if (f.action === 'undo') {
      if (f.targetId) active.delete(f.targetId);
    } else active.set(f.id, f);
  }
  return [...active.values()];
}

const subject = (e: Subject) => JSON.stringify([e.feedId, e.itemId, e.revision]);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function publicationDay(value: string | null, now: number) {
  if (!value) return '';
  const time = Date.parse(value);
  return time <= now && new Date(time).toISOString().slice(0, 10) === value.slice(0, 10) ? value.slice(0, 10) : '';
}

interface Candidate {
  event: FeedEvent;
  score: WatchlistScore;
  day: string;
  copyKey: string;
}

function rank(a: Candidate, b: Candidate) {
  return Number(b.score.level === 'match') - Number(a.score.level === 'match') ||
    Number(b.score.mayUpdate) - Number(a.score.mayUpdate) ||
    compare(b.day, a.day) || compare(a.event.feedId, b.event.feedId) || compare(a.event.itemId, b.event.itemId);
}

// Canonical URLs and stable video IDs can both point at the same listing.
// Resolve transitive copies before linking independent observations to a story.
function resolveCopies(items: Candidate[]) {
  const aliases = new Map<string, string>();
  function root(key: string) {
    while (aliases.has(key)) key = aliases.get(key)!;
    return key;
  }
  for (const { event, copyKey } of items) {
    if (event.kind !== 'video') continue;
    const canonical = JSON.stringify(['url', event.canonicalUrl]);
    const url = root(canonical);
    const video = root(copyKey);
    if (url !== video) {
      // Prefer video identity over a URL, then use an order-independent tie break.
      if (url !== canonical && url < video) aliases.set(video, url);
      else aliases.set(url, video);
    }
  }
  for (const item of items) item.copyKey = root(item.copyKey);
}

// Grouping can connect independent reports. Propagate Known only across
// direct copies of the same content, even when feed-specific hashes differ.
function sameEdition(a: FeedEvent, b: FeedEvent, links: Map<string, string | null>) {
  if (a.feedId === b.feedId && a.itemId === b.itemId) return false; // Another revision of the subject.
  if (a.kind !== b.kind || a.title !== b.title || a.description !== b.description ||
      a.publishedAt !== b.publishedAt) return false;
  if (a.kind === 'video' && a.itemId !== b.itemId) return false;
  if (a.kind !== 'video' && (!a.canonicalUrl || a.canonicalUrl !== b.canonicalUrl)) return false;
  const left = links.get(subject(a));
  const right = links.get(subject(b));
  return left !== null && right !== null && (!left || !right || left === right);
}

/** CM-105 and CM-114. Call with the selected watch's authorized sources and a fixed clock. */
export function buildBrief(input: BriefInput) {
  const { spaceId, spaces, now, topicsCare } = input;
  const valid = spaceId.trim() && spaceId !== 'all' && input.watchId.trim() &&
    (!spaces || spaces.some(s => s.id === spaceId));
  const sources = [input, ...(input.additionalSources ?? [])].filter(source =>
    !input.disabledFeeds?.includes(source.feedId ?? source.page?.feedId ?? ''));
  if (sources.length > 3) throw new RangeError('At most three approved sources per brief');
  const windows = valid ? sources.map(source => readSource(source, now)) : [];
  const statuses = windows.map(w => w.status);
  const coverage = !valid ? 'Denied' : states.find(state => statuses.some(s => s.coverage === state)) ?? 'Never checked';
  const pending = statuses.reduce((count, status) => count + status.pending, 0);
  const exclusions = { muted: 0, hidden: 0, noSignal: 0, invalid: 0, copies: 0, belowCut: 0 };

  const scoped = (input.entries ?? []).filter(entry =>
    (entry.spaceId?.trim() || resolveEntrySpaceId(entry, spaces)) === spaceId);
  const excluded = new Set(scoped.filter(e => e.trashedAt || e.stance === 'exclude').map(e => e.videoId));
  const libraryIndex = buildWatchlistLibraryIndex(scoped.filter(e => !excluded.has(e.videoId)), spaceId);
  const feedback = activeFeedback(input);
  const muted = feedback.filter(f => f.action === 'mute');
  const mutedFeeds = new Set(muted.filter(f => !f.topic).map(f => f.feedId));
  const topicsIgnore = [...input.topicsIgnore, ...muted.map(f => f.topic ?? '').filter(Boolean)];
  const flags = new Map<string, Set<Feedback['action']>>();
  for (const f of feedback) {
    const key = subject(f);
    const actions = flags.get(key) ?? new Set();
    actions.add(f.action);
    flags.set(key, actions);
  }
  const flagged = (e: FeedEvent, action: Feedback['action']) => flags.get(subject(e))?.has(action);

  const links = new Map<string, string | null>();
  for (const link of input.upstream ?? []) {
    if (!link.reference.trim() || !link.version.trim()) continue;
    const key = subject(link);
    const value = JSON.stringify(['upstream', link.reference, link.version]);
    links.set(key, links.has(key) && links.get(key) !== value ? null : value);
  }
  // An old mirror of A must stay hidden when the publisher moves on to B.
  // Never recover evidence from a denied source or outside the active cutoff.
  const known = windows.flatMap(w => w.retained.filter(event => flagged(event, 'known')));
  const candidates: Candidate[] = [];
  for (const { current } of windows) {
    for (const event of current.values()) {
      const { itemId, kind, title, description, canonicalUrl } = event;
      const videoId = kind === 'video' ? itemId : undefined;
      if (!title.trim() || (kind === 'video' && !/^[a-zA-Z0-9_-]{11}$/.test(itemId))) {
        exclusions.invalid++;
        continue;
      }
      if ((videoId && excluded.has(videoId)) || flagged(event, 'known') || flagged(event, 'wrongTopic') ||
          known.some(previous => sameEdition(previous, event, links))) {
        exclusions.hidden++;
        continue;
      }
      if (mutedFeeds.has(event.feedId) || matchTopics(title.toLowerCase(), topicsIgnore).length) {
        exclusions.muted++;
        continue;
      }
      const score = scoreVideoForWatchlist(
        { videoId, title, description: description ?? undefined },
        { topicsCare, topicsIgnore, libraryIndex, now }
      );
      if (score.level === 'none' || score.level === 'ignored') {
        exclusions.noSignal++;
        continue;
      }
      // The connector has already stripped only approved tracking parameters.
      const copyKey = JSON.stringify(videoId ? ['video', videoId] : ['url', canonicalUrl]);
      candidates.push({ event, score, copyKey, day: publicationDay(event.publishedAt, now) });
    }
  }

  // An upstream link on one copy also associates its mirrors. Preserve all attributions.
  resolveCopies(candidates);
  const linkedCopies = new Map<string, string | null>();
  candidates.sort(rank);
  for (const { event, copyKey } of candidates) {
    const link = links.get(subject(event));
    if (link === undefined) continue;
    const previous = linkedCopies.get(copyKey);
    // Conflicting version claims cannot establish a shared upstream identity.
    linkedCopies.set(copyKey, previous === undefined || previous === link ? link : null);
  }
  const groups = new Map<string, Candidate[]>();
  for (const item of candidates) {
    const id = linkedCopies.get(item.copyKey) ?? item.copyKey;
    const group = groups.get(id) ?? [];
    group.push(item);
    groups.set(id, group);
  }

  // Insertion order already follows the strongest member. Newest uses every eligible member.
  const stories: Story[] = [];
  for (const [id, group] of groups) {
    const { event: lead, score } = group[0]!;
    const members = group.map(item => item.event);
    const copies = members.length - new Set(group.map(item => item.copyKey)).size;
    exclusions.copies += copies;
    const latestDay = group.reduce((latest, item) => item.day > latest ? item.day : latest, '');
    stories.push({
      id, lead, members, copies, latestDay: latestDay || null, mayUpdate: score.mayUpdate,
      reason: `${lead.publisherId} · ${score.reason}`,
      useful: members.some(e => flagged(e, 'useful')),
      saved: members.some(e => flagged(e, 'save')),
      disputed: members.some(e => flagged(e, 'misleading')),
    });
  }
  exclusions.belowCut = Math.max(0, stories.length - 5);
  const newest = stories.slice().sort((a, b) => compare(b.latestDay ?? '', a.latestDay ?? '') || compare(a.id, b.id));
  return {
    ...morningKey(input), ranked: stories.slice(0, 5), newest: newest.slice(0, 5), next: stories[5] ?? null,
    coverage, pending, statuses, exclusions,
  };
}
