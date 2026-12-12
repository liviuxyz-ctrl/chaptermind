import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { openLeaseAuthority, runLeaseDrill } from '../scripts/discovery/leases.mjs';

const modulePath = fileURLToPath(new URL('../scripts/discovery/leases.mjs', import.meta.url));
const minute = 60_000;
const sixHours = 360 * minute;
const receipt = { digest: 'abc', bytes: 42 };
const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'lease-drill-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(dailyLimit = 8) {
  const path = join(directory(), 'authority.sqlite');
  let time = 0;
  function connect() {
    const a = openLeaseAuthority(path, { now: () => time, firstDue: 0, dailyLimit });
    cleanup.push(a.close);
    return a;
  }
  const a = connect();
  const worker = a.acquire('worker');
  const job = a.tick(worker);
  return { path, a, worker, job, connect, at: ms => { time = ms; } };
}

// Release two independent Node workers only after both SQLite connections are open.
async function race(path, time, operation, leader) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let ready = 0;
  const workers = ['vps', 'pc'].map(node => new Worker(`
    const { parentPort, workerData: data } = require('node:worker_threads');
    const { openLeaseAuthority } = require(data.modulePath);
    const a = openLeaseAuthority(data.path, { now: () => data.time });
    parentPort.postMessage('ready');
    Atomics.wait(data.gate, 0, 0, 3000);
    try {
      parentPort.postMessage(data.operation === 'acquire'
        ? a.acquire(data.node) : a.claim(data.leader, data.node));
    } catch (error) {
      parentPort.postMessage({ error: error.reason ?? error.message });
    } finally { a.close(); }
  `, { eval: true, workerData: { modulePath, path, time, gate, operation, leader, node } }));
  try {
    return await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('message', data => {
        if (data !== 'ready') return resolve(data);
        if (++ready === 2) {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        }
      });
    })));
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

describe('CM-113 SQLite scheduling rehearsal', () => {
  it('reopens the authority and emits a stable, path-free receipt', () => {
    const first = directory();
    const report = runLeaseDrill(first);
    expect(report).toEqual(runLeaseDrill(directory()));
    expect(report).toMatchObject({
      epochs: [1, 2, 3], early: 'lease_busy', stale: 'stale_epoch', sameJob: true,
      reopened: true, jobs: 1, state: 'succeeded', replay: true, checkpoint: 1,
      budget: { reserved: 0, spent: 1, bytesSpent: 42 },
    });
    expect(JSON.stringify(report)).not.toContain(first);
    expect(() => runLeaseDrill(first)).toThrow('directory_not_empty');
  });

  it('gives simultaneous standby acquisition and final-unit claims exactly one winner', async () => {
    const { a, path, at, worker } = setup(1);
    const t = 210_000;
    at(t);
    const candidates = await race(path, t, 'acquire');
    expect(candidates.filter(r => r.error)).toEqual([{ error: 'lease_busy' }]);
    const winner = candidates.find(r => r.epoch === 2);
    expect(winner).toBeDefined();
    expect(() => a.release(worker)).toThrow('stale_epoch');
    const claims = await race(path, t, 'claim', winner);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean).attemptId).toBe(1);
    expect(a.snapshot().budget).toMatchObject({ reserved: 1, spent: 0, bytesReserved: 1048576 });
  });

  it('uses the shared clock, renews live leases and rejects expired or superseded operations', () => {
    const { a, connect, at, worker } = setup();
    const b = connect();
    at(minute);
    expect(a.renew(worker).expiresAt).toBe(240000);
    at(180000);
    expect(() => b.acquire('vps')).toThrow('lease_busy');
    at(240000);
    expect(() => a.renew(worker)).toThrow('stale_epoch');
    expect(() => b.acquire('pc')).toThrow('standby_delay');
    at(239999);
    expect(() => a.tick(worker)).toThrow('invalid_clock');
    at(240000);
    const standby = b.acquire('vps');
    for (const action of [() => a.tick(worker), () => a.claim(worker, 'pc'), () => a.release(worker)]) {
      expect(action).toThrow('stale_epoch');
    }
    b.release(standby);
    expect(a.acquire('worker').epoch).toBe(3);
    expect(() => b.release(standby)).toThrow('stale_epoch');
  });

  it('deduplicates duplicate ticks, skips missed slots and retains the UTC cadence', () => {
    const { a, at, worker, job } = setup();
    expect(a.tick(worker)).toEqual(job);
    at(3 * sixHours + minute);
    const standby = a.acquire('vps');
    const latest = a.tick(standby);
    expect(latest.scheduledFor).toBe(3 * sixHours);
    expect(a.tick(standby)).toEqual(latest);
    expect(a.snapshot()).toMatchObject({ missedSlots: 2, nextDue: 4 * sixHours, checkpoint: 0 });
    expect(a.snapshot().jobs.map(j => j.state)).toEqual(['failed', 'queued']);
  });

  it.each(['queued', 'waiting', 'reserved', 'sent'])(
    'retires superseded catch-up work across a slot boundary (%s)', phase => {
      let time = sixHours - minute;
      const a = openLeaseAuthority(':memory:', { now: () => time });
      cleanup.push(a.close);
      const leader = a.acquire('worker');
      a.tick(leader);
      if (phase !== 'queued') {
        const first = a.claim(leader, 'worker');
        if (phase !== 'reserved') a.dispatch(leader, first);
        if (phase === 'waiting') a.transient(first, 3);
      }
      time = sixHours;
      const latest = a.tick(leader);
      if (phase === 'reserved' || phase === 'sent') {
        expect(a.claim(leader, 'worker')).toBeNull();
        time += minute;
      }
      if (phase === 'waiting') {
        expect(a.claim(leader, 'worker')).toBeNull();
        time += 15 * minute;
      }
      const current = phase === 'waiting' ? a.acquire('vps') : leader;
      const next = a.claim(current, 'worker');
      expect(next.jobId).toBe(latest.jobId);
      a.dispatch(current, next);
      a.complete(next, receipt);
      expect(a.claim(current, 'worker')).toBeNull();
      const state = a.snapshot();
      expect(state.jobs[0].state).toBe(phase === 'sent' ? 'reconciliation-required' : 'cancelled');
      expect(state.pending).toEqual(phase === 'sent' ? [1] : []);
      expect(state.checkpoint).toBe(1);
    },
  );

  it('requires the current epoch for dispatch but accepts a live completion after handback', () => {
    const { a, worker, at } = setup();
    at(150000);
    const claim = a.claim(worker, 'pc');
    at(180000);
    const standby = a.acquire('vps');
    expect(() => a.dispatch(worker, claim)).toThrow('stale_epoch');
    a.dispatch(standby, claim);
    expect(() => a.dispatch(standby, claim)).toThrow('already_dispatched');
    a.release(standby);
    a.acquire('worker');
    expect(() => a.complete(claim, { ...receipt, bytes: 1048577 })).toThrow('invalid_usage');
    expect(a.complete(claim, receipt).replay).toBe(false);
    expect(a.complete(claim, receipt).replay).toBe(true);
    expect(() => a.complete(claim, { ...receipt, bytes: 1 })).toThrow('conflicting_result');
    expect(a.snapshot()).toMatchObject({ checkpoint: 1, budget: { spent: 1, bytesSpent: 42, reserved: 0 } });
  });

  it('expires unsent work, fences its token and caps heartbeat at the original deadline', () => {
    const { a, at, worker, job } = setup();
    const old = a.claim(worker, 'worker');
    at(90000);
    const fresh = a.claim(worker, 'vps');
    expect(fresh.attemptId).not.toBe(old.attemptId);
    expect(() => a.dispatch(worker, old)).toThrow('stale_attempt');
    expect(() => a.heartbeat(old)).toThrow('stale_attempt');
    expect(a.snapshot().budget.reserved).toBe(1);
    for (let t = 150000; t < job.deadline; t += minute) {
      at(t);
      expect(a.heartbeat(fresh).expiresAt).toBeLessThanOrEqual(job.deadline);
    }
    at(job.deadline);
    expect(() => a.heartbeat(fresh)).toThrow('stale_attempt');
    expect(a.snapshot().jobs[0].state).toBe('failed');
    expect(a.snapshot().budget.reserved).toBe(0);
  });

  it('counts attempts across retry, enforces publisher backoff and charges each dispatch once', () => {
    const { a, at, worker } = setup(2);
    const first = a.claim(worker, 'worker');
    a.dispatch(worker, first);
    a.transient(first, 3, 20 * minute);
    at(15 * minute);
    expect(a.claim(a.acquire('vps'), 'vps')).toBeNull();
    at(20 * minute);
    const next = a.acquire('vps');
    const retry = a.claim(next, 'vps');
    a.dispatch(next, retry);
    a.transient(retry, 4);
    expect(a.snapshot().jobs[0].state).toBe('failed');
    expect(a.snapshot().budget).toMatchObject({ spent: 2, bytesSpent: 7 });
    at(sixHours);
    const later = a.acquire('worker');
    a.tick(later);
    expect(() => a.claim(later, 'worker')).toThrow('daily_limit');
  });

  it('refuses read-only consumers, revoked grants and cancelled jobs', () => {
    const { a, worker, job } = setup();
    expect(() => a.claim(worker, 'feed.read')).toThrow('forbidden');
    const first = a.claim(worker, 'pc');
    a.revoke('pc');
    expect(() => a.dispatch(worker, first)).toThrow('forbidden');
    const second = a.claim(worker, 'vps');
    a.cancel(worker, job.jobId);
    expect(() => a.dispatch(worker, second)).toThrow('stale_attempt');
    expect(a.snapshot().budget.reserved).toBe(0);
  });

  it('retains the dispatch receipt after cancellation and charges the reserved day once', () => {
    const { a, worker, job, at } = setup(1);
    const attempt = a.claim(worker, 'worker');
    const { operationId } = a.dispatch(worker, attempt);
    a.cancel(worker, job.jobId);
    expect(() => a.complete(attempt, receipt)).toThrow('stale_attempt');
    expect(a.snapshot()).toMatchObject({ pending: [operationId], budget: { reserved: 1 } });
    at(4 * sixHours);
    expect(a.snapshot()).toMatchObject({ pending: [operationId], budget: { reserved: 0 } });
    a.reconcile(operationId, 17);
    expect(a.snapshot()).toMatchObject({ pending: [], checkpoint: 0, budget: { spent: 0, bytesSpent: 0 } });
    expect(() => a.reconcile(operationId, 17)).toThrow('no_pending_receipt');
  });

  it('requires a new reservation if an unsent claim crosses UTC midnight', () => {
    const { a, at } = setup(1);
    at(4 * sixHours - 1000);
    const leader = a.acquire('vps');
    a.tick(leader);
    const old = a.claim(leader, 'worker');
    at(4 * sixHours);
    expect(() => a.dispatch(leader, old)).toThrow('stale_attempt');
    const next = a.claim(leader, 'worker');
    expect(next.attemptId).not.toBe(old.attemptId);
    a.dispatch(leader, next);
    a.complete(next, receipt);
    expect(a.snapshot().budget).toMatchObject({ reserved: 0, spent: 1 });
  });

  it('survives abrupt process exit, keeps uncertain spend and rejects late results', () => {
    const path = join(directory(), 'restart.sqlite');
    const child = spawnSync(process.execPath, ['-e', `
      const a = require(process.argv[1]).openLeaseAuthority(process.argv[2], { now: () => 0, dailyLimit: 1 });
      const leader = a.acquire('worker');
      a.tick(leader);
      const token = a.claim(leader, 'worker');
      a.dispatch(leader, token);
      process.exit(0);
    `, modulePath, path]);
    expect(child.status, child.stderr.toString()).toBe(0);
    const a = openLeaseAuthority(path, { now: () => 180000 });
    cleanup.push(a.close);
    const standby = a.acquire('vps');
    expect(a.claim(standby, 'vps')).toBeNull();
    const stale = { jobId: 1, attemptId: 1, node: 'worker', checkpoint: 0 };
    expect(() => a.complete(stale, receipt)).toThrow('stale_attempt');
    expect(a.snapshot()).toMatchObject({ pending: [1], budget: { reserved: 1, spent: 0 } });
    expect(a.snapshot().jobs[0].state).toBe('reconciliation-required');
    a.reconcile(1, 42);
    expect(() => a.reconcile(1, 42)).toThrow('no_pending_receipt');
    expect(a.snapshot()).toMatchObject({ pending: [], checkpoint: 0, budget: { reserved: 0, spent: 1, bytesSpent: 42 } });
  });
});
