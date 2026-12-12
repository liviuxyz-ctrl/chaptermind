import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildBrief, type BriefInput, type BriefSource, type Feedback } from '../src/shared/discovery/brief';
import type { FeedEvent, FeedPage } from '../src/shared/discovery/protocol';
import { cloneDefaultSpaces } from '../src/shared/spaces';
import type { KnowledgeEntry } from '../src/shared/types';

const now = Date.parse('2026-12-12T12:00:00.000Z');
const observedAt = '2026-12-12T11:00:00.000Z';
const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const row = (seq: number, patch: Partial<FeedEvent> = {}): FeedEvent => ({
  feedId: 'lab', generation: 7, seq, observedAt, itemId: `release-${seq}`, revision: `r${seq}`,
  kind: 'release', title: 'Transcription release', description: null, publisherId: 'Lab',
  canonicalUrl: `https://example.org/release/${seq}`, publishedAt: day(1), ...patch,
});
function source(events: FeedEvent[], patch: Partial<FeedPage> = {}): BriefSource {
  const cursor = events.length;
  return { floor: 1, cursor, events, page: {
    schema: 'feed-page.v1', feedId: 'lab', generation: 7, floor: 1, after: 0, highWater: cursor,
    latestSeq: cursor, items: events, next: cursor, hasMore: false, coverageVersion: 1,
    lastAttemptAt: observedAt, lastSuccessAt: observedAt, lastOutcome: 'ok',
    nextDueAt: day(13), retryAt: null, missedSlots: 0, historyGap: null, ...patch,
  } };
}

const a = row(1, {
  kind: 'video', itemId: 'cmPilot0001', canonicalUrl: 'https://example.org/one',
  title: 'Transcription on a short clip', revision: 'A',
});
const b = { ...a, seq: 2, revision: 'B', title: 'Revised transcription claim' };
const restored = { ...a, seq: 3 };
const second = row(4, {
  kind: 'video', itemId: 'cmPilot0002', canonicalUrl: 'https://example.org/two',
  title: 'Transcription on a full lecture', publishedAt: day(2),
});
const base: BriefInput = {
  ...source([a, b, restored, second]), now, spaceId: 'dev', watchId: 'watch',
  topicsCare: ['transcription'], topicsIgnore: [], feedback: [],
};
const brief = (patch: Partial<BriefInput> = {}) => buildBrief({ ...base, ...patch });
const action = (id: string, type: Feedback['action'], event = a, targetId?: string): Feedback => ({
  id, action: type, spaceId: base.spaceId, watchId: base.watchId, itemId: event.itemId,
  revision: event.revision, feedId: event.feedId, targetId,
});
const leads = (list: ReturnType<typeof brief>['ranked']) => list.map(s => s.lead.itemId);
afterEach(() => vi.unstubAllGlobals());

describe('CM-111 retained event interval', () => {
  it('resolves A → A → B → A by last transition, including reversion and a frozen cutoff', () => {
    const shuffled = [restored, second, b, a, { ...a, generation: 6, seq: 4 }, { ...a, feedId: 'foreign', seq: 4 }];
    expect(brief({ events: shuffled })).toEqual(brief());
    expect(brief().ranked.map(s => s.lead)).toEqual([second, restored]);
    expect(brief({ cursor: 2 }).ranked[0]?.lead).toEqual(b);
    expect(brief({ cursor: 1 }).ranked[0]?.lead).toEqual(a);
    expect(brief({ cursor: 3, feedback: [action('1', 'known')] }).ranked).toEqual([]);
    expect(brief({ cursor: 2, feedback: [action('1', 'known')] }).ranked[0]?.lead).toEqual(b);
  });

  it('matches old and fresh readers after compaction and never backfills hidden pre-floor data', () => {
    const fresh = { ...base.page!, floor: 4, historyGap: [1, 3] as [number, number] };
    const old = brief({ floor: 4 });
    expect(old.ranked.map(s => s.lead)).toEqual([second]);
    expect(brief({ events: [second], page: fresh }).ranked).toEqual(old.ranked);
    expect(old.coverage).toBe('Incomplete');
    expect(brief({ page: fresh, requestedStart: 1 }).coverage).toBe('Incomplete');
    expect(brief({ page: fresh, requestedStart: 4 }).coverage).toBe('Current');
    expect(brief({ events: [a, restored, second] }).coverage).toBe('Incomplete');
  });
});

describe('CM-105 ranking and story identity', () => {
  it('keeps mirrored attribution, a correction and a contrary benchmark without merging a different version', () => {
    const original = row(1);
    const correction = { ...original, seq: 2, revision: 'corrected', publishedAt: day(4) };
    const mirror = { ...correction, feedId: 'mirror', seq: 1, publisherId: 'Mirror' };
    const contrary = row(1, { kind: 'benchmark', feedId: 'tests', publisherId: 'Tests', title: 'Failed on lecture',
      description: 'Transcription failed', publishedAt: day(11), canonicalUrl: 'https://example.org/test' });
    const other = row(3, { publishedAt: day(8) });
    const link = (event: FeedEvent, version: string) => ({ ...event, reference: 'engine', version });
    const input = {
      ...source([original, correction, other]),
      additionalSources: [source([mirror], { feedId: 'mirror' }), source([contrary], { feedId: 'tests' })],
      upstream: [link(correction, '1'), link(contrary, '1'), link(other, '2')],
    };
    const result = brief(input);
    expect(result.ranked.map(s => s.lead)).toEqual([other, correction]);
    expect(result.newest[0]?.members).toEqual([correction, mirror, contrary]);
    expect(result.newest[0]?.latestDay).toBe('2026-12-11');
    expect(result.exclusions.copies).toBe(1);
    expect(brief({ ...input, additionalSources: [...input.additionalSources].reverse() }).ranked).toEqual(result.ranked);
    expect(brief({ ...input, disabledFeeds: ['tests'] }).ranked[1]?.members).toEqual([correction, mirror]);
  });

  it('does not group by title, remove meaningful query values or manufacture video IDs', () => {
    const release = row(1, { itemId: a.itemId, canonicalUrl: 'https://example.org/?edition=A' });
    const paper = row(2, { kind: 'paper', canonicalUrl: 'https://example.org/?edition=B' });
    const video = { ...a, feedId: 'separate' };
    const { ranked } = brief({ ...source([release, paper]), additionalSources: [source([video], { feedId: 'separate' })] });
    expect(ranked).toHaveLength(3);
    expect(brief(source([release, paper])).ranked).toHaveLength(2);
    expect(brief(source([{ ...release, kind: 'video', itemId: 'bad' }])).exclusions.invalid).toBe(1);
  });

  it('collapses a stable video across URLs and a mirrored canonical URL across feeds', () => {
    const mirror = { ...a, feedId: 'mirror', canonicalUrl: 'https://example.org/copy', publisherId: 'Mirror' };
    const reprint = row(1, { feedId: 'news', canonicalUrl: mirror.canonicalUrl });
    const input = {
      ...source([a]),
      additionalSources: [source([mirror], { feedId: 'mirror' }), source([reprint], { feedId: 'news' })],
    };
    expect(brief(input).ranked).toMatchObject([{ copies: 2, members: [a, mirror, reprint] }]);
    expect(brief({ ...input, feedback: [action('m', 'mute')] }).ranked[0]?.members).toEqual([mirror, reprint]);
  });

  it('honors title mutes beyond the scorer limit and rejects listings without a signal', () => {
    const ignored = row(1, { title: 'Transcription ' + 'x'.repeat(320) + ' giveaway' });
    const none = row(2, { title: 'Garden notes' });
    const result = brief({ ...source([ignored, none]), topicsIgnore: ['giveaway'] });
    expect(result.ranked).toHaveLength(0);
    expect(result.exclusions).toMatchObject({ muted: 1, noSignal: 1 });
  });

  it('uses only active Space evidence and excludes trashed or excluded videos', () => {
    const spaces = cloneDefaultSpaces();
    const entry = { spaceId: 'dev', videoId: second.itemId, entities: [{ name: 'Orchid 4' }] } as KnowledgeEntry;
    const update = { ...a, title: 'Orchid 4 transcription update' };
    const input = { ...source([update, { ...second, seq: 2 }]), spaces };
    const top = brief({ ...input, entries: [entry] }).ranked[0]!;
    expect(top).toMatchObject({ lead: update, mayUpdate: true });
    expect(top.reason).toMatch(/Lab.*may update/i);
    for (const patch of [{ spaceId: 'finance' }, { spaceId: 'deleted' }, { trashedAt: 123 }, { stance: 'exclude' as const }]) {
      const result = brief({ ...input, entries: [{ ...entry, ...patch }] });
      expect(result.ranked.some(s => s.mayUpdate)).toBe(false);
      expect(result.ranked.length).toBe('spaceId' in patch ? 2 : 1);
    }
    for (const spaceId of ['', 'all', 'missing']) expect(brief({ ...input, spaceId }).ranked).toEqual([]);
  });

  it('puts invalid, future and unknown publication days last with stable ties', () => {
    const events = [null, day(15), '2026-02-30', day(2), day(2)].map((publishedAt, i) => row(i + 1, { publishedAt }));
    const result = brief(source(events));
    expect(result.ranked.map(s => s.lead.seq)).toEqual([4, 5, 1, 2, 3]);
    expect(result.newest.map(s => s.latestDay)).toEqual(['2026-12-02', '2026-12-02', null, null, null]);
  });

  it('returns honest lengths and refills both orders after revision-specific actions and ordered undo', () => {
    const events = Array.from({ length: 7 }, (_, i) => row(i + 1, { publishedAt: day(i + 1) }));
    const run = (n: number, feedback: Feedback[] = []) => brief({ ...source(events.slice(0, n)), feedback });
    for (const n of [0, 3, 5, 6]) expect(run(n).ranked).toHaveLength(Math.min(5, n));
    expect(run(6).next?.lead.seq).toBe(1);
    const actions = [action('k', 'known', events[6]), action('w', 'wrongTopic', events[5])];
    expect(run(7, actions).ranked.map(s => s.lead.seq)).toEqual([5, 4, 3, 2, 1]);
    expect(run(7, actions).newest).toEqual(run(7, actions).ranked);
    const undo = action('u', 'undo', events[6], 'k');
    expect(run(7, [...actions, undo, undo]).ranked[0]?.lead.seq).toBe(7);
    expect(run(7, structuredClone([...actions, undo, action('v', 'undo', events[5], 'w')]))).toEqual(run(7));
  });

  it('keeps confirmed source and topic mutes across revisions, scopes undo, and never boosts flags', () => {
    const mute = action('m', 'mute');
    const undo = action('u', 'undo', a, 'm');
    expect(brief({ cursor: 2, feedback: [mute] }).ranked).toEqual([]);
    expect(brief({ feedback: [{ ...mute, topic: 'lecture' }] }).ranked.map(s => s.lead)).toEqual([restored]);
    for (const patch of [{ spaceId: 'finance' }, { watchId: 'different' }]) {
      expect(brief({ feedback: [mute, { ...undo, ...patch }] }).ranked).toEqual([]);
      expect(brief({ feedback: [{ ...mute, ...patch }] })).toEqual(brief());
    }
    expect(brief({ feedback: [undo, mute] }).ranked).toEqual([]);
    expect(brief({ feedback: [mute, action('m2', 'mute'), undo] }).ranked).toEqual([]);
    const result = brief({ feedback: [action('x', 'useful'), action('y', 'save'), action('z', 'misleading')] });
    expect(leads(result.ranked)).toEqual(leads(brief().ranked));
    expect(result.ranked[1]).toMatchObject({ useful: true, saved: true, disputed: true });
  });
});

describe('CM-114 coverage and timing', () => {
  it('uses latestSeq even when a 304 closes the sweep and applies precedence at one clock', () => {
    const page: FeedPage = { ...base.page!, latestSeq: 5, lastOutcome: 'unchanged' };
    expect(brief({ page })).toMatchObject({ coverage: 'Incomplete', pending: 1 });
    expect(brief({ page, denied: true })).toMatchObject({ coverage: 'Denied', ranked: [] });
    expect(brief({ page: { ...page, lastSuccessAt: null } }).coverage).toBe('Incomplete');
    expect(brief({ latestSeq: 6 }).pending).toBe(2);
    expect(brief({ page: null, events: [], cursor: 0 }).coverage).toBe('Never checked');
    expect(brief({ page: { ...base.page!, missedSlots: 1 } }).coverage).toBe('Incomplete');
    const recovered = { ...base.page!, missedSlots: 1, lastMissedAfterSeq: 1 };
    expect(brief({ page: recovered, requestedStart: 2 }).coverage).toBe('Incomplete');
    expect(brief({ page: recovered, requestedStart: 3 }).coverage).toBe('Current');
    for (const patch of [{ nextDueAt: null }, { nextDueAt: new Date(now).toISOString() }, { lastOutcome: null }]) {
      expect(brief({ page: { ...base.page!, ...patch } }).coverage).toBe('Delayed');
    }
    const empty = source([]);
    expect(brief(empty)).toMatchObject({ ranked: [], coverage: 'Current' });
    const delayed = source([], { lastOutcome: 'failed', coverageVersion: 2, retryAt: day(13) });
    expect(brief(delayed).coverage).toBe('Delayed');
    expect(brief({ additionalSources: [{ ...delayed, page: { ...delayed.page!, feedId: 'second' } }] })
      .statuses.map(s => s.coverage)).toEqual(['Current', 'Delayed']);
  });

  it('rejects a foreign envelope, respects the three-source limit and never exposes denied members', () => {
    expect(brief({ feedId: 'other' })).toMatchObject({ coverage: 'Denied', ranked: [] });
    expect(brief({ generation: 8 })).toMatchObject({ coverage: 'Denied', ranked: [] });
    expect(brief({ disabledFeeds: ['lab'] })).toMatchObject({ coverage: 'Never checked', newest: [] });
    expect(() => brief({ additionalSources: [source([]), source([]), source([])] })).toThrow(/three/);
    const denied = source([row(1, { feedId: 'private' })], { feedId: 'private' });
    const mixed = brief({ additionalSources: [{ ...denied, denied: true }] });
    expect(mixed.statuses.map(s => s.coverage)).toEqual(['Current', 'Denied']);
    expect(mixed.ranked).toEqual(brief().ranked);
  });

  it('produces a stable local morning key across the repeated hour and changes on day or version', () => {
    const watch = { timeZone: 'Europe/Bucharest', morning: '03:00' };
    const run = (time: string) => brief({ ...watch, now: Date.parse(time) });
    const first = run('2026-10-25T00:15:00Z');
    expect(first.due).toBe(true);
    expect(run('2026-10-25T01:15:00Z').snapshotKey).toBe(first.snapshotKey);
    expect(run('2026-10-24T23:59:00Z').due).toBe(false);
    expect(run('2026-10-26T01:15:00Z').snapshotKey).not.toBe(first.snapshotKey);
    expect(brief({ watchVersion: 2 }).snapshotKey).not.toBe(brief().snapshotKey);
    expect(brief({ timeZone: 'Europe/Bucharest' }).snapshotKey).not.toBe(brief().snapshotKey);
  });

  it('is pure and keeps hostile strings as data', () => {
    const trap = vi.fn(() => { throw new Error('Unexpected external call'); });
    vi.stubGlobal('fetch', trap);
    vi.stubGlobal('open', trap);
    const title = '<img src=x onerror=alert(1)> Transcription';
    const input = { ...base, ...source([row(1, { title })]) };
    const snapshot = structuredClone(input);
    expect(buildBrief(input).ranked[0]?.lead.title).toBe(title);
    expect(input).toEqual(snapshot);
    expect(trap).not.toHaveBeenCalled();
  });
});

describe('CM-161 revision-specific mirror decisions', () => {
  const original = row(1);
  const mirror = { ...original, feedId: 'mirror', publisherId: 'Mirror', revision: 'copy' };
  const report = { ...original, feedId: 'tests', publisherId: 'Tests', revision: 'independent',
    canonicalUrl: 'https://example.org/independent' };
  const link = (event: FeedEvent, version = '1') => ({ ...event, reference: 'engine', version });
  const input = {
    ...source([original]),
    additionalSources: [source([mirror], { feedId: 'mirror' }), source([report], { feedId: 'tests' })],
    upstream: [link(original), link(report)],
  };
  const known = action('k', 'known', original);

  it('hides either attributed copy in both orders, retains the independent report and restores attribution on Undo', () => {
    const initial = brief(input);
    expect(initial.ranked[0]).toMatchObject({ copies: 1, members: [original, mirror, report] });
    for (const target of [original, mirror]) {
      const feedback = [action('k', 'known', target)];
      const result = brief({ ...input, feedback });
      for (const order of [result.ranked, result.newest]) {
        expect(order).toHaveLength(1);
        expect(order[0]).toMatchObject({ copies: 0, lead: report, members: [report] });
      }
      expect(result.exclusions.hidden).toBe(2);
      expect(brief({ ...input, feedback: [...feedback, action('u', 'undo', target, 'k')] })).toEqual(initial);
    }
    for (const patch of [{ watchId: 'other' }, { spaceId: 'finance' }]) {
      expect(brief({ ...input, feedback: [{ ...known, ...patch }] })).toEqual(initial);
    }
  });

  it('retains the evidence for A → B → A without hiding a correction or reading outside the permitted window', () => {
    const correction = { ...original, seq: 2, revision: 'B', description: 'Corrected measurement' };
    const reverted = { ...original, seq: 3 };
    const history = { ...input, ...source([original, correction, reverted]), feedback: [known] };
    const visible = (patch: Partial<BriefInput>) => brief({ ...history, ...patch }).ranked.flatMap(s => s.members);
    expect(visible({ cursor: 1 })).toEqual([report]);
    expect(visible({ cursor: 2 })).toEqual([correction, report]);
    expect(visible({ cursor: 3 })).toEqual([report]);
    for (const patch of [{ denied: true }, { floor: 2 }, { requestedStart: 2 }, { disabledFeeds: ['lab'] }]) {
      expect(visible({ cursor: 2, ...patch })).toContainEqual(mirror);
    }
    expect(visible({ cursor: 2, feedback: [action('b', 'known', correction)] })).toContainEqual(mirror);
  });

  it('requires matching evidence beyond an upstream story, title, video-like ID or shared URL', () => {
    const show = (event: FeedEvent, upstream = [link(original)]) =>
      brief({ ...source([original]), feedback: [known], upstream,
        additionalSources: [source([event],{ feedId: event.feedId })] }).ranked.flatMap(s => s.members);
    for (const event of [report, { ...mirror, description: 'Another result' }, { ...mirror, publishedAt: day(2) },
      { ...mirror, kind: 'benchmark' as const }, { ...mirror, canonicalUrl: mirror.canonicalUrl + '?edition=2' }]) {
      expect(show(event, [link(original),link(event)])).toEqual([event]);
    }
    expect(show(mirror, [link(original),link(mirror,'2')])).toEqual([mirror]);
    const alternate = { ...a, feedId: 'mirror', canonicalUrl: 'https://example.org/video-copy', revision: 'replica' };
    expect(brief({ ...source([a]), additionalSources: [source([alternate], { feedId: 'mirror' })],
      feedback: [action('v','known',a)] }).ranked).toEqual([]);
  });
});
