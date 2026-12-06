/** Inline status row for long-running jobs (U-8 / K11), with an optional Cancel (item 23). */
import { formatElapsed } from '../ui-logic';

/** Thrown by runLongJob when the panel stops waiting; the background may still finish. */
export class PanelWaitTimeout extends Error {
  constructor(label: string, ms: number) {
    super(
      `Stopped waiting for ${label} after ${formatElapsed(ms)}. It may still finish in the background; check the Library or Activity Logs.`
    );
    this.name = 'PanelWaitTimeout';
  }
}

/** Thrown by runLongJob when the user pressed Cancel in the job row. Not an error to report. */
export class JobCancelled extends Error {
  readonly cancelled = true;
  constructor(label: string) {
    super(`Cancelled: ${label}.`);
    this.name = 'JobCancelled';
  }
}

/** The service worker's text for a run stopped by CANCEL_JOB (background/services/jobs.ts). */
const WORKER_CANCELLED_RE = /^Cancelled by user\.?$/i;

/** True for a cancel the user asked for, whether the panel or the service worker reported it first. */
export function isJobCancelled(err: unknown): boolean {
  if (err instanceof JobCancelled) return true;
  if (err && typeof err === 'object' && (err as { cancelled?: unknown }).cancelled === true) return true;
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return WORKER_CANCELLED_RE.test(msg.trim());
}

let jobSeq = 0;

/** A client job id for CANCEL_JOB: unique within this panel, at most 128 characters. */
export function newJobId(prefix = 'job', now = Date.now(), rand: () => number = Math.random): string {
  jobSeq = (jobSeq + 1) % 1_000_000;
  const safePrefix = prefix.replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'job';
  return `${safePrefix}-${now.toString(36)}-${jobSeq.toString(36)}-${Math.floor(rand() * 36 ** 6).toString(36)}`;
}

/** Panel-side wait limits (ms). The background has its own per-request timeouts. */
export const JOB_WAIT_MS = {
  ai: 5 * 60_000,
  bulk: 20 * 60_000,
} as const;

/**
 * U-8 / K11: one inline status row per running job with a ticking elapsed counter. Disables
 * `trigger` while running and always removes the row on success, error, timeout or cancel.
 * With `onCancel` the row has a Cancel button: pressing it calls `onCancel` (which should send
 * CANCEL_JOB) and the returned promise rejects with JobCancelled straight away.
 */
export async function runLongJob<T>(
  opts: {
    label: string;
    trigger?: HTMLButtonElement | null;
    timeoutMs: number;
    onCancel?: () => void;
  },
  work: () => Promise<T>
): Promise<T> {
  const container = document.getElementById('job-rows');
  const row = document.createElement('div');
  row.className = 'job-row';
  row.setAttribute('role', 'status');
  const spinner = document.createElement('span');
  spinner.className = 'job-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'job-label';
  label.textContent = `${opts.label}…`;
  const elapsed = document.createElement('span');
  elapsed.className = 'job-elapsed mono';
  elapsed.setAttribute('aria-hidden', 'true');
  elapsed.textContent = '0s';
  row.append(spinner, label, elapsed);

  let rejectCancel: ((err: Error) => void) | null = null;
  const cancelled = new Promise<never>((_, reject) => {
    rejectCancel = reject;
  });
  // Unhandled only if nobody cancels; keep the console quiet either way.
  cancelled.catch(() => {});
  if (opts.onCancel) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost btn-sm job-cancel';
    cancel.textContent = 'Cancel';
    cancel.setAttribute('aria-label', `Cancel ${opts.label}`);
    cancel.addEventListener('click', () => {
      cancel.disabled = true;
      cancel.textContent = 'Cancelling…';
      try {
        opts.onCancel?.();
      } finally {
        rejectCancel?.(new JobCancelled(opts.label));
      }
    });
    row.appendChild(cancel);
  }
  container?.appendChild(row);
  container?.classList.remove('hidden');

  const trigger = opts.trigger ?? null;
  if (trigger) {
    trigger.disabled = true;
    trigger.setAttribute('aria-busy', 'true');
  }
  const started = Date.now();
  const tick = window.setInterval(() => {
    elapsed.textContent = formatElapsed(Date.now() - started);
  }, 1000);
  let timer: number | undefined;
  try {
    return await Promise.race([
      work(),
      cancelled,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new PanelWaitTimeout(opts.label, opts.timeoutMs)),
          opts.timeoutMs
        );
      }),
    ]);
  } finally {
    window.clearInterval(tick);
    if (timer !== undefined) window.clearTimeout(timer);
    const hadFocus = row.contains(document.activeElement);
    row.remove();
    if (container && container.childElementCount === 0) container.classList.add('hidden');
    if (trigger) {
      trigger.disabled = false;
      trigger.removeAttribute('aria-busy');
    }
    // The Cancel button had focus and is gone: hand focus back to the control that started the job.
    if (hadFocus && trigger && trigger.offsetParent !== null) trigger.focus();
  }
}
