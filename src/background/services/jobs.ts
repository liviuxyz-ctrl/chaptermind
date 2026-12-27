/**
 * Cancellation for long-running work: headless queue jobs (`queue:<videoId>`) and the panel's
 * progress-row jobs (ANALYZE_VIDEO_API / DEEP_SKIP_SCAN / PLAN_WATCH_CUT with a client jobId).
 * Each running job owns an AbortController; CANCEL_JOB / QUEUE_REMOVE abort it. Lives as long as
 * the service worker.
 */

export const CANCELLED_MESSAGE = 'Cancelled by user.';

export class JobCancelledError extends Error {
  readonly cancelled = true;
  constructor() {
    super(CANCELLED_MESSAGE);
    this.name = 'JobCancelledError';
  }
}

const running = new Map<string, AbortController>();

// Keep a handle while a plan is running, even if its side panel has been closed.
// A settings change must not interrupt a concurrent analysis, scan or queue job.
const planning = new Set<AbortSignal>();

export function runPlanJob<T>(jobId: string | undefined, fn: (signal: AbortSignal) => Promise<T>) {
  const id = typeof jobId === 'string' && jobId && jobId.length <= 128 ? jobId : crypto.randomUUID();
  return runCancellable(id, async (signal) => {
    if (!signal) throw new JobCancelledError();
    planning.add(signal);
    try {
      return await fn(signal);
    } finally {
      planning.delete(signal);
    }
  });
}

export function cancelPlanJobs() {
  for (const [key, controller] of running) {
    if (planning.has(controller.signal)) cancelJob(key);
  }
}

export function queueJobKey(videoId: string): string {
  return `queue:${videoId}`;
}

/** Client-supplied ids live in their own namespace, so CANCEL_JOB cannot reach a queue job. */
export function clientJobKey(jobId: string): string {
  return `client:${jobId}`;
}

/** Registers a running job and returns its signal. A job already running under the key is aborted. */
export function beginJob(key: string): AbortSignal {
  running.get(key)?.abort();
  const controller = new AbortController();
  running.set(key, controller);
  return controller.signal;
}

/** Unregisters the job, unless a newer job has taken the key since. */
export function endJob(key: string, signal: AbortSignal): void {
  if (running.get(key)?.signal === signal) running.delete(key);
}

/** Aborts a running job. Returns false when nothing is running under the key. */
export function cancelJob(key: string): boolean {
  const controller = running.get(key);
  if (!controller) return false;
  controller.abort();
  running.delete(key);
  return true;
}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new JobCancelledError();
}

/** Runs `fn` with a cancellable signal when the client supplied a jobId; plain run otherwise. */
export async function runCancellable<T>(
  jobId: string | undefined,
  fn: (signal: AbortSignal | undefined) => Promise<T>
): Promise<T> {
  if (typeof jobId !== 'string' || !jobId || jobId.length > 128) return fn(undefined);
  const key = clientJobKey(jobId);
  const signal = beginJob(key);
  try {
    // fn checks the signal itself before any side effect (save, broadcast); a result it
    // returns is final even if a cancel arrived after that point.
    return await fn(signal);
  } catch (err) {
    if (signal.aborted) throw new JobCancelledError();
    throw err;
  } finally {
    endJob(key, signal);
  }
}
