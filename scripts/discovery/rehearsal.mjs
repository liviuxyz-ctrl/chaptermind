/** Disposable, same-host exercises. No service credentials, model or live data required. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { openLeaseAuthority, runLeaseDrill } from './leases.mjs';
import { supportsPrivateRestore, restoreFixture, runRecoveryDrill, snapshotFixture } from './recovery.mjs';

function isolated(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cm-drill-'));
  try { return run(directory); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

// Exit after committing the claim or dispatch marker, without closing the SQLite handle.
// Dispatch here means a durable marker only. No HTTP request leaves the child process.
const child = `
  import { writeSync } from 'node:fs';
  const { openLeaseAuthority } = await import(process.argv[1]);
  const db = openLeaseAuthority(process.argv[2], { now: () => 0 });
  const leader = db.acquire('worker');
  db.tick(leader);
  const attempt = db.claim(leader, 'worker');
  if (process.argv[3] === 'sent') db.dispatch(leader, attempt);
  writeSync(1, JSON.stringify({ leader, attempt }));
  process.exit(73);
`;

function interrupt(directory, phase) {
  const path = join(directory, 'scheduler.sqlite');
  const exit = spawnSync(process.execPath, ['--input-type=module', '-e', child,
    import.meta.resolve('./leases.mjs'), path, phase], { encoding: 'utf8', timeout: 10_000 });
  if (exit.error) throw exit.error;
  assert.equal(exit.status, 73, exit.stderr);
  const { leader, attempt } = JSON.parse(exit.stdout);
  let time = 179_999;
  const db = openLeaseAuthority(path, { now: () => time });
  try {
    assert.throws(() => db.acquire('vps'), { reason: 'lease_busy' });
    time++;
    const standby = db.acquire('vps');
    assert.equal(standby.epoch, 2);
    assert.throws(() => db.tick(leader), { reason: 'stale_epoch' });
    assert.equal(db.tick(standby).jobId, attempt.jobId);
    const before = db.snapshot();
    assert.equal(before.jobs.length, 1);
    assert.equal(before.budget.spent, 0);
    assert.throws(() => db.complete(attempt, { digest: 'abc', bytes: 42 }), { reason: 'stale_attempt' });
    const retry = db.claim(standby, 'vps');
    if (phase === 'sent') {
      assert.equal(before.jobs[0].state, 'reconciliation-required');
      assert.deepEqual(before.pending, [attempt.attemptId]);
      assert.equal(before.budget.reserved, 1);
      assert.equal(retry, null);
      db.reconcile(attempt.attemptId, 42);
      assert.throws(() => db.reconcile(attempt.attemptId, 42), { reason: 'no_pending_receipt' });
    } else {
      assert.equal(before.jobs[0].state, 'queued');
      assert.equal(before.budget.reserved, 0);
      assert.equal(retry.jobId, attempt.jobId);
      assert.notEqual(retry.attemptId, attempt.attemptId);
      db.dispatch(standby, retry);
      db.complete(retry, { digest: 'abc', bytes: 42 });
    }
    const after = db.snapshot();
    assert.deepEqual(after.budget, { reserved: 0, spent: 1, bytesReserved: 0, bytesSpent: 42 });
    assert.deepEqual(after.pending, []);
    assert.equal(after.checkpoint, phase === 'sent' ? 0 : 1);
    assert.equal(after.jobs[0].state, phase === 'sent' ? 'failed' : 'succeeded');
    return { phase, takeoverMs: time, recovered: before.jobs[0].state, retried: !!retry,
      final: after.jobs[0].state, settled: after.budget.spent, checkpoint: after.checkpoint };
  } finally { db.close(); }
}

function corrupt(directory) {
  const expected = snapshotFixture(directory);
  const path = join(directory, 'snapshot.sqlite');
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  assert.throws(() => restoreFixture(directory, expected), /Snapshot digest mismatch/);
  return 'rejected';
}

async function parity() {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('../../src/shared/discovery/parity.ts', import.meta.url))],
    platform: 'node', target: 'node24', bundle: true, format: 'esm', write: false,
  });
  const { runParityDrill } = await import('data:text/javascript;base64,' +
    Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const report = await runParityDrill();
  assert.equal(report.passed, true);
  assert.equal(report.productionEligible, false);
  assert.equal(report.vectorChecks.length, 12);
  assert.equal(report.pairs.length, 4);
  for (const pair of report.pairs) assert.equal(pair.checks.length, 6);
  return { label: report.label, pairings: report.pairs.length, vectors: report.vectorChecks.length,
    rejections: report.rejections, productionEligible: report.productionEligible };
}

const handback = isolated(runLeaseDrill);
assert.deepEqual(handback.epochs, [1, 2, 3]);
assert.equal(handback.sameJob && handback.replay, true);
assert.equal(handback.checkpoint, 1);
assert.equal(handback.budget.spent, 1);
const interruptions = ['reserved', 'sent'].map(phase => isolated(dir => interrupt(dir, phase)));
let restore = { recovery: { skipped: 'Requires POSIX ownership checks' }, corruptSnapshot: 'skipped' };
if (supportsPrivateRestore) {
  const recovery = isolated(runRecoveryDrill);
  assert.equal(recovery.paused && recovery.oldGrantRejected, true);
  assert.equal(recovery.replay.cursor, 4);
  restore = { recovery, corruptSnapshot: isolated(corrupt) };
}
console.log(JSON.stringify({ scope: 'offline single host', handback, interruptions, ...restore,
  parity: await parity() }, null, 2));
