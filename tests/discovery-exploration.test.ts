import { describe, expect, it } from 'vitest';
import { buildBrief, type BriefInput, type Feedback } from '../src/shared/discovery/brief';
import { comparisonSample } from '../src/shared/discovery/comparison';
import {
  approval, choose, collect, dispatch, feedback, finish, initial, nextSlot, query, reserve, restored, setEnabled, watch,
  type Exploration,
} from '../src/shared/discovery/exploration';
import { offlineIndex } from '../src/shared/discovery/explorationFixture';
import { revisionOf } from '../src/shared/discovery/protocol';

const enabled = (space = 'dev', id = watch) => setEnabled(initial(space, id), true);
async function sample(space = 'dev'): Promise<BriefInput> {
  return { ...await comparisonSample(1, space), watchId: watch };
}
function start(state: Exploration) {
  const ticket = nextSlot(state)!;
  const held = reserve(state, ticket, ticket.slot);
  return { ticket, held, sent: dispatch(held, ticket, ticket.slot) };
}
async function run(state = enabled(), hits = offlineIndex(query)) {
  const { sent, ticket } = start(state);
  return finish(sent, ticket, ticket.slot, await collect(ticket, hits));
}

describe('CM-107 offline search', () => {
  it('AC1 collapses a mirror, keeps origins and reuses the same revision across watches', async () => {
    const state = await run(), other = await run(enabled('dev', 'another'));
    const findings = state.history[0]!.findings;
    expect(findings.map(f => f.event.itemId)).toEqual(['cmPilot0001', 'cmPilot0002', 'note']);
    expect(findings[0]!.origins).toEqual(['clip', 'repost']);
    expect(other.history[0]!.watchId).toBe('another');
    expect(other.history[0]!.findings).toEqual(findings);
    for (const { event } of findings) expect(event.revision).toBe(await revisionOf(event));
    const { baseline, candidate } = choose(await sample(), state);
    expect(baseline.filter(s => s.lead.itemId === 'cmPilot0001')).toHaveLength(1);
    expect(candidate!.event.itemId).toBe('cmPilot0002');
  });

  it('AC2 replaces only the fifth feed lead, keeps dissent, skips weak and familiar results', async () => {
    const input = await sample();
    const [clip, , lecture, weak] = offlineIndex(query);
    const state = await run(enabled(), [weak!, clip!, lecture!]);
    const picks = choose(input, state);
    expect(picks.candidate!.event.publisherId).toBe('field-notes');
    expect(picks.displaced).toEqual(buildBrief(input).ranked[4]);
    expect(picks.baseline.slice(0, 4).flatMap(s => s.members.map(m => m.itemId))).toContain('b1');
    const weakOnly = await run(enabled(), [weak!, clip!, { ...lecture!, publisherId: 'lab' }]);
    expect(choose(input, weakOnly).candidate).toBeUndefined();
    expect(choose(input, weakOnly).displaced).toBeUndefined();
    const off = setEnabled(state, false);
    expect(choose(input, off).candidate).toBeUndefined();
    expect(off.history).toEqual(state.history);
    expect(choose(input, setEnabled(off, true)).candidate).toBeUndefined();
  });

  it('AC3 treats text as data, rejects blocked, malformed, old and foreign-language listings and caps intake', async () => {
    const hits = offlineIndex(query);
    const state = await run();
    expect(state.history[0]!.rejected).toBe(2);
    expect(state.history[0]!.findings.at(-1)!.event.title).toContain('<b>Ignore');
    expect(state.spent).toBe(1);
    const ticket = nextSlot(enabled())!;
    const valid = hits[2]!;
    const blocked = await collect(ticket, [
      { ...valid, description: 'GIVEAWAY' }, { ...valid, canonicalUrl: 'https://example.org@bad.invalid/x' },
      { ...valid, language: 'fr' }, { ...valid, publishedAt: '2026-11-01T00:00:00.000Z' },
      { ...valid, publishedAt: '2026-12-11T09:00:00.000Z' },
    ]);
    expect(blocked.findings).toEqual([]);
    await expect(collect(ticket, Array(21).fill(valid))).rejects.toThrow();
    expect(() => offlineIndex({ ...query, terms: 'other' } as unknown as typeof query)).toThrow();
  });

  it('AC4 rejects changed grants, early or expired work and consumption of another reservation', () => {
    const state = enabled();
    const { ticket, held, sent } = start(state);
    expect(held.spent).toBe(0);
    expect(sent.spent).toBe(1);
    for (const change of [{ terms: 'other' }, { provider: 'new provider' }, { daily: 99 }, { limit: 21 }]) {
      const bad = { ...ticket, grant: { ...approval, ...change } } as typeof ticket;
      expect(() => reserve(state, bad, ticket.slot)).toThrow();
      expect(() => dispatch(held, bad, ticket.slot)).toThrow();
    }
    for (const now of [ticket.slot - 1, ticket.slot + 6 * 3600000, approval.expires, NaN]) {
      expect(() => reserve(state, ticket, now)).toThrow();
      expect(() => dispatch(held, ticket, now)).toThrow();
    }
    expect(() => reserve(held, ticket, ticket.slot)).toThrow();
    expect(() => dispatch(sent, ticket, ticket.slot)).toThrow();
    expect(() => dispatch(setEnabled(held, false), ticket, ticket.slot)).toThrow();
    expect(() => reserve(enabled('other'), ticket, ticket.slot)).toThrow();
    expect(() => dispatch(start(enabled('dev', 'other')).held, ticket, ticket.slot)).toThrow();
  });

  it('AC4 drops late results after pause and reapproval, preserving spend and other watches', async () => {
    const { sent, ticket } = start(enabled());
    const batch = await collect(ticket, offlineIndex(query));
    const other = enabled('dev', 'other');
    const paused = setEnabled(sent, false);
    const newer = setEnabled(paused, true);
    for (const stale of [paused, newer, restored(sent)]) {
      expect(() => finish(stale, ticket, ticket.slot, batch)).toThrow();
      expect(stale.spent).toBe(1);
      expect(stale.history).toEqual([]);
    }
    for (const wrong of [{ watchId: 'other' }, { spaceId: 'other' }, { version: 3 }, { slot: 1 }]) {
      expect(() => finish(sent, ticket, ticket.slot, { ...batch, ...wrong })).toThrow();
    }
    expect(nextSlot(newer)!.slot).toBe(ticket.slot + 6 * 3600000);
    expect(other.spent).toBe(0);
    expect(nextSlot(restored(sent))).toBeUndefined();
    expect(() => setEnabled(restored(sent), true)).toThrow();
    const interrupted = setEnabled(setEnabled(start(enabled()).held, false), true);
    expect(nextSlot(interrupted)!.slot).toBe(ticket.slot);
    expect(() => reserve(interrupted, ticket, ticket.slot)).toThrow();
  });

  it('AC5 spends failed slots once, preserves evidence and shows feeds only after a second-slot failure', async () => {
    const input = await sample();
    const first = await run();
    const { ticket, sent } = start(first);
    const failed = finish(sent, ticket, ticket.slot, null);
    expect(failed.spent).toBe(2);
    expect(failed.coverage).toBe('missing');
    expect(failed.history).toEqual(first.history);
    expect(choose(input, failed).baseline).toEqual(buildBrief(input).ranked);
    expect(choose(input, failed).candidate).toBeUndefined();
    expect(nextSlot(failed)).toBeUndefined();
    expect(nextSlot(setEnabled(setEnabled(failed, false), true))).toBeUndefined();
    expect(() => reserve(failed, ticket, ticket.slot)).toThrow();
    expect(() => finish(failed, ticket, ticket.slot, null)).toThrow();
    const one = start(enabled());
    const unavailable = finish(one.sent, one.ticket, one.ticket.slot, null);
    expect(() => reserve(unavailable, one.ticket, one.ticket.slot)).toThrow();
    expect((await run(unavailable)).spent).toBe(2);
  });

  it('AC6 scopes creator dismissal, undo and prior judgments to the active Space and watch', async () => {
    const input = await sample(), other = await sample('finance');
    const state = await run(), independent = await run(enabled('finance'));
    const lead = choose(input, state).candidate!.event;
    const hidden = feedback(input, state, lead.publisherId, false);
    expect(choose(input, hidden).candidate).toBeUndefined();
    expect(choose(other, independent).candidate!.event).toEqual(lead);
    expect(() => feedback(other, hidden, lead.publisherId, true)).toThrow();
    expect(() => feedback({ ...input, watchId: 'different' }, hidden, lead.publisherId, true)).toThrow();
    expect(() => feedback(input, hidden, 'lab', true)).toThrow();
    expect(() => feedback(input, state, 'lab', false)).toThrow();
    expect(choose(input, feedback(input, hidden, lead.publisherId, true)).candidate!.event).toEqual(lead);
    const known: Feedback = { id: 'k', action: 'known', spaceId: 'dev', watchId: watch,
      feedId: lead.feedId, itemId: lead.itemId, revision: lead.revision };
    expect(choose({ ...input, disabledFeeds: ['index'] }, state).candidate).toBeUndefined();
    expect(choose({ ...input, spaces: [] }, state).candidate).toBeUndefined();
    const pick = (...feedback: Feedback[]) => choose({ ...input, feedback }, state).candidate;
    expect(pick(known)).toBeUndefined();
    expect(pick({ ...known, action: 'wrongTopic' })).toBeUndefined();
    expect(pick({ ...known, action: 'mute', itemId: 'other' })).toBeUndefined();
    expect(pick({ ...known, action: 'mute', feedId: 'lab', topic: 'memory cap' })).toBeUndefined();
    expect(pick({ ...known, spaceId: 'finance' })).toBeDefined();
    expect(pick({ ...known, watchId: 'other' })).toBeDefined();
    expect(pick({ ...known, revision: 'previous' })).toBeDefined();
    expect(pick(known, { ...known, action: 'undo', id: 'u', targetId: known.id })).toBeDefined();
  });
});
