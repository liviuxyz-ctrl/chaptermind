/**
 * Rows for persisted bulk jobs (#23) in the Library (#bulk-jobs): one row per job with its
 * plain-language label, a progress bar with "cursor/total" (and "N failed"), and Cancel while it
 * runs; a finished row shows a neutral Done / Cancelled / Failed summary, with failed items behind a
 * disclosure. Pure helpers are tested in tests/bulk-jobs-panel.test.ts. Layout:
 * src/sidepanel/features-library.css (`.bulk-job*`); the bar reuses `.meter` from sidepanel.css.
 */
import type { JobState, JobView } from '../../shared/job-store';
import { S } from '../strings';
import { button, iconButton } from './button';
import { createDisclosure } from './disclosure';

export type JobLike = Pick<JobView, 'id' | 'kind' | 'state' | 'total' | 'cursor' | 'failedCount' | 'stats'> &
  Partial<Pick<JobView, 'failedItems' | 'error' | 'startedAt'>>;

export function isJobFinished(state: JobState): boolean {
  return state === 'done' || state === 'failed' || state === 'cancelled';
}

/** "Indexing Library", "Cloud push", "Auto-tagging", "Auto-categorizing". */
export function jobLabel(kind: string): string {
  return S.jobKindLabels[kind] ?? S.jobKindFallback;
}

/** Progress as a 0..1 fraction plus its "cursor/total" text (and "· N failed"). */
export function jobProgress(job: Pick<JobLike, 'total' | 'cursor' | 'failedCount'>): { fraction: number; text: string } {
  const total = Math.max(0, Math.floor(job.total || 0));
  const cursor = Math.min(total, Math.max(0, Math.floor(job.cursor || 0)));
  const fraction = total > 0 ? cursor / total : 0;
  const parts = [S.jobProgress(cursor, total)];
  if (job.failedCount > 0) parts.push(S.jobFailedCount(job.failedCount));
  return { fraction, text: parts.join(' · ') };
}

const stat = (job: Pick<JobLike, 'stats'>, key: string) => Math.max(0, Math.floor(job.stats?.[key] ?? 0));

/** The one-line summary of a finished job (empty for one still running). */
export function jobSummary(job: JobLike): string {
  const failed = job.failedCount > 0 ? ` · ${S.jobFailedCount(job.failedCount)}` : '';
  if (job.state === 'cancelled') return `${S.jobSummaryCancelled(job.cursor, job.total)}${failed}`;
  if (job.state === 'failed') return `${S.jobSummaryFailed(job.error?.trim() ?? '')}${failed}`;
  if (job.state !== 'done') return '';
  switch (job.kind) {
    case 'rag-index-all':
      return `${S.jobSummaryIndex(stat(job, 'indexed'), stat(job, 'skipped'))}${failed}`;
    case 'cloud-sync-push':
      return `${S.jobSummaryCloud(stat(job, 'syncedCount'), stat(job, 'skippedCount'), stat(job, 'indexedCount'))}${failed}`;
    case 'kb-auto-tag-all':
      return `${S.jobSummaryTag(stat(job, 'updated'), job.total)}${failed}`;
    case 'kb-auto-categorize-all':
      return `${S.jobSummaryCat(stat(job, 'categorized'), job.total)}${failed}`;
    default:
      return `${S.jobStateDone}${failed}`;
  }
}

/**
 * The banner a finished "done" job shows (the same text the old awaiting replies drove), with
 * "N failed." added when items failed so a run where nothing worked does not read as a success.
 */
export function jobDoneBanner(job: JobLike): string {
  const text = jobDoneText(job);
  return job.failedCount > 0 ? `${text} ${S.jobFailedCount(job.failedCount)}.` : text;
}

function jobDoneText(job: JobLike): string {
  switch (job.kind) {
    case 'rag-index-all':
      return S.jobRagIndexed(stat(job, 'indexed'), job.total, stat(job, 'skipped'), stat(job, 'totalChunks'));
    case 'cloud-sync-push':
      return S.cfPushed(
        stat(job, 'syncedCount'),
        stat(job, 'skippedCount'),
        stat(job, 'indexedCount'),
        stat(job, 'githubBackupQueued') > 0
      );
    case 'kb-auto-tag-all':
      return S.autoTagDone(stat(job, 'updated'), job.total);
    case 'kb-auto-categorize-all':
      return S.autoCatDone(stat(job, 'categorized'), job.total);
    default:
      return S.jobStateDone;
  }
}

/** chrome.storage.local key: ids of finished jobs whose row the user dismissed. */
export const DISMISSED_JOBS_KEY = 'chaptermind_jobs_dismissed_v1';
/** A finished job keeps its row for this long after it ended (until dismissed). */
export const FINISHED_JOB_ROW_MS = 24 * 3600 * 1000;
const MAX_DISMISSED_IDS = 50;

/**
 * Finished jobs whose row a newly opened panel shows: ended within `windowMs` and not dismissed.
 * So a job that finished while the panel was closed (or before a reload) still reports how it ended.
 */
export function finishedJobsToShow<T extends Pick<JobView, 'id' | 'state' | 'updatedAt'> & { finishedAt?: number }>(
  jobs: T[],
  dismissed: ReadonlySet<string>,
  now: number,
  windowMs: number = FINISHED_JOB_ROW_MS
): T[] {
  return jobs.filter((j) => {
    if (!isJobFinished(j.state) || dismissed.has(j.id)) return false;
    const endedAt = j.finishedAt ?? j.updatedAt ?? 0;
    return now - endedAt <= windowMs;
  });
}

/** The stored dismissed-id list with `id` added (newest last, capped). */
export function withDismissedJob(stored: unknown, id: string): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string' && x !== id) : [];
  list.push(id);
  return list.slice(-MAX_DISMISSED_IDS);
}

/** Newest first (by startedAt; unknown start times last, stable otherwise). */
export function orderJobs<T extends Pick<JobLike, 'startedAt'>>(jobs: T[]): T[] {
  return jobs
    .map((j, i) => ({ j, i }))
    .sort((a, b) => (b.j.startedAt ?? 0) - (a.j.startedAt ?? 0) || a.i - b.i)
    .map((x) => x.j);
}

export interface JobRowHandlers {
  onCancel: (job: JobLike) => void;
  onDismiss: (job: JobLike) => void;
  /** True while a Cancel for this job is on its way (the redrawn row keeps "Cancelling…"). */
  isCancelling?: (jobId: string) => boolean;
}

/** Builds one row. Rows are rebuilt per update; focus keys let the host keep focus in place. */
export function renderJobRow(job: JobLike, on: JobRowHandlers): HTMLElement {
  const label = jobLabel(job.kind);
  const row = document.createElement('div');
  row.className = `job-row bulk-job is-${job.state}`;
  row.dataset.jobId = job.id;
  row.dataset.jobState = job.state;

  const head = document.createElement('div');
  head.className = 'bulk-job-head';
  const name = document.createElement('span');
  name.className = 'job-label';
  name.textContent = label;
  head.appendChild(name);

  if (!isJobFinished(job.state)) {
    const spinner = document.createElement('span');
    spinner.className = 'job-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    head.prepend(spinner);
    const cancel = button({
      label: S.jobCancel,
      variant: 'ghost',
      className: 'job-cancel bulk-job-cancel',
      focusKey: `job:${job.id}:cancel`,
    });
    cancel.setAttribute('aria-label', S.jobCancelLabel(label));
    const markCancelling = () => {
      cancel.disabled = true;
      const text = cancel.querySelector('.btn-label');
      if (text) text.textContent = S.jobCancelling;
    };
    if (on.isCancelling?.(job.id)) markCancelling();
    cancel.addEventListener('click', () => {
      markCancelling();
      on.onCancel(job);
    });
    head.appendChild(cancel);
    row.appendChild(head);

    const { fraction, text } = jobProgress(job);
    const progress = document.createElement('div');
    progress.className = 'bulk-job-progress';
    const meter = document.createElement('div');
    meter.className = 'meter bulk-job-meter';
    meter.setAttribute('role', 'progressbar');
    meter.setAttribute('aria-label', label);
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', String(Math.max(0, job.total)));
    meter.setAttribute('aria-valuenow', String(Math.min(job.total, Math.max(0, job.cursor))));
    meter.setAttribute('aria-valuetext', job.state === 'queued' && job.cursor === 0 ? S.jobWaiting : text);
    const fill = document.createElement('div');
    fill.className = 'meter-fill';
    fill.style.width = `${Math.round(fraction * 100)}%`;
    meter.appendChild(fill);
    const count = document.createElement('span');
    count.className = 'bulk-job-count mono';
    count.textContent = text;
    progress.append(meter, count);
    row.appendChild(progress);
    return row;
  }

  const tone = job.state === 'done' ? 'ok' : job.state === 'failed' ? 'danger' : 'neutral';
  const pill = document.createElement('span');
  pill.className = `pill pill-${tone} pill-xs`;
  pill.textContent =
    job.state === 'done' ? S.jobStateDone : job.state === 'failed' ? S.jobStateFailed : S.jobStateCancelled;
  head.appendChild(pill);
  head.appendChild(
    iconButton({
      icon: 'close',
      label: S.jobDismiss(label),
      focusKey: `job:${job.id}:dismiss`,
      onClick: () => on.onDismiss(job),
    })
  );
  row.appendChild(head);

  const summary = document.createElement('p');
  summary.className = 'muted-small bulk-job-summary';
  summary.textContent = jobSummary(job);
  row.appendChild(summary);

  const failedItems = job.failedItems ?? [];
  if (failedItems.length > 0) {
    const d = createDisclosure({ label: S.jobFailedItems(failedItems.length), className: 'bulk-job-failed' });
    d.trigger.dataset.focusKey = `job:${job.id}:failed`;
    const list = document.createElement('ul');
    list.className = 'bulk-job-failed-list';
    for (const f of failedItems) {
      const li = document.createElement('li');
      const id = document.createElement('span');
      id.className = 'mono';
      id.textContent = f.id;
      li.append(id, document.createTextNode(`: ${f.error}`));
      list.appendChild(li);
    }
    d.body.appendChild(list);
    row.appendChild(d.root);
  }
  return row;
}
