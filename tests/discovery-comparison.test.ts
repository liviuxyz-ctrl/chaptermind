import { describe, expect, it } from 'vitest';
import { buildBrief, type Story } from '../src/shared/discovery/brief';
import { comparisonSample, type MorningDay } from '../src/shared/discovery/comparison';
import { revisionOf } from '../src/shared/discovery/protocol';

const clip = 'cmPilot0001';
const lecture = 'cmPilot0002';
const mornings = [
  { day: 1, cursors: [4, 1, 5], ranked: [clip, 'b2', 'r1', 'r2', 'r3'], next: 'b3',
    newest: [clip, 'r3', 'r1', 'b3', 'b2'], engineDay: '2026-12-09' },
  { day: 2, cursors: [4, 4, 6], ranked: ['r1', clip, 'b2', 'r2', lecture], next: 'r3',
    newest: ['r1', lecture, clip, 'r3', 'b3'], engineDay: '2026-12-12' },
] as const;
const lead = (story: Story) => story.lead.itemId;

describe('frozen cross-source mornings', () => {
  for (const { day, cursors, ranked, next, newest, engineDay } of mornings) {
    it(`keeps day ${day} bounded to its latest poll and verifies every revision`, async () => {
      const sample = await comparisonSample(day, 'dev');
      const date = '2026-12-' + (10 + day);
      expect(sample).toMatchObject({ spaceId: 'dev', watchId: 'lecture-memory', watchVersion: 1,
        now: Date.parse(date + 'T07:15:00Z'), timeZone: 'UTC', morning: '07:00', feedback: [], entries: [] });
      const sources = [sample, ...sample.additionalSources!];
      expect(sources.map(s => s.feedId)).toEqual(['bench', 'lab', 'rel']);
      expect(sources.map(s => s.cursor)).toEqual(cursors);
      for (const source of sources) {
        expect(source.page).toMatchObject({ generation: 7, floor: 1, next: source.cursor, latestSeq: source.cursor,
          items: source.events, coverageVersion: day === 1 ? 1 : 5, lastSuccessAt: date + 'T06:00:00.000Z',
          nextDueAt: date + 'T12:00:00.000Z', hasMore: false });
        for (const [i, event] of source.events.entries()) {
          expect(event.seq).toBe(i + 1);
          expect(event.observedAt <= source.page!.lastSuccessAt!).toBe(true);
          expect(event.revision).toBe(await revisionOf(event));
          expect(event.kind).toBe(source.feedId === 'lab' ? 'video' : source.feedId === 'rel' ? 'release' : 'benchmark');
        }
      }
      if (day === 2) {
        const [a, b, restored] = sources[1]!.events;
        expect(a!.revision).not.toBe(b!.revision);
        expect(restored!.revision).toBe(a!.revision);
        expect(sources[2]!.events[0]!.revision).not.toBe(sources[2]!.events[5]!.revision);
      }
    });

    it(`preserves both orders and independent evidence in every day ${day} source permutation`, async () => {
      const sample = await comparisonSample(day, 'dev');
      const sources = [sample, ...sample.additionalSources!];
      const baseline = buildBrief(sample);
      expect(baseline.ranked.map(lead)).toEqual(ranked);
      expect(baseline.newest.map(lead)).toEqual(newest);
      expect(baseline.next?.lead.itemId).toBe(next);
      expect(baseline).toMatchObject({ coverage: 'Current', pending: 0, due: true,
        exclusions: { muted: 1, noSignal: 1, invalid: 0, hidden: 0, copies: 1, belowCut: day } });
      const engine = baseline.ranked.find(story => lead(story) === 'r1')!;
      expect(engine.members.map(e => e.itemId).sort()).toEqual(['b1', 'r1', 'rm']);
      expect(engine.lead.seq).toBe(day === 1 ? 1 : 6);
      expect(engine.latestDay).toBe(engineDay);
      expect(baseline.ranked.find(s => lead(s) === clip)?.lead.seq).toBe(day === 1 ? 1 : 3);
      for (const first of sources) {
        const rest = sources.filter(s => s !== first);
        for (const additionalSources of [rest, [...rest].reverse()]) {
          const result = buildBrief({ ...sample, ...first, additionalSources });
          result.statuses.sort((a, b) => a.feedId!.localeCompare(b.feedId!));
          expect(result).toEqual(baseline);
        }
      }
    });
  }

  it('isolates caller edits and rejects aggregate scopes and unknown days', async () => {
    const sample = await comparisonSample(1, 'dev');
    sample.additionalSources![0]!.events[0]!.title = 'modified';
    const fresh = await comparisonSample(1, 'another');
    expect(fresh.spaceId).toBe('another');
    expect(fresh.additionalSources![0]!.events[0]!.title).not.toBe('modified');
    expect(fresh.topicsCare).toHaveLength(4);
    for (const space of ['', ' ', 'all']) await expect(comparisonSample(1, space)).rejects.toThrow(RangeError);
    await expect(comparisonSample(3 as MorningDay, 'dev')).rejects.toThrow(RangeError);
  });
});

it('CM-161 keeps the independent startup test after Known and shows the sourced correction on Morning 2', async () => {
  const first = await comparisonSample(1, 'dev');
  const release = buildBrief(first).ranked.find(s => lead(s) === 'r1')!;
  const mirror = release.members.find(m => m.itemId === 'rm')!;
  expect(mirror.revision).not.toBe(release.lead.revision);
  const known = { id: 'release-known', action: 'known' as const, spaceId: 'dev', watchId: first.watchId,
    itemId: release.lead.itemId, revision: release.lead.revision, feedId: release.lead.feedId };
  for (const day of [1, 2] as const) {
    const input = await comparisonSample(day, 'dev');
    const result = buildBrief({ ...input, feedback: [known] });
    for (const order of [result.ranked, result.newest]) {
      const evidence = order.find(story => story.members.some(e => e.itemId === 'b1'))!;
      expect(evidence.members.map(e => e.itemId)).toEqual(day === 1 ? ['b1'] : ['r1', 'b1']);
      expect(evidence.copies).toBe(0);
      if (day === 2) {
        expect(evidence.lead).toMatchObject({ feedId: 'rel', publisherId: 'rel', seq: 6,
          title: 'Engine 1 memory cap correction' });
        expect(evidence.lead.revision).not.toBe(known.revision);
      }
    }
    const undo = { ...known, id: 'revert', targetId: known.id, action: 'undo' as const };
    expect(buildBrief({ ...input, feedback: [known, undo] })).toEqual(buildBrief(input));
  }
});
