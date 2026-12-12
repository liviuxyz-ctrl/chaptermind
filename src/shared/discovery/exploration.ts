import { activeFeedback, buildBrief, type BriefInput } from './brief';
import { matchTopics } from '../interests';
import { scoreVideoForWatchlist } from '../watchlist';
import { revisionOf, type FeedEvent, type FeedPayload } from './protocol';

// One fictional UTC day. The adapter receives only these fixed public bounds.
export const query = Object.freeze({
  provider: 'Offline index', terms: 'lecture transcription 12 GB GPU memory cap',
  language: 'en', freshnessDays: 7, limit: 20,
});
const slots = [Date.parse('2026-12-11T08:00Z'), Date.parse('2026-12-11T14:00Z')];
const expiry = Date.parse('2026-12-11T20:00Z');
export const watch = 'lecture-exploration';
export const approval = Object.freeze({ ...query, excluded: 'giveaway', expires: expiry, daily: 2, cadenceHours: 6 });

export interface Hit extends FeedPayload {
  providerItemId: string;
  language: string;
}
export interface Finding {
  event: FeedEvent;
  origins: string[];
}
export interface Batch {
  spaceId: string;
  watchId: string;
  version: number;
  slot: number;
  findings: Finding[];
  rejected: number;
}
interface Ticket {
  spaceId: string;
  watchId: string;
  version: number;
  slot: number;
  grant: typeof approval;
}
export interface Exploration {
  spaceId: string;
  watchId: string;
  version: number;
  enabled: boolean;
  restored: boolean;
  spent: number;
  pending?: 'reserved' | 'dispatched';
  coverage: 'off' | 'ready' | 'waiting' | 'missing' | 'complete';
  history: Batch[];
  dismissed?: string;
}

export function initial(spaceId: string, watchId = watch): Exploration {
  if (!spaceId.trim() || spaceId !== spaceId.trim() || spaceId === 'all' || !watchId.trim()) throw new Error('Invalid scope');
  return { spaceId, watchId, version: 0, enabled: false, restored: false, spent: 0, coverage: 'off', history: [] };
}

export function setEnabled(state: Exploration, enabled: boolean): Exploration {
  if (state.restored || state.enabled === enabled) throw new Error('Watch unavailable');
  return { ...state, version: state.version + 1, enabled, pending: undefined, coverage: enabled ? 'ready' : 'off' };
}

// The pilot has no trusted reconciliation service. Imported backups cannot grant a new allowance.
export function restored(state: Exploration): Exploration {
  return { ...state, restored: true, enabled: false, pending: undefined, coverage: 'off' };
}

export function nextSlot(state: Exploration): Ticket | undefined {
  const slot = slots[state.spent];
  if (!slot || !state.enabled || state.restored || state.pending) return;
  return { spaceId: state.spaceId, watchId: state.watchId, version: state.version, slot, grant: approval };
}

function authorize(state: Exploration, ticket: Ticket, now: number, phase: Exploration['pending']) {
  // A dispatched request has already consumed exactly one slot.
  const spent = state.spent - Number(phase === 'dispatched');
  const end = slots[spent + 1] ?? expiry;
  if (!state.enabled || state.restored || state.pending !== phase || state.spaceId !== ticket.spaceId ||
      state.watchId !== ticket.watchId || state.version !== ticket.version ||
      JSON.stringify(ticket.grant) !== JSON.stringify(approval) || !Number.isSafeInteger(spent) ||
      spent < 0 || spent >= approval.daily || ticket.slot !== slots[spent] ||
      !Number.isFinite(now) || now < ticket.slot || now >= end) throw new Error('Stale or unauthorized search');
}

export function reserve(state: Exploration, ticket: Ticket, now: number): Exploration {
  authorize(state, ticket, now, undefined);
  return { ...state, pending: 'reserved', coverage: 'waiting' };
}

export function dispatch(state: Exploration, ticket: Ticket, now: number): Exploration {
  authorize(state, ticket, now, 'reserved');
  return { ...state, spent: state.spent + 1, pending: 'dispatched' };
}

export function finish(state: Exploration, ticket: Ticket, now: number, batch: Batch | null): Exploration {
  authorize(state, ticket, now, 'dispatched');
  if (batch && (batch.spaceId !== state.spaceId || batch.watchId !== state.watchId || batch.version !== ticket.version || batch.slot !== ticket.slot ||
      batch.findings.length > query.limit)) throw new Error('Wrong response');
  return { ...state, pending: undefined, coverage: batch ? 'complete' : 'missing',
    history: batch ? [...state.history, structuredClone(batch)] : state.history };
}

function eligible(hit: Hit, slot: number) {
  const date = Date.parse(hit.publishedAt ?? '');
  const id = /^[a-zA-Z0-9_-]{1,64}$/;
  return hit.feedId === 'index' && id.test(hit.itemId) && id.test(hit.providerItemId) && id.test(hit.publisherId) &&
    (hit.kind === 'video' ? hit.itemId.length === 11 : hit.kind === 'benchmark') &&
    /^https:\/\/example\.org\/[a-z0-9-]+$/.test(hit.canonicalUrl) &&
    hit.language === query.language && date <= slot && date >= slot - query.freshnessDays * 86400000 &&
    new Date(date).toISOString() === hit.publishedAt && hit.title.trim() && hit.title.length <= 512 &&
    (hit.description?.length ?? 0) <= 2048 &&
    !matchTopics((hit.title + ' ' + (hit.description ?? '')).toLowerCase(), [approval.excluded]).length;
}

// Keep revisions independent of the watch that found them. Never put provider
// instructions or discovery provenance inside the canonical feed payload.
export async function collect(ticket: Ticket, hits: readonly Hit[]): Promise<Batch> {
  if (hits.length > query.limit) throw new Error('Candidate cap exceeded');
  const findings: Finding[] = [];
  let rejected = 0;
  const ids = new Set<string>();
  for (const hit of hits) {
    if (!eligible(hit, ticket.slot) || ids.has(hit.providerItemId)) { rejected++; continue; }
    ids.add(hit.providerItemId);
    const copy = findings.find(f => f.event.itemId === hit.itemId || f.event.canonicalUrl === hit.canonicalUrl);
    if (copy) {
      copy.origins.push(hit.providerItemId);
      continue;
    }
    const { feedId, itemId, kind, title, canonicalUrl, publishedAt, description, publisherId } = hit;
    const payload = { feedId, itemId, kind, title, canonicalUrl, publishedAt, description, publisherId };
    findings.push({ origins: [hit.providerItemId], event: { ...payload, revision: await revisionOf(payload),
      generation: 1, seq: findings.length + 1, observedAt: new Date(ticket.slot).toISOString() } });
  }
  return { spaceId: ticket.spaceId, watchId: ticket.watchId, version: ticket.version, slot: ticket.slot, findings, rejected };
}

export function choose(input: BriefInput, state: Exploration) {
  if (input.spaceId !== state.spaceId || input.watchId !== state.watchId) throw new Error('Wrong watch');
  const { ranked: baseline, coverage } = buildBrief(input);
  const sources = [input, ...(input.additionalSources ?? [])];
  const known = sources.flatMap(source => source.events);
  const batch = state.history.at(-1);
  const findings = coverage === 'Current' && !input.disabledFeeds?.includes('index') &&
    state.enabled && !state.restored && state.coverage === 'complete' && batch?.version === state.version &&
    batch.watchId === state.watchId && batch.spaceId === state.spaceId ? batch.findings : [];
  const decisions = activeFeedback(input);
  const ignored = [...input.topicsIgnore, ...decisions.flatMap(f => f.action === 'mute' && f.topic ? [f.topic] : [])];
  const candidate = findings.find(({ event: e }) =>
    e.publisherId !== state.dismissed && !decisions.some(f => f.feedId === e.feedId &&
      ((f.action === 'mute' && !f.topic) || (f.itemId === e.itemId && f.revision === e.revision &&
        (f.action === 'known' || f.action === 'wrongTopic')))) &&
    !known.some(k => k.publisherId === e.publisherId ||
      k.canonicalUrl === e.canonicalUrl || (e.kind === 'video' && k.kind === 'video' && k.itemId === e.itemId)) &&
    scoreVideoForWatchlist({ title: e.title, description: e.description ?? undefined },
      { now: input.now, libraryIndex: null, topicsCare: input.topicsCare, topicsIgnore: ignored }).level === 'match');
  return { baseline, candidate, displaced: candidate ? baseline[4] : undefined };
}

export function feedback(input: BriefInput, state: Exploration, publisher: string, undo: boolean): Exploration {
  const { candidate } = choose(input, state);
  if (!publisher || (undo ? state.dismissed !== publisher :
    state.dismissed || candidate?.event.publisherId !== publisher)) throw new Error('Invalid creator decision');
  return { ...state, dismissed: undo ? undefined : publisher };
}
