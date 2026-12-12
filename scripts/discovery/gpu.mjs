/** CM-110 AC8. One simulated B7 owner, a local SQLite file and no provider interface. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const json = JSON.stringify;
const bytes = value => Buffer.byteLength(json(value));
const hash = value => createHash('sha256').update(json(value)).digest('hex');
const check = (condition, reason) => { if (!condition) throw new Error(reason); };
const minute = 60_000;
const day = t => Math.floor(t / 86_400_000);
const lanes = {
  manual: { actor: 'reviewer', notebookReviewed: true, packageReviewed: true, humanStart: true },
  launcher: { actor: 'trusted-pc', eligibleCli: true, invocationApproved: true, statusSupported: true },
  managed: { actor: 'scoped-backend', region: 'fixture-region', project: 'fixture-project', jobReviewed: true },
};
const limits = {
  accelerator: 1, concurrency: 1, submissions: 1, tokensPerRow: 256, inputBytes: 2 << 20,
  outputBytes: 1 << 20, runtimeMs: 10 * minute, artifactMs: 15 * minute,
};
const price = { currency: 'fixture-credit', revision: 'v1', worstCase: 3, daily: 6 };

// Explicit synthetic inputs to the trusted owner. They never authorize an actual launch.
export function gpuAccess(lane, now) {
  check(Object.hasOwn(lanes, lane), 'unknown_lane');
  return {
    lane, ...lanes[lane], grant: 'G9', policy: 10, space: 'lab', claim: 'owner-1', class: 'public',
    baselineReviewed: true, controlsVerified: true, cleanupSupported: true, stopSupported: true,
    eligible: true, quotaAt: now, cap: 0,
  };
}

function allowed(access, lane) {
  const expected = gpuAccess(lane, access.quotaAt);
  return Object.entries(expected).every(([key, value]) => key === 'cap' || key === 'quotaAt' || access[key] === value);
}

// Six existing CM-116 document probes repeated four times under opaque batch row IDs.
async function fixture(parity) {
  const { manifest, probes, reference, candidate } = await parity.syntheticParityFixture();
  const report = await parity.compareParity(manifest, probes, reference, candidate);
  check(report.passed && candidate.profile.dimensions === 768, 'unverified_profile');
  const docs = candidate.rows.filter(row => row.role === 'document');
  const rows = Array.from({ length: 24 }, (_, i) => {
    const row = docs[i % docs.length];
    const probe = probes.find(p => p.id === row.id);
    const text = parity.prepareInput('document', probe.text);
    check(Number.isSafeInteger(row.tokenCount) && row.tokenCount > 0 && row.tokenCount <= limits.tokensPerRow, 'token_limit');
    return { id: 'item-' + i, input: row.inputDigest, tokens: row.tokenCount, text, vector: row.vector };
  });
  const shards = [0, 1, 2].map(index => ({
    index, count: 8, rows: rows.slice(index * 8, index * 8 + 8).map(({ vector, ...input }) => input),
  }));
  const pin = {
    batch: 'B7', space: 'lab', class: 'public', policy: 10, grant: 'G9', generation: 'shadow-B',
    model: '@cf/baai/bge-base-en-v1.5', revision: candidate.profile.modelRevision,
    profile: manifest.profileDigest, runtime: candidate.build.digest, preprocessing: candidate.profile.textFormat,
    snapshot: hash(shards), dimensions: 768,
  };
  return { rows, shards, pin };
}

function output(run, shard, rows) {
  const { plan, operation } = run;
  const data = shard.rows.map(({ id, input }) => ({
    id, input, vector: rows.find(row => row.id === id).vector,
  }));
  return {
    operation, planHash: run.planHash, attempt: plan.attempt, output: shard.output,
    revision: plan.revision, runtime: plan.runtime, profile: plan.profile,
    index: shard.index, rows: data, checksum: hash(data),
  };
}

// A test owner supplies this simulated provider evidence independently of the worker.
export function stopReceipt(run, credits) {
  return {
    operation: run.operation, job: run.job, planHash: run.planHash, reservation: run.plan.reservation,
    confirmedBy: lanes[run.plan.lane].actor, stopped: true, cleaned: true,
    retrieved: true, currency: price.currency, credits,
  };
}

/** Inject the existing CM-116 fixture module, a trusted clock and a current grant reader. */
export async function openGpuBatch(path, { parity, now, read }) {
  // Recovery must not depend on loading the original runtime. Only a verified
  // fixture may initialize a ledger or authorize artifact operations.
  const runtime = parity ? await fixture(parity).catch(() => null) : null;
  const { rows, shards, pin } = runtime ?? {};
  check(runtime || existsSync(path), 'runtime_unavailable');
  const approvals = new WeakMap();
  const previews = new WeakMap();
  const session = randomUUID();
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    if (runtime) {
      db.exec('CREATE TABLE IF NOT EXISTS gpu (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
      const initial = { pin, clock: 0, runs: [], verified: [], staged: null };
      db.prepare('INSERT OR IGNORE INTO gpu VALUES (1, ?)').run(json(initial));
    }
    check(db.prepare('SELECT 1 FROM gpu WHERE id=1').get(), 'missing_ledger');
  } catch (error) {
    db.close();
    throw error;
  }

  // One bounded fixture record. Admission, escrow, checkpoints and settlement each
  // have one serializable transition even when two owner handles race.
  function ledger(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const state = JSON.parse(db.prepare('SELECT body FROM gpu').get().body);
      const time = now();
      check(Number.isSafeInteger(time) && time >= state.clock && time <= 8.64e15 - limits.artifactMs, 'invalid_clock');
      state.clock = time;
      const current = state.runs.at(-1);
      const result = fn(state, current, time);
      db.prepare('UPDATE gpu SET body=?').run(json(state));
      db.exec('COMMIT');
      return structuredClone(result);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function edit(fn) {
    return ledger((state, current, time) => {
      check(runtime, 'runtime_unavailable');
      check(json(state.pin) === json(pin), 'snapshot_changed');
      return fn(state, current, time);
    });
  }

  function authorize(plan, time, admission = false) {
    const access = read();
    check(allowed(access, plan.lane) && access.cap === plan.cap && access.claim === plan.claim, 'grant_changed');
    check(time < plan.deadline && time < plan.expires, 'expired');
    if (admission) {
      check(Number.isSafeInteger(access.quotaAt) && access.quotaAt <= time && time - access.quotaAt <= minute, 'stale_quota');
      check(Number.isSafeInteger(access.cap) && access.cap >= price.worstCase && access.cap <= price.daily, 'cost_cap');
    }
  }

  function inspect(lane) {
    const plan = edit((state, last, time) => {
      check(!last || last.stop, 'shutdown_unconfirmed');
      const missing = shards.filter(s => !state.verified.some(v => v.index === s.index));
      check(missing.length, 'nothing_missing');
      const attempt = state.runs.length + 1;
      const plan = {
        ...pin, lane, attempt, claim: 'owner-1', script: hash(['reviewed-v1', lane]),
        reservation: randomUUID(), price, cap: read().cap, limits,
        deadline: time + limits.runtimeMs, expires: time + limits.artifactMs,
        shards: missing.map(s => ({ ...s, output: 'B7/' + attempt + '/' + s.index })),
      };
      authorize(plan, time, true);
      check(bytes(plan) <= limits.inputBytes, 'input_limit');
      return plan;
    });
    previews.set(plan, hash(plan));
    return plan;
  }
  function approve(plan) {
    const digest = previews.get(plan);
    check(digest && digest === hash(plan), 'unreviewed_plan');
    previews.delete(plan);
    const approval = Object.freeze({});
    approvals.set(approval, digest);
    return approval;
  }

  function launch(plan, approval) {
    const digest = approvals.get(approval);
    check(digest && digest === hash(plan), 'approval_required');
    approvals.delete(approval);
    return edit((state, last, time) => {
      check(!last || last.stop, 'shutdown_unconfirmed');
      check(plan.attempt === state.runs.length + 1 && !state.staged, 'stale_attempt');
      authorize(plan, time, true);
      const spend = state.runs.reduce((sum, r) =>
        sum + (day(r.started) === day(time) ? r.stop.credits : 0), 0);
      check(spend + price.worstCase <= price.daily, 'daily_limit');
      const run = {
        plan, planHash: digest, session, operation: randomUUID(), job: randomUUID(), started: time,
        polls: 0, lastPoll: null, reserved: price.worstCase, rejected: 0, outputBytes: 0,
        interrupted: false, stop: null,
      };
      state.runs.push(run);
      return run;
    });
  }

  function live(run, operation, time) {
    check(run && run.session === session && run.operation === operation && !run.stop && !run.interrupted, 'stale_attempt');
    authorize(run.plan, time);
  }

  function poll(operation) {
    return edit((_, run, time) => {
      live(run, operation, time);
      check(run.plan.lane === 'managed' && run.polls < 20 && (run.lastPoll === null || time - run.lastPoll >= 30_000), 'poll_limit');
      run.lastPoll = time;
      return ++run.polls;
    });
  }

  function accept(result) {
    return edit((state, run, time) => {
      live(run, result.operation, time);
      const shard = run.plan.shards.find(s => s.index === result.index);
      check(shard && !state.verified.some(v => v.index === result.index), 'unexpected_shard');
      const size = bytes(result);
      const valid = size <= limits.outputBytes - run.outputBytes &&
        json(result) === json(output(run, shard, rows));
      run.outputBytes = Math.min(limits.outputBytes, run.outputBytes + size);
      if (!valid) {
        run.rejected++;
        run.interrupted = true;
        return 'quarantined';
      }
      state.verified.push(result);
      return 'verified';
    });
  }

  function interrupt(operation) {
    return ledger((_, run) => {
      check(run && run.operation === operation && !run.stop, 'stale_attempt');
      run.interrupted = true;
    });
  }

  // Reconciliation is allowed after expiry or revocation. It never accepts new rows.
  function reconcile(receipt) {
    return ledger((_, run) => {
      check(run && Number.isSafeInteger(receipt.credits) && receipt.credits >= 0 &&
        receipt.credits <= price.worstCase && json(receipt) === json(stopReceipt(run, receipt.credits)), 'unverified_stop');
      if (run.stop) check(json(receipt) === json(run.stop), 'conflicting_usage');
      run.stop = receipt;
      run.reserved = 0;
      return run.stop;
    });
  }

  function stage() {
    return edit((state, run, time) => {
      check(run?.stop && state.verified.length === shards.length, 'incomplete_batch');
      authorize(run.plan, time);
      const ordered = [...state.verified].sort((a, b) => a.index - b.index);
      const checksums = ordered.map((result, index) => {
        const owner = state.runs.find(r => r.operation === result.operation);
        const shard = owner?.plan.shards.find(s => s.index === index);
        check(owner?.stop && shard && json(result) === json(output(owner, shard, rows)), 'invalid_checkpoint');
        return result.checksum;
      });
      state.staged = { ...pin, checksums, candidate: hash([pin, checksums]) };
      return state.staged;
    });
  }

  return {
    inspect, approve, launch, poll, accept, interrupt, reconcile, stage,
    // Never use a caller-supplied shard list to retrieve artifacts.
    simulate: receipt => edit((_, run, time) => {
      live(run, receipt.operation, time);
      return run.plan.shards.map(s => output(run, s, rows));
    }),
    status: () => ledger((state, run, time) => ({
      runtimeMatches: !!runtime && json(state.pin) === json(pin),
      runs: state.runs.map(({ plan, session, ...record }) => ({
        ...record, lane: plan.lane, attempt: plan.attempt, deadline: plan.deadline, reservation: plan.reservation,
      })),
      checkpoints: state.verified.map(v => v.index), staged: state.staged,
      shutdownUnconfirmed: !!run && !run.stop, expired: !!run && time >= run.plan.deadline,
    })),
    close: () => db.close(),
  };
}
