import { describe, expect, it } from 'vitest';
import { cutoverFixture } from '../scripts/discovery/inventory-cutover.mjs';

const clip = 'cmPilot0001';
function trial() {
  let time = Date.parse('2026-12-12T08:00:00Z');
  const owner = cutoverFixture(() => time);
  return { owner, first: owner.initialWriter, advance: ms => { time += ms; } };
}

describe('CM-112 private restore and canary handback', () => {
  it('AC4 withholds restored data until independent current revocations and tombstones match', () => {
    const { owner, first } = trial();
    expect(owner.receipt.status).toBe('verified');
    expect(owner.receipt.excluded).toEqual(expect.arrayContaining(['grants', 'reservations', 'private-edits']));
    expect(owner.read(owner.original)[0].attachment.bytes.length).toBeGreaterThan(0);
    const stale = owner.ownerLog();
    owner.revoke(first);
    expect(() => owner.read(owner.original)).toThrow('Reader denied');
    const revoked = owner.ownerLog();
    owner.remove(first, clip, 3);
    const current = owner.ownerLog();
    owner.freeze(first);
    const corrupted = structuredClone(current);
    corrupted.events[0].kind = 'pause';
    for (const log of [undefined, stale, revoked, corrupted, { ...current, snapshot: 'other' }]) {
      expect(() => owner.stage(log, 'canary')).toThrow('Current owner log required');
      expect(() => owner.read(owner.original)).toThrow('Quarantined');
      expect(() => owner.activate({ destination: 'canary' })).toThrow('Quarantined');
      expect(owner.status()).toMatchObject({ writer: null, staged: null });
    }
    const plan = owner.stage(current, 'canary');
    expect(plan).toMatchObject({ from: 7, through: 9, applied: 2 });
    expect(() => owner.read(owner.original)).toThrow('Quarantined');
    const writer = owner.activate(plan);
    expect(() => owner.read(owner.original)).toThrow('Reader denied');
    expect(owner.read(owner.enroll(writer))).toEqual([]);
    expect(() => owner.edit(writer, clip, 4, 'Short clip B')).toThrow('Stale or deleted entry');
  });

  it('AC4 rejects stale stage approvals and expired artifacts at activation', () => {
    const { owner, first, advance } = trial();
    owner.freeze(first);
    const review = owner.stage(owner.ownerLog(), 'canary');
    expect(() => owner.stage(undefined, 'canary')).toThrow();
    expect(() => owner.activate(review)).toThrow('Quarantined');
    const fresh = owner.stage(owner.ownerLog(), 'canary');
    expect(() => owner.activate(review)).toThrow('Quarantined');
    advance(86400000);
    expect(() => owner.activate(fresh)).toThrow('Expired export');
    expect(owner.status().writer).toBeNull();
    expect(() => owner.read(owner.original)).toThrow('Quarantined');
  });

  it('AC5 reopens only a fresh source epoch on failure before cutover', () => {
    const { owner, first } = trial();
    owner.hold(first);
    const reader = owner.enroll(first);
    owner.freeze(first);
    const interrupted = owner.stage(owner.ownerLog(), 'canary');
    expect(() => owner.edit(first, clip, 3, 'Short clip B')).toThrow('Writer fenced');
    const reopened = owner.activate(owner.stage(owner.ownerLog(), 'source'));
    expect(() => owner.activate(interrupted)).toThrow('Quarantined');
    expect(owner.status()).toMatchObject({ writer: 'source', epoch: 2, reserved: 1 });
    expect(() => owner.read(reader)).toThrow('Reader denied');
    expect(() => owner.edit(first, clip, 3, 'Short clip B')).toThrow('Writer fenced');
    expect(() => owner.edit({ ...reopened }, clip, 3, 'Short clip B')).toThrow('Writer fenced');
    expect(() => owner.hold(reopened)).toThrow('Credit held');
    owner.edit(reopened, clip, 3, 'Short clip B');
    expect(owner.read(owner.enroll(reopened))[0].revision).toBe(4);
  });

  it('AC5 transfers a verified canary delta before reopening, preserving edits and uncertain spend', () => {
    const { owner, first } = trial();
    owner.freeze(first);
    const second = owner.activate(owner.stage(owner.ownerLog(), 'canary'));
    const reader = owner.enroll(second);
    const stale = owner.ownerLog();
    expect(() => owner.edit(first, clip, 3, 'Short clip B')).toThrow('Writer fenced');
    owner.edit(second, clip, 3, 'Short clip B');
    owner.hold(second);
    const edited = owner.read(reader);
    expect(edited[0]).toMatchObject({ title: 'Short clip B', revision: 4 });
    owner.freeze(second);
    expect(() => owner.stage(stale, 'source')).toThrow('Current owner log required');
    expect(() => owner.read(reader)).toThrow('Quarantined');
    expect(owner.status()).toMatchObject({ writer: null, reserved: 1 });
    const reverse = owner.stage(owner.ownerLog(), 'source');
    expect(reverse).toMatchObject({ from: 7, through: 9, applied: 2 });
    const third = owner.activate(reverse);
    expect(owner.status()).toMatchObject({ writer: 'source', epoch: 3, reserved: 1 });
    for (const old of [first, second]) expect(() => owner.remove(old, clip, 4)).toThrow('Writer fenced');
    expect(() => owner.read(reader)).toThrow('Reader denied');
    expect(owner.read(owner.enroll(third))).toEqual(edited);
    expect(() => owner.confirm(third, owner.review(third))).toThrow('Owner review required');
    expect(() => owner.hold(third)).toThrow('Credit held');
  });

  it('AC5 preserves a canary deletion and revocation when returning to the former source', () => {
    const { owner, first } = trial();
    owner.freeze(first);
    const canary = owner.activate(owner.stage(owner.ownerLog(), 'canary'));
    owner.remove(canary, clip, 3);
    owner.revoke(canary);
    owner.freeze(canary);
    const returned = owner.activate(owner.stage(owner.ownerLog(), 'source'));
    expect(owner.read(owner.enroll(returned))).toEqual([]);
    expect(() => owner.read(owner.original)).toThrow('Reader denied');
    expect(() => owner.edit(returned, clip, 4, 'Short clip B')).toThrow('Stale or deleted entry');
  });

  it.each(['pause', 'changeQuery'])('AC7 denies obsolete watch approval after %s despite unexpired terms', change => {
    const { owner, first } = trial();
    const previous = owner.review(first);
    const stale = owner.ownerLog();
    owner[change](first);
    owner.freeze(first);
    expect(() => owner.stage(stale, 'canary')).toThrow('Current owner log required');
    const current = owner.activate(owner.stage(owner.ownerLog(), 'canary'));
    const review = owner.review(current);
    expect(review.version).toBe(previous.version + 1);
    expect(review.expires).toBe(previous.expires);
    expect(() => owner.confirm(current, previous)).toThrow('Owner review required');
    for (const ticket of [previous, review]) expect(() => owner.dispatch(current, ticket)).toThrow('Dispatch blocked');
    expect(owner.status()).toMatchObject({ dispatches: 0, watch: change === 'pause' ? 'paused' : 'awaiting confirmation' });
    if (change === 'pause') {
      expect(() => owner.confirm(current, review)).toThrow('Owner review required');
    } else {
      expect(review.terms).not.toBe(previous.terms);
      owner.confirm(current, review);
      expect(() => owner.dispatch(current, previous)).toThrow('Dispatch blocked');
      owner.dispatch(current, review);
      expect(owner.status().dispatches).toBe(1);
    }
  });

  it('AC7 retains an exhausted allowance when handing a canary back to the source', () => {
    const { owner, first } = trial();
    owner.freeze(first);
    const canary = owner.activate(owner.stage(owner.ownerLog(), 'canary'));
    const reviewed = owner.review(canary);
    owner.confirm(canary, reviewed);
    owner.dispatch(canary, reviewed);
    owner.freeze(canary);
    const returned = owner.activate(owner.stage(owner.ownerLog(), 'source'));
    expect(() => owner.confirm(returned, reviewed)).toThrow('Owner review required');
    expect(() => owner.dispatch(returned, reviewed)).toThrow('Dispatch blocked');
    expect(owner.status()).toMatchObject({ dispatches: 1, watch: 'exhausted' });
  });

  it('AC7 blocks unchanged enabled state until confirmation and checks expiry again on dispatch', () => {
    const { owner, first, advance } = trial();
    const saved = owner.review(first);
    owner.freeze(first);
    const current = owner.activate(owner.stage(owner.ownerLog(), 'canary'));
    expect(() => owner.dispatch(current, saved)).toThrow('Dispatch blocked');
    expect(() => owner.confirm(current, saved)).toThrow('Owner review required');
    const fresh = owner.review(current);
    owner.confirm(current, fresh);
    expect(() => owner.dispatch(current, saved)).toThrow('Dispatch blocked');
    advance(3600000);
    expect(() => owner.dispatch(current, fresh)).toThrow('Dispatch blocked');
    expect(owner.status().dispatches).toBe(0);
  });
});
