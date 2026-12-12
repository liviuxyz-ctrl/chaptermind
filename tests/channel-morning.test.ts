import { expect, it } from 'vitest';
import { channelMorning, type MorningSource } from '../src/shared/channel-morning';
import { DEFAULT_SPACES } from '../src/shared/spaces';

const channelId = 'UC' + 'a'.repeat(22);
const feedId = 'youtube:' + channelId;
const observedAt = '2026-12-10T07:20:00.000Z';
const first = { feedId, publisherId: channelId, generation: 1, seq: 1, itemId: 'cmPilot0001',
  canonicalUrl: 'https://www.youtube.com/watch?v=cmPilot0001', title: 'Paper workshop', kind: 'video' as const,
  description: null, publishedAt: observedAt, observedAt, revision: '1'.repeat(64) };
const second = { ...first, seq: 2, itemId: 'cmPilot0002', title: 'Paper folding',
  canonicalUrl: 'https://www.youtube.com/watch?v=cmPilot0002', revision: '2'.repeat(64) };
const snapshot = { schema: 'chaptermind.channel.v1' as const, channelId, observedAt, events: [first, second] };
const source: MorningSource = { snapshot, spaceId: 'dev', feedback: [], undoToken: null };
const profile = { spaces: DEFAULT_SPACES, entries: [], topicsCare: ['paper'], topicsIgnore: [],
  now: Date.parse('2026-12-12T06:00:00Z'), timeZone: 'Europe/Bucharest' };

it('shows both same-time IDs once after two calendar days and keeps the observed cutoff explicit', () => {
  const view = channelMorning(source, profile);
  expect(view.localDate).toBe('2026-12-12');
  expect(view.ageDays).toBe(2);
  expect(view.observedAt).toBe(observedAt);
  expect(view.ranked.map(s => s.lead.itemId).sort()).toEqual([first.itemId, second.itemId]);
  expect(view.newest.map(s => s.lead.itemId).sort()).toEqual([first.itemId, second.itemId]);
  expect(view.missedSlots).toBe(0);
  expect(view).toEqual(channelMorning(source, profile));
});

it('uses the Space journal without creating new feedback and keeps a correction visible', () => {
  const known = { itemId: first.itemId, revision: first.revision, action: 'known' as const };
  const useful = { itemId: second.itemId, revision: second.revision, action: 'useful' as const };
  const review = { ...source, feedback: [known, useful] };
  const view = channelMorning(review, profile);
  expect(view.ranked.map(s => s.lead.itemId)).toEqual([second.itemId]);
  expect(view.ranked[0]?.useful).toBe(true);
  const updated = { ...first, seq: 3, revision: '3'.repeat(64), title: 'Paper workshop update' };
  const later = channelMorning({ ...review, snapshot: { ...snapshot, schema: 'chaptermind.channel.v2',
    events: [...snapshot.events, updated], missedSlots: 2, lastMissedAfterSeq: 2 } }, profile);
  const hidden = channelMorning({ ...review, feedback: [known] }, profile);
  expect(hidden.undoDescription).toBe('Undo will remove “Already known” from “Paper workshop”.');
  const corrected = channelMorning({ ...source, feedback: [known],
    snapshot: { ...snapshot, events: [...snapshot.events, updated] } }, profile);
  expect(corrected.undoDescription).toBe('Undo will remove “Already known” from an earlier version of “Paper workshop”.');
  expect(later.missedSlots).toBe(2);
  expect(later.ranked.map(s => s.lead.title).sort()).toEqual([second.title, updated.title]);
  expect(review.feedback).toEqual([known, useful]);
  expect(channelMorning({ ...source, spaceId: 'finance' }, profile).ranked).toHaveLength(2);
});

it('respects muted titles, missing profiles and time-zone boundaries', () => {
  expect(channelMorning(source, { ...profile, topicsIgnore: ['folding'] }).ranked.map(s => s.lead.itemId))
    .toEqual([first.itemId]);
  expect(() => channelMorning({ ...source, spaceId: 'all' }, profile)).toThrow();
  expect(() => channelMorning({ ...source, spaceId: 'missing' }, profile)).toThrow();
  expect(channelMorning(source, { ...profile, now: Date.parse('2026-12-10T22:15:00Z') }).ageDays).toBe(1);
  expect(channelMorning(source, { ...profile, timeZone: 'UTC', now: Date.parse('2026-12-10T22:15:00Z') }).ageDays).toBe(0);
});

it('sorts by publication instant within one day and labels the exact undo target', () => {
  const later = { ...second, publishedAt: '2026-12-10T07:15:00.000Z' };
  const earlier = { ...first, publishedAt: '2026-12-10T07:00:00.000Z' };
  const review = { ...source, snapshot: { ...snapshot, events: [earlier, later] },
    feedback: [{ itemId: first.itemId, revision: first.revision, action: 'useful' as const }] };
  const view = channelMorning(review, profile);
  expect(view.newest.map(s => s.lead.itemId)).toEqual([second.itemId, first.itemId]);
  expect(view.undoLabel).toBe('Undo Useful for Paper workshop');
});
