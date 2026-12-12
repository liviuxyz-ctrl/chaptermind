/** CM-113. One fictional UTC watch, one SQLite authority, no external effects. */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';

const minute = 60_000;
const cadence = 360 * minute;
const leaseTTL = 3 * minute;
const attemptTTL = 90_000;
const maxBytes = 1 << 20;
const actors = ['worker', 'vps', 'pc'];
const dayOf = time => Math.floor(time / 86_400_000);
const validTime = time => Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15;
const deny = (reason, status = 409) => { throw Object.assign(new Error(reason), { reason, status }); };

const schema = `
  CREATE TABLE IF NOT EXISTS authority (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), clock INTEGER, holder TEXT, epoch INTEGER,
    expiresAt INTEGER, nextDue INTEGER, missedSlots INTEGER, dailyLimit INTEGER, checkpoint INTEGER, retryAfter INTEGER
  );
  CREATE TABLE IF NOT EXISTS jobs (
    jobId INTEGER PRIMARY KEY, watch TEXT, scheduledFor INTEGER, source TEXT, version INTEGER,
    state TEXT, deadline INTEGER, availableAt INTEGER, attemptId INTEGER, result TEXT,
    UNIQUE(watch,scheduledFor,source,version)
  );
  CREATE TABLE IF NOT EXISTS attempts (
    attemptId INTEGER PRIMARY KEY, jobId INTEGER REFERENCES jobs, node TEXT, expiresAt INTEGER,
    checkpoint INTEGER, day INTEGER, phase TEXT, dispatchedAt INTEGER, bytes INTEGER
  );
  CREATE TABLE IF NOT EXISTS revoked (node TEXT PRIMARY KEY);
`;

/**
 * Inject one trusted authority clock in milliseconds. Actors are scripted identities.
 * firstDue and dailyLimit seed a new file only. Reopening never resets persisted limits.
 */
export function openLeaseAuthority(path, { now, firstDue = 0, dailyLimit = 8 }) {
  if (typeof now !== 'function' || !validTime(firstDue) ||
      !Number.isInteger(dailyLimit) || dailyLimit < 0 || dailyLimit > 8) deny('invalid_configuration', 400);
  const db = new DatabaseSync(path, { timeout: 5000 });
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const state = () => one('SELECT * FROM authority');
  const job = id => one('SELECT * FROM jobs WHERE jobId=?', id);
  db.exec(schema);
  run('INSERT OR IGNORE INTO authority VALUES(1,0,NULL,0,0,?,0,?,0,0)', firstDue, dailyLimit);

  function eligible(node) {
    if (!actors.includes(node) || one('SELECT 1 FROM revoked WHERE node=?', node)) deny('forbidden', 403);
  }

  function fence(leader, t) {
    const s = state();
    if (!s.holder || s.epoch !== leader?.epoch || s.holder !== leader.holder || t >= s.expiresAt) deny('stale_epoch');
    eligible(s.holder);
    return s;
  }

  function budget(t) {
    // All reservations cover one request and the entire 1 MiB maximum. Hosted spend is always zero.
    const { reserved, spent, bytesSpent } = one(`
      SELECT count(*) FILTER(WHERE phase IN ('reserved','sent','unknown')) reserved,
        count(*) FILTER(WHERE phase='settled') spent, coalesce(sum(bytes),0) bytesSpent
      FROM attempts WHERE day=?`, dayOf(t));
    return { reserved, spent, bytesReserved: reserved * maxBytes, bytesSpent };
  }

  function retire(a, reason) {
    const sent = a.phase === 'sent';
    const next = sent ? 'reconciliation-required' : reason;
    run('UPDATE attempts SET phase=? WHERE attemptId=?', sent ? 'unknown' : 'released', a.attemptId);
    run('UPDATE jobs SET state=? WHERE jobId=?', next, a.jobId);
  }

  // Single-watch rehearsal. A newer slot supersedes a catch-up poll even if
  // its unsent claim expires later. Leave live attempts and uncertain usage alone.
  function retireSuperseded() {
    run(`UPDATE jobs SET state='cancelled' WHERE state IN ('queued','waiting')
      AND scheduledFor < (SELECT max(scheduledFor) FROM jobs)`);
  }

  function recover(t) {
    const expired = db.prepare(`SELECT a.* FROM attempts a WHERE phase IN ('reserved','sent')
      AND (expiresAt<=? OR (phase='reserved' AND day<>?))`).all(t, dayOf(t));
    for (const a of expired) retire(a, 'queued');
    if (expired.length) retireSuperseded();
    run("UPDATE jobs SET state='failed' WHERE state IN ('queued','waiting') AND deadline<=?", t);
  }

  // Serializing the read, checks and write prevents two connections winning the same epoch or unit.
  // Time and expiry recovery survive a rejected operation, even if a later caller's clock goes back.
  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const t = now();
      if (!validTime(t) || t < state().clock) deny('invalid_clock', 400);
      run('UPDATE authority SET clock=?', t);
      recover(t);
      db.exec('SAVEPOINT operation');
      const output = action(t);
      retireSuperseded();
      db.exec('COMMIT');
      return output;
    } catch (error) {
      if (db.isTransaction) {
        if (error.reason && error.reason !== 'invalid_clock') db.exec('ROLLBACK TO operation; COMMIT');
        else db.exec('ROLLBACK');
      }
      throw error;
    }
  }

  function acquire(holder) {
    return atomic(t => {
      eligible(holder);
      const old = state();
      if (old.holder && t < old.expiresAt) deny('lease_busy');
      if (holder === 'pc' && old.holder && t < old.expiresAt + 30_000) deny('standby_delay');
      const epoch = old.epoch + 1;
      const expiresAt = t + leaseTTL;
      run('UPDATE authority SET holder=?,epoch=?,expiresAt=?', holder, epoch, expiresAt);
      return { holder, epoch, expiresAt };
    });
  }

  function renew(leader) {
    return atomic(t => {
      const { holder, epoch } = fence(leader, t);
      const expiresAt = t + leaseTTL;
      run('UPDATE authority SET expiresAt=?', expiresAt);
      return { holder, epoch, expiresAt };
    });
  }

  function release(leader) {
    return atomic(t => {
      fence(leader, t);
      run('UPDATE authority SET holder=NULL,expiresAt=?', t);
    });
  }

  function tick(leader) {
    return atomic(t => {
      const { nextDue } = fence(leader, t);
      if (t < nextDue) return one('SELECT * FROM jobs WHERE scheduledFor=?', nextDue - cadence) ?? null;
      const missed = Math.floor((t - nextDue) / cadence);
      const slot = nextDue + missed * cadence;
      // Only the latest missed poll can observe the current feed.
      run(`INSERT INTO jobs(watch,scheduledFor,source,version,state,deadline,availableAt)
        VALUES('watch-2',?,'feed-1',4,'queued',?,?)`, slot, t + 60 * minute, t);
      run('UPDATE authority SET nextDue=?,missedSlots=missedSlots+?', slot + cadence, missed);
      return one('SELECT * FROM jobs WHERE scheduledFor=?', slot);
    });
  }

  function claim(leader, node) {
    return atomic(t => {
      const s = fence(leader, t);
      eligible(node);
      if (t < s.retryAfter || one("SELECT 1 FROM jobs WHERE state='claimed'")) return null;
      const due = one(`SELECT * FROM jobs WHERE state IN ('queued','waiting')
        AND availableAt<=? ORDER BY scheduledFor DESC LIMIT 1`, t);
      if (!due) return null;
      const usage = budget(t);
      if (usage.reserved + usage.spent >= s.dailyLimit) deny('daily_limit', 429);
      const expiresAt = Math.min(t + attemptTTL, due.deadline);
      const { lastInsertRowid: attemptId } = run(`INSERT INTO attempts(jobId,node,expiresAt,checkpoint,day,phase)
        VALUES(?,?,?,?,?,'reserved')`, due.jobId, node, expiresAt, s.checkpoint, dayOf(t));
      run("UPDATE jobs SET state='claimed',attemptId=? WHERE jobId=?", attemptId, due.jobId);
      return { jobId: due.jobId, attemptId, node, expiresAt, checkpoint: s.checkpoint };
    });
  }

  function lookup(token) {
    eligible(token?.node);
    const a = one('SELECT * FROM attempts WHERE attemptId=?', token.attemptId);
    if (!a || a.node !== token.node || a.jobId !== token.jobId || a.checkpoint !== token.checkpoint) deny('stale_attempt');
    return a;
  }

  function active(token) {
    const a = lookup(token);
    if (!['reserved', 'sent'].includes(a.phase) || a.checkpoint !== state().checkpoint) deny('stale_attempt');
    return a;
  }

  function heartbeat(token) {
    return atomic(t => {
      const a = active(token);
      const expiresAt = Math.min(t + attemptTTL, job(a.jobId).deadline);
      run('UPDATE attempts SET expiresAt=? WHERE attemptId=?', expiresAt, a.attemptId);
      return { ...token, expiresAt };
    });
  }

  function dispatch(leader, token) {
    return atomic(t => {
      fence(leader, t);
      const a = active(token);
      if (a.phase !== 'reserved') deny('already_dispatched');
      run("UPDATE attempts SET phase='sent',dispatchedAt=? WHERE attemptId=?", t, a.attemptId);
      return { operationId: a.attemptId, dispatchedAt: t };
    });
  }

  function settle(a, bytes) {
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > maxBytes) deny('invalid_usage', 400);
    run("UPDATE attempts SET phase='settled',bytes=? WHERE attemptId=?", bytes, a.attemptId);
  }

  // The simulated result is a receipt only. CM-104 owns feed parsing and actual transitions.
  function complete(token, { digest, bytes }) {
    return atomic(() => {
      const a = lookup(token);
      const j = job(a.jobId);
      if (typeof digest !== 'string' || !/^[a-f0-9]{1,64}$/.test(digest)) deny('invalid_digest', 400);
      if (j.state === 'succeeded' && j.attemptId === a.attemptId) {
        if (j.result !== digest || a.bytes !== bytes) deny('conflicting_result');
        return { jobId: a.jobId, replay: true };
      }
      if (a.phase !== 'sent' || a.checkpoint !== state().checkpoint) deny('stale_attempt');
      settle(a, bytes);
      run("UPDATE jobs SET state='succeeded',result=? WHERE jobId=?", digest, a.jobId);
      run('UPDATE authority SET checkpoint=checkpoint+1');
      return { jobId: a.jobId, replay: false };
    });
  }

  function transient(token, bytes, retryAfterMs = 0) {
    return atomic(t => {
      const a = active(token);
      if (a.phase !== 'sent') deny('not_dispatched');
      if (!validTime(retryAfterMs)) deny('invalid_backoff', 400);
      settle(a, bytes);
      const next = t + Math.max(15 * minute, retryAfterMs);
      run('UPDATE authority SET retryAfter=?', next);
      const sent = one('SELECT count(*) n FROM attempts WHERE jobId=? AND dispatchedAt IS NOT NULL', a.jobId).n;
      const retry = sent === 1 && next < job(a.jobId).deadline;
      run('UPDATE jobs SET state=?,availableAt=? WHERE jobId=?', retry ? 'waiting' : 'failed', next, a.jobId);
    });
  }

  function cancel(leader, jobId) {
    return atomic(t => {
      fence(leader, t);
      const target = job(jobId);
      if (target?.state === 'claimed') retire(one('SELECT * FROM attempts WHERE attemptId=?', target.attemptId), 'cancelled');
      else if (['queued', 'waiting'].includes(target?.state)) run("UPDATE jobs SET state='cancelled' WHERE jobId=?", jobId);
      else deny('inactive_job');
    });
  }

  function revoke(node) {
    return atomic(() => {
      eligible(node);
      run('INSERT INTO revoked VALUES(?)', node);
      for (const a of db.prepare("SELECT * FROM attempts WHERE node=? AND phase IN ('reserved','sent')").all(node)) {
        retire(a, 'queued');
      }
    });
  }

  // Explicit operator confirmation of usage never publishes a late result or reopens the job.
  function reconcile(operationId, bytes) {
    return atomic(() => {
      const a = one('SELECT * FROM attempts WHERE attemptId=?', operationId);
      if (a?.phase !== 'unknown') deny('no_pending_receipt');
      settle(a, bytes);
      run("UPDATE jobs SET state='failed' WHERE jobId=?", a.jobId);
    });
  }

  function snapshot() {
    return atomic(t => {
      const { holder, epoch, expiresAt, nextDue, missedSlots, checkpoint, retryAfter } = state();
      return {
        leader: { holder, epoch, expiresAt }, nextDue, missedSlots, checkpoint, retryAfter,
        jobs: db.prepare('SELECT * FROM jobs ORDER BY jobId').all(),
        pending: db.prepare("SELECT attemptId FROM attempts WHERE phase='unknown' ORDER BY attemptId").all().map(a => a.attemptId),
        budget: budget(t),
      };
    });
  }

  return { acquire, renew, release, tick, claim, heartbeat, dispatch, complete, transient,
    cancel, revoke, reconcile, snapshot, close: () => db.close() };
}

/** Deterministic receipt for an isolated, caller-owned empty directory. */
export function runLeaseDrill(directory) {
  if (readdirSync(directory).length) deny('directory_not_empty', 400);
  const path = join(directory, 'lease.sqlite');
  const firstDue = Date.parse('2026-12-12T06:00:00Z');
  let time = firstDue;
  const open = () => openLeaseAuthority(path, { now: () => time, firstDue });
  let authority = open();
  function blocked(action, reason) {
    try { action(); } catch (error) {
      if (error.reason === reason) return reason;
      throw error;
    }
    throw new Error('Expected ' + reason);
  }
  try {
    const worker = authority.acquire('worker');
    const original = authority.tick(worker);
    time += 2 * minute;
    const early = blocked(() => authority.acquire('vps'), 'lease_busy');
    const claim = authority.claim(worker, 'worker');
    authority.dispatch(worker, claim);
    authority.close();
    time += minute;
    authority = open();
    const standby = authority.acquire('vps');
    const stale = blocked(() => authority.tick(worker), 'stale_epoch');
    const sameJob = authority.tick(standby).jobId === original.jobId;
    const receipt = { digest: 'abc', bytes: 42 };
    authority.complete(claim, receipt);
    const replay = authority.complete(claim, receipt);
    authority.release(standby);
    const restored = authority.acquire('worker');
    const { checkpoint, budget, jobs } = authority.snapshot();
    return {
      epochs: [worker.epoch, standby.epoch, restored.epoch], early, stale, sameJob,
      reopened: true, jobs: jobs.length, state: jobs[0].state, replay: replay.replay, checkpoint, budget,
    };
  } finally {
    authority.close();
  }
}
