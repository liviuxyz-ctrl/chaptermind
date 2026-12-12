import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as parity from '../src/shared/discovery/parity';
import { gpuAccess, openGpuBatch, stopReceipt } from '../scripts/discovery/gpu.mjs';

const cleanup = [];
const fetchTrap = vi.fn(() => { throw new Error('Unexpected request'); });
beforeEach(() => vi.stubGlobal('fetch', fetchTrap));
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
  vi.unstubAllGlobals();
  expect(fetchTrap).not.toHaveBeenCalled();
});

async function setup(lane = 'managed') {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-fixture-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-12T23:59:30Z');
  const access = { ...gpuAccess(lane, clock), cap: 3 };
  async function open(runtime = parity) {
    const owner = await openGpuBatch(join(dir, 'owner.sqlite'), { parity: runtime, now: () => clock, read: () => access });
    let closed = false;
    const close = owner.close;
    owner.close = () => { if (!closed) close(); closed = true; };
    cleanup.push(owner.close);
    return owner;
  }
  const owner = await open();
  return { owner, access, open, advance: ms => { clock += ms; }, refresh: () => { access.quotaAt = clock; } };
}

function launch(owner, lane = 'managed') {
  const plan = owner.inspect(lane);
  return owner.launch(plan, owner.approve(plan));
}

describe.each(['manual', 'launcher', 'managed'])('CM-110 AC8 %s', lane => {
  it('requires lane-specific authority, cost cap and one explicit approval of the exact plan', async () => {
    const { owner, access } = await setup(lane);
    const key = { manual: 'humanStart', launcher: 'eligibleCli', managed: 'jobReviewed' }[lane];
    access[key] = false;
    expect(() => owner.inspect(lane)).toThrow('grant_changed');
    access[key] = true;
    access.cap = 0;
    expect(() => owner.inspect(lane)).toThrow('cost_cap');
    access.cap = 3;
    const plan = owner.inspect(lane);
    expect(() => owner.launch(plan)).toThrow('approval_required');
    expect(() => owner.approve(structuredClone(plan))).toThrow('unreviewed_plan');
    const approval = owner.approve(plan);
    plan.shards[0].output = 'another-location';
    expect(() => owner.launch(plan, approval)).toThrow('approval_required');
    expect(owner.status().runs).toEqual([]);
  });

  it('persists three verified shards and promotes only a complete stopped batch into staging', async () => {
    const { owner, open } = await setup(lane);
    const run = launch(owner, lane);
    expect(run.plan.shards.map(s => s.rows.length)).toEqual([8, 8, 8]);
    expect(run.plan.limits).toMatchObject({ accelerator: 1, submissions: 1, concurrency: 1, tokensPerRow: 256,
      inputBytes: 2 << 20, outputBytes: 1 << 20, runtimeMs: 600_000, artifactMs: 900_000 });
    expect(run.reserved).toBe(3);
    const results = owner.simulate(run);
    for (const result of results.reverse()) {
      expect(owner.accept(result)).toBe('verified');
      expect(() => owner.stage()).toThrow('incomplete_batch');
    }
    expect(() => owner.accept(results[0])).toThrow('unexpected_shard');
    const stop = stopReceipt(run, 2);
    owner.reconcile(stop);
    expect(owner.reconcile(stop)).toEqual(stop);
    expect(() => owner.reconcile(stopReceipt(run, 1))).toThrow('conflicting_usage');
    const candidate = owner.stage();
    expect(candidate.checksums).toHaveLength(3);
    expect(candidate.snapshot).toBe(run.plan.snapshot);
    expect(candidate.candidate).toMatch(/^[a-f0-9]{64}$/);
    const reopened = await open();
    expect(reopened.stage()).toEqual(candidate);
    expect(reopened.status()).toMatchObject({ shutdownUnconfirmed: false, staged: candidate,
      runs: [{ planHash: run.planHash, operation: run.operation, reserved: 0, stop }] });
    expect(() => reopened.inspect(lane)).toThrow('nothing_missing');
  });

  it('quarantines duplicate rows and reissues only missing work after reconciliation', async () => {
    const { owner, open, advance, refresh } = await setup(lane);
    const run = launch(owner, lane);
    const [first, bad, late] = owner.simulate(run);
    owner.accept(first);
    bad.rows[1] = bad.rows[0];
    expect(owner.accept(bad)).toBe('quarantined');
    expect(() => owner.accept(late)).toThrow('stale_attempt');
    expect(() => owner.stage()).toThrow('incomplete_batch');
    advance(86_400_000);
    refresh();
    owner.close();
    const restarted = await open();
    expect(restarted.status()).toMatchObject({ checkpoints: [0], shutdownUnconfirmed: true, staged: null,
      runs: [{ interrupted: true, rejected: 1, reserved: 3 }] });
    expect(() => restarted.inspect(lane)).toThrow('shutdown_unconfirmed');
    for (const change of [{ stopped: false }, { cleaned: false }, { retrieved: false }, { credits: 4 },
      { confirmedBy: 'foreign' }, { reservation: 'other' }, { job: 'wrong' }]) {
      expect(() => restarted.reconcile({ ...stopReceipt(run, 1), ...change })).toThrow('unverified_stop');
      expect(restarted.status().runs[0].reserved).toBe(3);
    }
    restarted.reconcile(stopReceipt(run, 1));
    expect(() => restarted.stage()).toThrow('incomplete_batch');
    const retry = launch(restarted, lane);
    expect(retry.plan.shards.map(s => s.index)).toEqual([1, 2]);
    expect(() => restarted.accept(late)).toThrow('stale_attempt');
    expect(() => restarted.reconcile(stopReceipt(run, 1))).toThrow('unverified_stop');
    for (const result of restarted.simulate(retry)) restarted.accept(result);
    restarted.reconcile(stopReceipt(retry, 2));
    expect(restarted.stage().checksums[0]).toBe(first.checksum);
  });

  it('fences pending artifacts on disconnect and holds an unconfirmed stop through reopen', async () => {
    const { owner, open } = await setup(lane);
    const run = launch(owner, lane);
    const [first, second] = owner.simulate(run);
    owner.accept(first);
    owner.interrupt(run.operation);
    expect(() => owner.accept(second)).toThrow('stale_attempt');
    owner.close();
    const restarted = await open();
    expect(restarted.status()).toMatchObject({ checkpoints: [0], shutdownUnconfirmed: true });
    expect(() => restarted.inspect(lane)).toThrow('shutdown_unconfirmed');
    restarted.reconcile(stopReceipt(run, 3));
    expect(restarted.status().shutdownUnconfirmed).toBe(false);
  });
});

describe('B7 admission, limits and result identity', () => {
  it.each(['changed build', 'missing runtime', 'failed parity'])(
    'keeps shutdown evidence accessible after restart with %s', async mode => {
      const { owner, open } = await setup();
      const run = launch(owner);
      const [first, late] = owner.simulate(run);
      owner.accept(first);
      owner.interrupt(run.operation);
      owner.close();
      const replacement = await parity.syntheticParityFixture();
      replacement.manifest.candidate.digest = replacement.candidate.build.digest = 'b'.repeat(64);
      const { manifest, probes, reference, candidate } = replacement;
      expect((await parity.compareParity(manifest, probes, reference, candidate)).passed).toBe(true);
      if (mode === 'failed parity') manifest.candidate.verified = false;
      const restarted = await open(mode === 'missing runtime' ? null :
        { ...parity, syntheticParityFixture: async () => replacement });
      expect(restarted.status()).toMatchObject({ runtimeMatches: false, shutdownUnconfirmed: true, checkpoints: [0],
        runs: [{ operation: run.operation, planHash: run.planHash, reserved: 3 }] });
      const stop = stopReceipt(run, 2);
      expect(() => restarted.reconcile({ ...stop, planHash: 'wrong' })).toThrow('unverified_stop');
      expect(restarted.status().shutdownUnconfirmed).toBe(true);
      const reason = mode === 'changed build' ? 'snapshot_changed' : 'runtime_unavailable';
      expect(() => restarted.accept(late)).toThrow(reason);
      expect(() => restarted.simulate(run)).toThrow(reason);
      expect(restarted.reconcile(stop)).toEqual(stop);
      expect(() => restarted.stage()).toThrow(reason);
      expect(() => restarted.inspect('managed')).toThrow(reason);
      restarted.close();
      const restored = await open();
      expect(restored.status()).toMatchObject({ shutdownUnconfirmed: false, staged: null,
        checkpoints: [0], runs: [{ reserved: 0, stop }] });
      expect(restored.inspect('managed').shards.map(s => s.index)).toEqual([1, 2]);
    });

  it('serializes competing approvals across two connections and rejects replay', async () => {
    const { owner, open } = await setup();
    const peer = await open();
    const a = owner.inspect('managed'), b = peer.inspect('managed');
    const grant = owner.approve(a), other = peer.approve(b);
    const run = owner.launch(a, grant);
    expect(() => owner.launch(a, grant)).toThrow('approval_required');
    expect(() => peer.launch(b, other)).toThrow('shutdown_unconfirmed');
    expect(() => peer.accept(owner.simulate(run)[0])).toThrow('stale_attempt');
    expect(peer.status().runs).toHaveLength(1);
  });

  it('enforces quota freshness, claim, grant and daily reservation at dispatch', async () => {
    const { owner, advance, access, refresh } = await setup();
    const plan = owner.inspect('managed');
    const approval = owner.approve(plan);
    advance(60_001);
    expect(() => owner.launch(plan, approval)).toThrow('stale_quota');
    refresh();
    const next = owner.inspect('managed');
    const grant = owner.approve(next);
    access.claim = 'replaced';
    expect(() => owner.launch(next, grant)).toThrow('grant_changed');
    access.claim = 'owner-1';
    for (let i = 0; i < 2; i++) {
      const run = launch(owner);
      owner.interrupt(run.operation);
      owner.reconcile(stopReceipt(run, 3));
    }
    expect(() => launch(owner)).toThrow('daily_limit');
    expect(owner.status().runs).toHaveLength(2);
  });

  it.each(['missing', 'wrong location', 'oversize', 'nonfinite', 'dimension', 'runtime', 'profile', 'checksum', 'attempt'])(
    'blocks %s output without partial staging', async fault => {
      const { owner } = await setup();
      const run = launch(owner);
      const [result] = owner.simulate(run);
      if (fault === 'missing') result.rows.pop();
      if (fault === 'wrong location') result.output += '-other';
      if (fault === 'oversize') result.extra = 'x'.repeat(1 << 20);
      if (fault === 'nonfinite') result.rows[0].vector[0] = NaN;
      if (fault === 'dimension') result.rows[0].vector.pop();
      if (fault === 'runtime') result.runtime = 'other';
      if (fault === 'profile') result.profile = 'other';
      if (fault === 'checksum') result.checksum = 'wrong';
      if (fault === 'attempt') result.attempt++;
      expect(owner.accept(result)).toBe('quarantined');
      expect(owner.status()).toMatchObject({ staged: null, checkpoints: [], shutdownUnconfirmed: true });
    });

  it('limits managed polling, closes the ten-minute window and still allows settlement', async () => {
    const { owner, advance } = await setup();
    const run = launch(owner);
    const [late] = owner.simulate(run);
    for (let i = 1; i <= 20; i++) {
      expect(owner.poll(run.operation)).toBe(i);
      expect(() => owner.poll(run.operation)).toThrow('poll_limit');
      advance(30_000);
    }
    expect(() => owner.accept(late)).toThrow('expired');
    expect(owner.status()).toMatchObject({ expired: true, shutdownUnconfirmed: true });
    owner.reconcile(stopReceipt(run, 1));
  });

  it('settles a delayed stop after expiry without restoring artifact access or staging', async () => {
    const { owner, advance, open } = await setup();
    const run = launch(owner);
    for (const result of owner.simulate(run)) owner.accept(result);
    advance(600_000);
    expect(() => owner.simulate(run)).toThrow('expired');
    owner.close();
    const restarted = await open();
    expect(restarted.status()).toMatchObject({ shutdownUnconfirmed: true, checkpoints: [0, 1, 2] });
    advance(300_001);
    restarted.reconcile(stopReceipt(run, 2));
    expect(() => restarted.simulate(run)).toThrow('stale_attempt');
    expect(() => restarted.stage()).toThrow('expired');
    expect(() => restarted.inspect('managed')).toThrow('nothing_missing');
    const status = restarted.status();
    expect(status).toMatchObject({ shutdownUnconfirmed: false, staged: null, runs: [{ reserved: 0 }] });
    expect(JSON.stringify(status)).not.toContain('Short clip');
  });

  it('reserves the fixed all-in worst case within each plan cap and sums actual costs per UTC day', async () => {
    const { owner, access, advance, refresh } = await setup();
    access.cap = 2;
    expect(() => owner.inspect('managed')).toThrow('cost_cap');
    access.cap = 5;
    for (const credits of [1, 2, 1]) {
      const run = launch(owner);
      expect(run.reserved).toBe(3);
      owner.reconcile(stopReceipt(run, credits));
    }
    expect(() => launch(owner)).toThrow('daily_limit');
    advance(30_000);
    refresh();
    expect(launch(owner).reserved).toBe(3);
  });

  it('blocks new artifacts and staging after revocation while still recording the stop receipt', async () => {
    const { owner, access } = await setup();
    const run = launch(owner);
    const results = owner.simulate(run);
    for (const result of results) owner.accept(result);
    access.policy++;
    expect(() => owner.accept(results[0])).toThrow('grant_changed');
    owner.reconcile(stopReceipt(run, 2));
    expect(() => owner.stage()).toThrow('grant_changed');
    expect(owner.status().staged).toBeNull();
  });
});
