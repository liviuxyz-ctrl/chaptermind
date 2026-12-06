import { describe, expect, it } from 'vitest';
import {
  advanceJob,
  cancelJobRecord,
  emptyJobStore,
  failJob,
  findJob,
  finishJob,
  JOB_STORE_LIMITS,
  markRunning,
  normalizeJobStore,
  pruneFinished,
  resumeJobs,
  startJob,
  toJobView,
  type JobStoreState,
} from '../src/shared/job-store';

function started(id = 'j1', kind: 'rag-index-all' | 'kb-auto-tag-all' = 'rag-index-all', items = ['a', 'b', 'c', 'd']) {
  const r = startJob(emptyJobStore(), { id, kind, items, now: 10, origin: 'https://rag.example' });
  if (!r.ok) throw new Error('start failed');
  return r.state;
}

describe('job store reducers (#23)', () => {
  it('startJob stores a queued job with a frozen item list and origin', () => {
    const s = started();
    const job = findJob(s, 'j1')!;
    expect(job).toMatchObject({ state: 'queued', total: 4, cursor: 0, done: 0, failedCount: 0, origin: 'https://rag.example' });
    expect(toJobView(job)).not.toHaveProperty('items');
  });

  it('refuses a second unfinished job of the same kind, allows other kinds', () => {
    const s = started();
    const again = startJob(s, { id: 'j2', kind: 'rag-index-all', items: ['x'], now: 11 });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.existing.id).toBe('j1');
    const other = startJob(s, { id: 'j3', kind: 'kb-auto-tag-all', items: ['x'], now: 11 });
    expect(other.ok).toBe(true);
    // Once the first is finished, the kind is free again.
    const free = startJob(finishJob(s, 'j1', 12), { id: 'j4', kind: 'rag-index-all', items: [], now: 13 });
    expect(free.ok).toBe(true);
  });

  it('advanceJob moves the cursor, records failures and sums stats', () => {
    let s = markRunning(started(), 'j1', 11);
    s = advanceJob(s, 'j1', { count: 2, failed: [{ id: 'b', error: 'HTTP 500' }], stats: { indexed: 1 }, now: 12 });
    s = advanceJob(s, 'j1', { count: 1, stats: { indexed: 1, skipped: 0 }, now: 13 });
    expect(findJob(s, 'j1')).toMatchObject({
      state: 'running',
      cursor: 3,
      done: 2,
      failedCount: 1,
      failedItems: [{ id: 'b', error: 'HTTP 500' }],
      stats: { indexed: 2, skipped: 0 },
      consecutiveFailedBatches: 0,
    });
  });

  it('never moves the cursor past the end', () => {
    const s = advanceJob(started(), 'j1', { count: 99, now: 12 });
    expect(findJob(s, 'j1')!.cursor).toBe(4);
  });

  it('fails the job after too many all-failed batches in a row', () => {
    const items = Array.from({ length: 20 }, (_, i) => `v${i}`);
    let s = started('j1', 'rag-index-all', items);
    for (let i = 0; i < JOB_STORE_LIMITS.maxConsecutiveFailedBatches; i += 1) {
      s = advanceJob(s, 'j1', { count: 1, failed: [{ id: items[i]!, error: 'down' }], now: 20 + i });
    }
    const job = findJob(s, 'j1')!;
    expect(job.state).toBe('failed');
    expect(job.error).toContain('down');
  });

  it('a successful batch resets the consecutive failure count', () => {
    let s = started('j1', 'rag-index-all', ['a', 'b', 'c']);
    s = advanceJob(s, 'j1', { count: 1, failed: [{ id: 'a', error: 'x' }], now: 1 });
    s = advanceJob(s, 'j1', { count: 1, now: 2 });
    expect(findJob(s, 'j1')!.consecutiveFailedBatches).toBe(0);
  });

  it('caps the stored failed items', () => {
    const items = Array.from({ length: 200 }, (_, i) => `v${i}`);
    let s = started('j1', 'rag-index-all', items);
    // Mix in successes so the job does not fail on consecutive failures.
    for (let i = 0; i < 200; i += 2) {
      s = advanceJob(s, 'j1', { count: 2, failed: [{ id: items[i]!, error: 'e' }], now: i });
    }
    const job = findJob(s, 'j1')!;
    expect(job.failedCount).toBe(100);
    expect(job.failedItems).toHaveLength(JOB_STORE_LIMITS.maxFailedItems);
  });

  it('cancel is stored and wins over later progress', () => {
    const r = cancelJobRecord(started(), 'j1', 15);
    expect(r).toMatchObject({ found: true, cancelled: true });
    const after = advanceJob(r.state, 'j1', { count: 1, now: 16 });
    expect(findJob(after, 'j1')).toMatchObject({ state: 'cancelled', cursor: 0 });
    expect(cancelJobRecord(after, 'j1', 17)).toMatchObject({ found: true, cancelled: false });
    expect(cancelJobRecord(after, 'nope', 17)).toMatchObject({ found: false, cancelled: false });
  });

  it('finish and fail are terminal and record finishedAt', () => {
    const done = finishJob(started(), 'j1', 50);
    expect(findJob(done, 'j1')).toMatchObject({ state: 'done', finishedAt: 50 });
    expect(findJob(failJob(done, 'j1', 'late', 60), 'j1')!.state).toBe('done');
    const failed = failJob(started(), 'j1', 'boom', 70);
    expect(findJob(failed, 'j1')).toMatchObject({ state: 'failed', error: 'boom' });
  });

  it('keeps only the newest finished jobs and never drops unfinished ones', () => {
    let s: JobStoreState = emptyJobStore();
    for (let i = 0; i < JOB_STORE_LIMITS.maxFinished + 5; i += 1) {
      const r = startJob(s, { id: `d${i}`, kind: 'kb-auto-tag-all', items: [], now: i });
      if (!r.ok) throw new Error('start');
      s = finishJob(r.state, `d${i}`, i);
    }
    const r = startJob(s, { id: 'live', kind: 'rag-index-all', items: ['a'], now: 999 });
    if (!r.ok) throw new Error('start');
    s = pruneFinished(r.state);
    expect(s.jobs.filter((j) => j.state === 'done')).toHaveLength(JOB_STORE_LIMITS.maxFinished);
    expect(findJob(s, 'd0')).toBeUndefined();
    expect(findJob(s, 'live')).toBeDefined();
  });

  it('resumeJobs resumes from the cursor and skips jobs already driven', () => {
    let s = markRunning(started(), 'j1', 11);
    s = advanceJob(s, 'j1', { count: 2, now: 12 });
    const r = resumeJobs(s, new Set(), 20);
    expect(r.resumable.map((j) => [j.id, j.cursor])).toEqual([['j1', 2]]);
    expect(findJob(r.state, 'j1')).toMatchObject({ resumes: 1, lastResumeCursor: 2, cursor: 2 });
    expect(resumeJobs(s, new Set(['j1']), 20).resumable).toEqual([]);
  });

  it('fails a job that keeps restarting at the same cursor', () => {
    let s = markRunning(started(), 'j1', 11);
    s = advanceJob(s, 'j1', { count: 1, now: 12 });
    let resumable = 0;
    for (let i = 0; i < JOB_STORE_LIMITS.maxStalledResumes + 1; i += 1) {
      const r = resumeJobs(s, new Set(), 20 + i);
      resumable += r.resumable.length;
      s = r.state;
    }
    expect(resumable).toBe(JOB_STORE_LIMITS.maxStalledResumes);
    expect(findJob(s, 'j1')!.state).toBe('failed');
  });

  it('progress between restarts resets the stall count', () => {
    let s = markRunning(started(), 'j1', 11);
    for (let i = 0; i < 4; i += 1) {
      s = resumeJobs(s, new Set(), 20 + i).state;
      s = advanceJob(s, 'j1', { count: 1, now: 30 + i });
    }
    expect(findJob(s, 'j1')!.state).toBe('running');
  });

  it('never resumes two unfinished jobs of one kind', () => {
    const s = started();
    const dup = { jobs: [...s.jobs, { ...s.jobs[0]!, id: 'j2' }] };
    const r = resumeJobs(normalizeJobStore(dup), new Set(), 30);
    expect(r.resumable.map((j) => j.id)).toEqual(['j1']);
    expect(findJob(r.state, 'j2')!.state).toBe('failed');
  });

  it('normalizeJobStore drops malformed records and clamps the cursor', () => {
    const s = normalizeJobStore({
      jobs: [
        { id: 'ok', kind: 'rag-index-all', state: 'running', items: ['a'], cursor: 9 },
        { id: 'badkind', kind: 'nope', state: 'running', items: [] },
        { id: 'badstate', kind: 'rag-index-all', state: 'weird', items: [] },
        null,
      ],
    });
    expect(s.jobs.map((j) => j.id)).toEqual(['ok']);
    expect(s.jobs[0]).toMatchObject({ cursor: 1, total: 1 });
    expect(normalizeJobStore(undefined)).toEqual({ jobs: [] });
  });
});
