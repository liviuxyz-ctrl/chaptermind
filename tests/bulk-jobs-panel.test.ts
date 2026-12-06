/** Panel helpers for persisted bulk jobs (#23): labels, progress, summaries and done banners. */
import { describe, expect, it } from 'vitest';
import {
  DISMISSED_JOBS_KEY,
  FINISHED_JOB_ROW_MS,
  finishedJobsToShow,
  isJobFinished,
  jobDoneBanner,
  jobLabel,
  jobProgress,
  jobSummary,
  orderJobs,
  withDismissedJob,
  type JobLike,
} from '../src/sidepanel/components/bulk-jobs';
import { JOB_KINDS } from '../src/shared/job-store';
import { S } from '../src/sidepanel/strings';
// @ts-ignore  vitest runs in Node; @types/node is not installed.
import { readFileSync } from 'node:fs';

const job = (over: Partial<JobLike>): JobLike => ({
  id: 'j1',
  kind: 'rag-index-all',
  state: 'running',
  total: 10,
  cursor: 0,
  failedCount: 0,
  stats: {},
  ...over,
});

describe('jobLabel', () => {
  it('has a plain-language label for every kind', () => {
    expect(JOB_KINDS.map(jobLabel)).toEqual(['Indexing Library', 'Cloud push', 'Auto-tagging', 'Auto-categorizing']);
  });
  it('falls back for an unknown kind', () => {
    expect(jobLabel('something-new')).toBe(S.jobKindFallback);
  });
});

describe('jobProgress', () => {
  it('gives cursor/total and the fraction', () => {
    expect(jobProgress(job({ cursor: 3, total: 12 }))).toEqual({ fraction: 0.25, text: '3/12' });
  });
  it('adds "N failed" when items failed', () => {
    expect(jobProgress(job({ cursor: 5, total: 10, failedCount: 2 })).text).toBe('5/10 · 2 failed');
  });
  it('clamps odd values and handles an empty job', () => {
    expect(jobProgress(job({ cursor: 15, total: 10 }))).toEqual({ fraction: 1, text: '10/10' });
    expect(jobProgress(job({ cursor: -1, total: 0 }))).toEqual({ fraction: 0, text: '0/0' });
  });
});

describe('jobSummary', () => {
  it('is empty while the job runs', () => {
    expect(jobSummary(job({ state: 'queued' }))).toBe('');
    expect(jobSummary(job({ state: 'running' }))).toBe('');
  });
  it('summarizes each kind from its stats', () => {
    expect(jobSummary(job({ state: 'done', stats: { indexed: 7, skipped: 3 } }))).toBe('Indexed 7 videos, 3 unchanged');
    expect(
      jobSummary(job({ kind: 'cloud-sync-push', state: 'done', stats: { syncedCount: 4, skippedCount: 5, indexedCount: 4 } }))
    ).toBe('4 synced, 5 unchanged, 4 indexed');
    expect(jobSummary(job({ kind: 'kb-auto-tag-all', state: 'done', total: 9, stats: { updated: 8 } }))).toBe(
      'Tagged 8 of 9 videos'
    );
    expect(
      jobSummary(job({ kind: 'kb-auto-categorize-all', state: 'done', total: 1, stats: { categorized: 1 }, failedCount: 1 }))
    ).toBe('Categorized 1 of 1 video · 1 failed');
  });
  it('says where a cancelled job stopped and why a failed one stopped', () => {
    expect(jobSummary(job({ state: 'cancelled', cursor: 4, total: 10 }))).toBe('Cancelled after 4 of 10');
    expect(jobSummary(job({ state: 'failed', error: 'Server moved' }))).toBe('Stopped: Server moved');
    expect(jobSummary(job({ state: 'failed' }))).toBe('Stopped before the end');
  });
});

describe('jobDoneBanner (same text the old awaiting replies showed)', () => {
  it('per kind', () => {
    expect(jobDoneBanner(job({ state: 'done', total: 10, stats: { indexed: 7, skipped: 3, totalChunks: 40 } }))).toBe(
      'Indexed 7 of 10 videos (3 unchanged, 40 chunks).'
    );
    expect(
      jobDoneBanner(
        job({ kind: 'cloud-sync-push', state: 'done', stats: { syncedCount: 2, skippedCount: 1, indexedCount: 2, githubBackupQueued: 1 } })
      )
    ).toBe(S.cfPushed(2, 1, 2, true));
    expect(jobDoneBanner(job({ kind: 'kb-auto-tag-all', state: 'done', total: 5, stats: { updated: 4 } }))).toBe(S.autoTagDone(4, 5));
    expect(jobDoneBanner(job({ kind: 'kb-auto-categorize-all', state: 'done', total: 3, stats: { categorized: 3 } }))).toBe(
      S.autoCatDone(3, 3)
    );
  });
});

describe('jobDoneBanner with failed items (e2e: "Tagged 0 of 5" read as a success)', () => {
  it('adds the failed count', () => {
    expect(jobDoneBanner(job({ kind: 'kb-auto-tag-all', state: 'done', total: 5, failedCount: 5, stats: {} }))).toBe(
      `${S.autoTagDone(0, 5)} ${S.jobFailedCount(5)}.`
    );
  });
  it('an unknown kind is not counted twice', () => {
    expect(jobDoneBanner(job({ kind: 'other' as JobLike['kind'], state: 'done', failedCount: 2 }))).toBe(
      `${S.jobStateDone} ${S.jobFailedCount(2)}.`
    );
  });
});

describe('finished rows on panel open (e2e: a reload lost how a job ended)', () => {
  const now = 1_000_000_000;
  const v = (id: string, state: JobLike['state'], endedAgo: number, finished = true) => ({
    id,
    state,
    updatedAt: now - endedAgo,
    ...(finished ? { finishedAt: now - endedAgo } : {}),
  });
  it('shows recently finished jobs that were not dismissed', () => {
    const jobs = [
      v('done', 'done', 1000),
      v('failed', 'failed', 1000),
      v('cancelled', 'cancelled', 1000),
      v('running', 'running', 1000, false),
      v('old', 'done', FINISHED_JOB_ROW_MS + 1),
      v('dismissed', 'failed', 1000),
    ];
    expect(finishedJobsToShow(jobs, new Set(['dismissed']), now).map((j) => j.id)).toEqual(['done', 'failed', 'cancelled']);
  });
  it('falls back to updatedAt without finishedAt', () => {
    expect(finishedJobsToShow([v('a', 'failed', 10, false)], new Set(), now).map((j) => j.id)).toEqual(['a']);
  });
  it('remembers dismissed ids without duplicates, newest last, capped', () => {
    expect(withDismissedJob(undefined, 'a')).toEqual(['a']);
    expect(withDismissedJob(['a', 'b', 7], 'a')).toEqual(['b', 'a']);
    const many = Array.from({ length: 60 }, (_, i) => `j${i}`);
    const next = withDismissedJob(many, 'new');
    expect(next).toHaveLength(50);
    expect(next[next.length - 1]).toBe('new');
    expect(DISMISSED_JOBS_KEY).toBe('chaptermind_jobs_dismissed_v1');
  });
});

describe('ordering and states', () => {
  it('newest first, stable for equal start times', () => {
    const jobs = [
      { id: 'a', startedAt: 1 },
      { id: 'b', startedAt: 3 },
      { id: 'c', startedAt: 3 },
      { id: 'd' },
    ];
    expect(orderJobs(jobs).map((j) => j.id)).toEqual(['b', 'c', 'a', 'd']);
  });
  it('isJobFinished', () => {
    expect(['queued', 'running'].map((s) => isJobFinished(s as JobLike['state']))).toEqual([false, false]);
    expect(['done', 'failed', 'cancelled'].map((s) => isJobFinished(s as JobLike['state']))).toEqual([true, true, true]);
  });
});

describe('markup', () => {
  const html = readFileSync(new URL('../src/sidepanel/sidepanel.html', import.meta.url), 'utf8') as string;
  it('the Library has the job rows container and Settings has Index Library', () => {
    const kb = html.slice(html.indexOf('id="tab-kb"'), html.indexOf('id="tab-settings"'));
    expect(kb).toContain('<div id="bulk-jobs" class="bulk-jobs hidden" role="group" aria-label="Library tasks"></div>');
    const search = html.slice(html.indexOf('id="rag-settings-card"'));
    expect(search.slice(0, search.indexOf('</details>'))).toContain('id="rag-index-all-btn"');
  });
});
