import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openOwner, openPhone, openReader, preview } from '../scripts/discovery/capture.mjs';

const clip = 'https://example.org/short-clip';
const lecture = 'https://example.org/full-lecture';
const day = 86400_000;
let root, clock;
const now = () => clock;
const handles = [];
function keep(handle) {
  handles.push(handle);
  return handle;
}
function stop(handle) {
  handle.close();
  handles.splice(handles.indexOf(handle), 1);
}
const pc = () => keep(openOwner(root, now));
const phone = (label = 'a') => keep(openPhone(root, label, now));
const reader = (label = 'a') => keep(openReader(root, label, now));
function pair(owner, device, role = 'phone') {
  return owner.redeem(owner.invite(device.id, role), device.id, owner.space);
}
function enqueue(device, channel, link = clip) {
  const capture = device.draft(link);
  device.confirm(capture, channel.scope);
  return capture;
}
function lose(channel) {
  return { ...channel, submit(op) { channel.submit(op); throw new Error('Lost receipt'); } };
}
function inject(label, sql) {
  const db = new DatabaseSync(join(root, label + '.sqlite'));
  try { db.exec(sql); } finally { db.close(); }
}

describe.skipIf(typeof process.getuid !== 'function')('CM-109 fictional device stores', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cm109-'));
    clock = Date.parse('2026-12-11T08:00:00Z');
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('No network'); }));
  });
  afterEach(() => {
    for (const handle of handles.splice(0)) handle.close();
    rmSync(root, { force: true, recursive: true });
    const fetch = globalThis.fetch;
    vi.unstubAllGlobals();
    expect(fetch).not.toHaveBeenCalled();
  });

  // This case commits 100 separate SQLite drafts to disk. Allow slow fsync
  // during parallel restores without changing the product deadline or quota.
  it('AC1 saves only a sanitized private draft, survives reboot with no PC and stops at 100', { timeout: 20_000 }, () => {
    const device = phone();
    const capture = device.draft(clip + '?utm_source=demo');
    const before = device.queued(capture);
    expect(before).toMatchObject({ destination: null, op: { link: clip } });
    stop(device);
    const restarted = phone();
    expect(restarted.id).toBe(device.id);
    expect(restarted.queued(capture)).toEqual(before);
    for (const link of [clip + ' ' + lecture, clip + '?token=fake', clip + '#frag', 'http://localhost/',
      'https://name@example.org/short-clip', 'https://example.org.evil.invalid/short-clip', 'x'.repeat(8193)]) {
      expect(() => preview(link)).toThrow('Invalid share');
    }
    for (let n = 1; n < 100; n++) restarted.draft(lecture);
    expect(() => restarted.draft(clip)).toThrow('Not saved');
    expect(restarted.pending()).toBe(100);
    expect(restarted.queued(capture)).toEqual(before);
    restarted.cancel(capture);
    expect(restarted.pending()).toBe(99);
    expect(readdirSync(root)).toEqual(['phone-a.sqlite']);
  });

  it('AC2 consumes one device-bound invitation and keeps listing and receipt access separate', () => {
    const owner = pc(), a = phone(), b = phone('b');
    const invite = owner.invite(a.id, 'phone');
    expect(() => owner.redeem(invite, b.id, owner.space)).toThrow('Denied');
    expect(() => owner.redeem(invite, a.id, 'other')).toThrow('Denied');
    const channel = owner.redeem(invite, a.id, owner.space);
    expect(() => owner.redeem(invite, a.id, owner.space)).toThrow('Denied');
    const receipt = a.deliver(enqueue(a, channel), channel);
    expect(channel.receipt(receipt.operation)).toEqual(receipt);
    expect(pair(owner, b).receipt(receipt.operation)).toBeNull();
    expect(() => channel.pull(0)).toThrow('Denied');
    for (const patch of [{ v: 2 }, { installation: b.id }, { space: 'other' }, { epoch: 2 }]) {
      expect(() => owner.connect({ ...channel.scope, ...patch }).receipt(receipt.operation)).toThrow('Denied');
    }
    const expired = owner.invite(b.id, 'phone');
    clock += 300_000;
    expect(() => owner.redeem(expired, b.id, owner.space)).toThrow('Denied');
  });

  it('AC3 reopens both stores after a lost response and checks the receipt before any resend', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const capture = enqueue(device, channel);
    const asleep = { ...channel, window() { throw new Error('PC asleep'); } };
    expect(() => device.deliver(capture, asleep)).toThrow('PC asleep');
    expect(device.queued(capture).sending).toBe(0);
    expect(() => device.deliver(capture, lose(channel))).toThrow('Lost receipt');
    const { op, deadline, destination } = device.queued(capture);
    expect(device.delivered(capture)).toBeNull();
    expect(owner.counts()).toEqual([1, 1, 1]);
    stop(device);
    stop(owner);
    clock += day;
    const awake = pc(), restarted = phone(), connected = awake.connect(destination);
    expect(connected.window(op)).toBe(deadline);
    const first = connected.submit(op);
    expect(connected.submit(op)).toEqual(first);
    for (const change of [{ link: lecture }, { policy: 2 }, { extra: 'unexpected' }, { v: 2 }]) {
      expect(() => connected.submit({ ...op, ...change })).toThrow();
    }
    const submit = vi.fn();
    expect(restarted.deliver(capture, { ...connected, submit })).toEqual(first);
    expect(submit).not.toHaveBeenCalled();
    expect(restarted.pending()).toBe(0);
    stop(restarted);
    expect(phone().delivered(capture)).toEqual(first);
    expect(awake.counts()).toEqual([1, 1, 1]);
  });

  it('AC3 survives a process exit between owner commit and local acknowledgement', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const capture = enqueue(device, channel);
    stop(device);
    stop(owner);
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { openOwner, openPhone } from './scripts/discovery/capture.mjs';
      const [root, capture, time] = process.argv.slice(1);
      const now = () => Number(time);
      const phone = openPhone(root, 'a', now);
      const channel = openOwner(root, now).connect(phone.queued(capture).destination);
      phone.deliver(capture, { ...channel, submit(op) { channel.submit(op); process.exit(17); } });
    `, root, capture, String(clock)], { timeout: 5000 });
    expect(child.status).toBe(17);
    const recovered = phone(), awake = pc();
    const reconnect = awake.connect(recovered.queued(capture).destination);
    expect(recovered.deliver(capture, reconnect).seq).toBe(1);
    expect(awake.counts()).toEqual([1, 1, 1]);
    const profile = reader(), allowed = pair(awake, profile, 'reader');
    profile.select(allowed.scope);
    expect(profile.stage(allowed)()).toBe(1);
    expect(profile.stage(allowed)()).toBe(1);
    expect(profile.offline().cards).toHaveLength(1);
  });

  it('AC3 refuses a mismatched receipt and an expired or rebound submission window', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const capture = enqueue(device, channel);
    const { op } = device.queued(capture);
    const deadline = channel.window(op);
    expect(() => device.deliver(capture, { ...channel, submit: input =>
      ({ ...channel.submit(input), space: 'wrong' }) })).toThrow('Unverified receipt');
    expect(device.pending()).toBe(1);
    const other = enqueue(device, channel, lecture);
    const paused = device.queued(other).op;
    channel.window(paused);
    clock = deadline;
    expect(() => channel.submit(paused)).toThrow('Denied');
    const renewed = pair(owner, device);
    expect(() => renewed.window({ ...paused, operation: capture })).toThrow('Review required');
    expect(() => renewed.window({ ...paused, operation: other })).toThrow('Review required');
    expect(owner.counts()).toEqual([1, 1, 1]);
  });

  it('AC3 rolls back owner and phone transactions independently and respects cancellation', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const capture = enqueue(device, channel);
    inject('owner', "CREATE TRIGGER interrupt BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'interrupt'); END");
    expect(() => device.deliver(capture, channel)).toThrow('interrupt');
    expect(owner.counts()).toEqual([0, 0, 0]);
    inject('owner', 'DROP TRIGGER interrupt');
    device.cancel(capture);
    expect(() => device.deliver(capture, channel)).toThrow('Cancelled');
    const other = enqueue(device, channel);
    inject('phone-a', "CREATE TRIGGER interrupt BEFORE DELETE ON queue BEGIN SELECT RAISE(ABORT,'interrupt'); END");
    expect(() => device.deliver(other, channel)).toThrow('interrupt');
    expect(device.delivered(other)).toBeNull();
    expect(device.queued(other).sending).toBe(1);
    inject('phone-a', 'DROP TRIGGER interrupt');
    device.cancel(other);
    expect(device.deliver(other, channel).seq).toBe(1);
    expect(owner.counts()).toEqual([1, 1, 1]);
  });

  it('AC3 quarantines digest-only recovery and gives an owner-confirmed replacement no listing rights', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const capture = enqueue(device, channel);
    expect(() => device.deliver(capture, lose(channel))).toThrow();
    const { op } = device.queued(capture);
    owner.revoke(channel.scope.ref);
    expect(() => channel.receipt(op.operation)).toThrow('Denied');
    expect(() => channel.submit(op)).toThrow('Denied');
    owner.advance();
    const replacement = pair(owner, phone('replacement'));
    expect(replacement.receipt(op.operation)).toBeNull();
    expect(() => replacement.window(op)).toThrow();
    expect(() => replacement.window({ ...op, operation: capture })).toThrow();
    expect(() => owner.reconcile(replacement.scope, capture, lecture)).toThrow('Quarantined');
    const proof = owner.reconcile(replacement.scope, capture, clip);
    expect(proof).toMatchObject({ epoch: 2, capture, seq: 1 });
    expect(replacement.receipt(op.operation)).toEqual(proof);
    expect(() => replacement.pull(0)).toThrow('Denied');
    expect(owner.counts()).toEqual([1, 1, 1]);
    const second = phone('second'), independent = pair(owner, second);
    expect(second.deliver(enqueue(second, independent), independent).seq).toBe(2);
    expect(() => owner.reconcile(replacement.scope, undefined, clip)).toThrow('Quarantined');
    expect(owner.counts()).toEqual([2, 2, 2]);
  });

  it('AC4 rejects stale tabs, switched views and interrupted imports, preserving separate checkpoints', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const pending = device.draft(clip);
    for (const link of [clip, lecture]) device.deliver(enqueue(device, channel, link), channel);
    const a = reader(), tab = reader(), b = reader('b');
    const first = pair(owner, a, 'reader'), second = pair(owner, b, 'reader');
    a.select(first.scope);
    b.select(second.scope);
    const delayed = tab.stage(first);
    a.select({ ...first.scope, space: 'another' });
    expect(() => delayed()).toThrow('Stale selection');
    expect(() => a.offline()).toThrow('Locked');
    a.select(first.scope);
    const race = tab.stage(first);
    inject('reader-a', "CREATE TRIGGER quota BEFORE INSERT ON progress BEGIN SELECT RAISE(ABORT,'quota'); END");
    expect(() => a.stage(first)()).toThrow('quota');
    stop(a);
    const reopened = reader();
    expect(() => reopened.offline()).toThrow('Locked');
    inject('reader-a', 'DROP TRIGGER quota');
    expect(reopened.stage(first)()).toBe(2);
    expect(() => race()).toThrow('Stale page');
    expect(tab.offline().cards.map(c => c.link)).toEqual([clip, lecture]);
    expect(() => b.offline()).toThrow('Locked');
    expect(b.stage(second)()).toBe(2);
    expect(() => b.stage(first)).toThrow('Wrong selection');
    expect(device.queued(pending).destination).toBeNull();
  });

  it.each([false, true])('AC8 keeps a denial newer than a delayed final read (warm cache %s)', warm => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    const a = reader(), other = reader(), first = pair(owner, a, 'reader');
    a.select(first.scope);
    if (warm) {
      device.deliver(enqueue(device, channel), channel);
      a.stage(first)();
      expect(a.offline().cursor).toBe(1);
    }
    device.deliver(enqueue(device, channel, lecture), channel);
    let calls = 0;
    const commit = a.stage({
      ...first,
      pull(after) {
        const response = first.pull(after);
        if (++calls === 2) {
          owner.revoke(first.scope.ref);
          expect(() => other.stage(first)).toThrow('Denied');
          expect(() => a.offline()).toThrow('Locked');
        }
        return response;
      },
    });
    expect(() => commit()).toThrow('Stale page');
    expect(() => reader().offline()).toThrow('Locked');
    const fresh = pair(owner, a, 'reader');
    a.select(fresh.scope);
    expect(a.stage(fresh)()).toBe(warm ? 2 : 1);
  });

  it('AC8 revokes in-flight reads and writes, locks stale data and leaves pending work for reconciliation', () => {
    const owner = pc(), device = phone(), channel = pair(owner, device);
    device.deliver(enqueue(device, channel), channel);
    const a = reader(), first = pair(owner, a, 'reader');
    a.select(first.scope);
    a.stage(first)();
    const late = a.stage(first);
    owner.revoke(first.scope.ref);
    expect(() => late()).toThrow('Denied');
    expect(() => a.offline()).toThrow('Locked');
    const second = pair(owner, a, 'reader');
    a.select(second.scope);
    a.stage(second)();
    const pending = enqueue(device, channel);
    const { op } = device.queued(pending);
    channel.window(op);
    owner.advance();
    expect(() => channel.submit(op)).toThrow('Denied');
    expect(() => channel.receipt(op.operation)).toThrow('Denied');
    expect(() => device.deliver(pending, pair(owner, device))).toThrow('Review required');
    expect(device.pending()).toBe(1);
    stop(owner);
    expect(a.offline()).toMatchObject({ stale: true, cursor: 1 });
    clock += 30 * day;
    expect(() => a.offline()).toThrow('Locked');
    expect(() => pc().connect(second.scope).pull(0)).toThrow('Denied');
  });
});
