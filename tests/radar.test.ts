import { afterEach, describe, expect, it, vi } from 'vitest';
import fixture from '../docs/specs/discovery/radar.json';
import { rankRadar, type RadarCandidate, type RadarInput, type RadarPick } from '../src/shared/radar';
import { cloneDefaultSpaces } from '../src/shared/spaces';
import type { KnowledgeEntry } from '../src/shared/types';

const external = vi.hoisted(() => vi.fn(() => { throw new Error('Unexpected external call'); }));
vi.mock('../src/shared/ai-client', () => ({ callAiProvider: external, callAiProviderDetailed: external }));

const now = Date.parse(fixture.now);
const candidates: RadarCandidate[] = fixture.rows.map(([videoId, publishedAt, title, description]) => ({
  videoId: videoId!, publishedAt: publishedAt ?? null, title: title!, description: description!,
}));
const entries = fixture.library.map(({ entity, ...row }): KnowledgeEntry => ({
  ...row,
  url: '', channelName: '', channelUrl: '', durationSec: 60, savedAt: now, updatedAt: now,
  aiProviderUsed: 'fixture', tldr: '', chapters: [], aiSponsors: [], sponsorBlockCount: 0,
  sponsorTimeStrippedSec: 0, tags: [], keyTakeaways: [], cleanedTranscript: [],
  entities: [{ name: entity, type: 'model', note: '', timestampSec: 0 }],
}));
const spaces = cloneDefaultSpaces();
spaces.push({ ...spaces[0]!, id: 'other', name: 'Other' });
const input: RadarInput = {
  spaceId: fixture.spaceId, spaces, entries, candidates, now,
  topicsCare: fixture.care, topicsIgnore: fixture.ignore,
};
const ids = (picks: RadarPick[]) => picks.map((p) => p.videoId);
const rank = (rows: RadarCandidate[]) => rankRadar({ ...input, candidates: rows });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('offline Radar', () => {
  it('AC1: ranks the 20-row snapshot independently of row order', () => {
    expect(candidates).toHaveLength(20);
    const result = rank(candidates);
    expect(ids(result.shortlist)).toEqual(fixture.expected.shortlist);
    expect(ids(result.newestFirst)).toEqual(fixture.expected.newestFirst);
    expect(result.nextEligible?.videoId).toBe(fixture.expected.nextEligible);
    expect(result.exclusions).toEqual({ ignored: 2, noSignal: 3, duplicate: 1, invalid: 0, belowCut: 9 });
    for (let i = 0; i < candidates.length; i++) {
      expect(rank([...candidates.slice(i), ...candidates.slice(0, i)].reverse())).toEqual(result);
    }
  });

  it('AC2: explains update, title, secondary metadata and library signals without private details', () => {
    const { shortlist, newestFirst, nextEligible } = rank(candidates);
    expect(shortlist[0]).toMatchObject({ mayUpdate: true, reason: 'May update something in your Library' });
    for (const pick of [...shortlist.slice(1), nextEligible!]) expect(pick.reason).toBe('Matches your topics');
    for (const pick of newestFirst) expect(pick.reason).toMatch(/description/);
    const libraryOnly = rank([candidates[17]!]).shortlist[0]!;
    expect(libraryOnly.reason).toBe('Related to your Library');
    for (const pick of [...shortlist, ...newestFirst, nextEligible!, libraryOnly]) {
      expect(Object.keys(pick).sort()).toEqual(['mayUpdate', 'publishedAt', 'reason', 'title', 'videoId']);
      expect(pick.reason).not.toContain(entries[0]!.title);
    }
  });

  it('AC2: puts invalid, missing and future days last and uses ASCII ties', () => {
    const rows = ['2026-02-30', null, '2026-12-13', '2020-01-01', '2020-01-01'].map((publishedAt, i) => ({
      title: 'Inference', videoId: '0123456789' + 'a_ZbA'[i], publishedAt,
    }));
    const result = rank(rows);
    expect(result.shortlist.map((p) => p.videoId.at(-1))).toEqual(['A', 'b', 'Z', '_', 'a']);
    expect(result.shortlist.slice(2).every((p) => p.publishedAt === null)).toBe(true);
    expect(result.newestFirst).toEqual(result.shortlist);
  });

  it('AC3: mutes beat priority and update signals even past title clipping', () => {
    const muted = candidates.filter((row) => fixture.expected.muted.includes(row.videoId));
    muted.push({ ...candidates[0]!, title: 'Orchid 4 inference update' + ' '.repeat(320) + 'giveaway' });
    expect(rank(muted).exclusions.ignored).toBe(3);
    const none = candidates.filter((row) => fixture.expected.noSignal.includes(row.videoId));
    expect(rank(none).exclusions.noSignal).toBe(3);
  });

  it('AC3: only active in-Space entries affect results, including legacy category resolution', () => {
    const foreign = entries[1]!;
    const baseline = rankRadar({ ...input, entries: [entries[0]!] });
    for (const patch of [
      { spaceId: 'other' }, { spaceId: 'deleted' }, { spaceId: 'dev', trashedAt: now },
      { spaceId: 'dev', stance: 'exclude' }, { spaceId: undefined, category: 'finance' },
    ] as const) {
      expect(rankRadar({ ...input, entries: [entries[0]!, { ...foreign, ...patch }] })).toEqual(baseline);
    }
    const legacy = { ...foreign, spaceId: undefined, category: 'finance' };
    const finance = rankRadar({ ...input, spaceId: 'finance', entries: [legacy] });
    expect(finance.shortlist[0]).toMatchObject({ videoId: 'radar000015', mayUpdate: true });
    expect(rank(candidates)).toEqual(baseline);
  });

  it('AC4: uses only supplied data and clock without mutating the snapshot', () => {
    const snapshot = structuredClone(input);
    vi.stubGlobal('fetch', external);
    vi.stubGlobal('XMLHttpRequest', external);
    vi.stubGlobal('chrome', { tabs: { create: external }, runtime: { sendMessage: external } });
    vi.stubGlobal('window', { open: external });
    vi.spyOn(Date, 'now').mockImplementation(external);
    rankRadar(input);
    expect(input).toEqual(snapshot);
    expect(external).not.toHaveBeenCalled();
  });

  it('AC5: returns only real picks and never fills invalid scopes', () => {
    expect(rank(candidates.slice(0, 3)).shortlist).toHaveLength(3);
    expect(rank([])).toMatchObject({ shortlist: [], newestFirst: [], nextEligible: null });
    for (const spaceId of ['', 'all', 'deleted']) {
      expect(rankRadar({ ...input, spaceId })).toMatchObject({ shortlist: [], newestFirst: [], nextEligible: null });
    }
  });

  it('AC5: rejects every conflicting variant, malformed ID and blank title', () => {
    const first = candidates[0]!;
    for (const patch of [{ title: 'Giveaway' }, { publishedAt: null }, { description: 'different' }, { channelName: 'X' }]) {
      const rows = [first, first, { ...first, ...patch }, { ...first, videoId: '../bad' },
        { ...first, videoId: '0123456789!' }, { ...candidates[1]!, title: '  ' }];
      const result = rank(rows);
      expect(result.exclusions.invalid).toBe(rows.length);
      expect(result.shortlist).toEqual([]);
      expect(result).toEqual(rank(rows.reverse()));
    }
  });
});
