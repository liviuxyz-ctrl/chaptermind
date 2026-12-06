/**
 * Persisted job runner (roadmap #23). Bulk Library jobs are stored in chrome.storage.local under
 * one key (serialised writes), run batch by batch with the cursor persisted after every batch, and
 * picked up again from that cursor when the service worker is restarted (worker start and a
 * 1-minute chrome.alarms tick). Cancel goes through jobs.ts for the live run and is also stored,
 * so it holds after a restart when no in-memory signal exists.
 *
 * The runner is generic: what a job does lives in a JobExecutor (see bulk-jobs.ts).
 */

import {
  addJobStats,
  advanceJob,
  cancelJobRecord,
  failJob,
  findJob,
  finishJob,
  isTerminalState,
  JobFatalError,
  markRunning,
  normalizeJobStore,
  resumeJobs,
  startJob,
  toJobView,
  type JobFailedItem,
  type JobKind,
  type JobStoreState,
  type JobView,
  type StartJobResult,
} from '../../shared/job-store';
import { beginJob, CANCELLED_MESSAGE, cancelJob, endJob } from './jobs';

export const JOBS_STORAGE_KEY = 'chaptermind_jobs_v1';
export const JOBS_ALARM = 'chaptermind-jobs';

export interface JobPlan {
  items: string[];
  params?: Record<string, unknown>;
  /** Origin of the server the job will send data to (bound for the job's whole life). */
  origin?: string;
}

export interface JobBatchOutcome {
  failed?: JobFailedItem[];
  stats?: Record<string, number>;
}

export interface JobExecutor {
  kind: JobKind;
  /** Human name used in errors ("Search indexing"). */
  label: string;
  /** Items handed to one runBatch call; the cursor is persisted after each call. */
  batchSize: number;
  /** Validates settings and freezes the item list. Throwing refuses the start. */
  plan(params: Record<string, unknown>): Promise<JobPlan>;
  /**
   * Processes `items` (the next slice from the cursor). Throw JobFatalError to fail the job; any
   * other throw marks every item of the batch failed and the job continues.
   */
  runBatch(ctx: { job: JobView; items: string[]; signal: AbortSignal }): Promise<JobBatchOutcome>;
  /** Runs once after the last batch, before the job is marked done (retried after a restart). */
  finalize?(ctx: { job: JobView; signal: AbortSignal }): Promise<JobBatchOutcome | void>;
  /** Runs after the job reached a terminal state in this worker (logging, follow-ups). Never throws out. */
  onSettled?(job: JobView): Promise<void> | void;
}

interface AlarmsLike {
  create(name: string, info: { periodInMinutes?: number; delayInMinutes?: number }): unknown;
  clear(name: string): unknown;
  get?(name: string): Promise<unknown> | unknown;
}

export interface JobRunnerDeps {
  read(): Promise<unknown>;
  write(state: JobStoreState): Promise<void>;
  executors: readonly JobExecutor[];
  now?: () => number;
  newId?: () => string;
  broadcast?: (job: JobView) => void;
  alarms?: () => AlarmsLike | undefined;
  keepalive?: { start(): void; stop(): void };
}

export type StartResult = { ok: true; jobId: string; job: JobView } | { ok: false; error: string; job?: JobView };

export function persistedJobKey(jobId: string): string {
  return `persisted:${jobId}`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createJobRunner(deps: JobRunnerDeps) {
  const now = deps.now ?? (() => Date.now());
  const newId = deps.newId ?? (() => `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`);
  const executors = new Map(deps.executors.map((e) => [e.kind, e]));
  /** Jobs driven by this worker instance (claimed synchronously inside a serialised mutation). */
  const live = new Set<string>();
  const drivers = new Map<string, Promise<void>>();
  const waiters = new Map<string, Array<(job: JobView | undefined) => void>>();
  let chain: Promise<void> = Promise.resolve();

  function mutate<T>(fn: (state: JobStoreState) => { state: JobStoreState; result: T; changed?: string[] }): Promise<T> {
    const run = chain.then(async () => {
      const current = normalizeJobStore(await deps.read());
      const { state, result, changed } = fn(current);
      if (state !== current) await deps.write(state);
      for (const id of changed ?? []) {
        const job = findJob(state, id);
        if (job) {
          try {
            deps.broadcast?.(toJobView(job));
          } catch {
            /* the panel may be closed */
          }
          if (isTerminalState(job.state)) settleWaiters(toJobView(job));
        }
      }
      return result;
    });
    chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function settleWaiters(job: JobView): void {
    const list = waiters.get(job.id);
    if (!list) return;
    waiters.delete(job.id);
    for (const resolve of list) resolve(job);
  }

  async function syncAlarmAndKeepalive(): Promise<void> {
    if (live.size > 0) deps.keepalive?.start();
    else deps.keepalive?.stop();
    const alarms = deps.alarms?.();
    if (!alarms) return;
    const state = normalizeJobStore(await deps.read());
    const unfinished = state.jobs.some((j) => !isTerminalState(j.state));
    try {
      if (!unfinished) {
        await alarms.clear(JOBS_ALARM);
      } else {
        const existing = alarms.get ? await alarms.get(JOBS_ALARM) : undefined;
        if (!existing) await alarms.create(JOBS_ALARM, { periodInMinutes: 1 });
      }
    } catch {
      /* alarms are a fallback; the worker-start resume still covers restarts */
    }
  }

  async function drive(jobId: string): Promise<void> {
    const key = persistedJobKey(jobId);
    const signal = beginJob(key);
    try {
      await mutate((s) => ({ state: markRunning(s, jobId, now()), result: undefined, changed: [jobId] }));
      for (;;) {
        if (signal.aborted) return;
        const snapshot = normalizeJobStore(await deps.read());
        const job = findJob(snapshot, jobId);
        if (!job || isTerminalState(job.state)) return;
        const executor = executors.get(job.kind);
        if (!executor) {
          await mutate((s) => ({ state: failJob(s, jobId, `Unknown job kind "${job.kind}".`, now()), result: undefined, changed: [jobId] }));
          return;
        }
        const view = toJobView(job);
        if (job.cursor >= job.total) {
          try {
            const outcome = (await executor.finalize?.({ job: view, signal })) ?? {};
            if (signal.aborted) return;
            await mutate((s) => {
              let next = s;
              if (outcome.stats) next = addJobStats(next, jobId, outcome.stats, now());
              return { state: finishJob(next, jobId, now()), result: undefined, changed: [jobId] };
            });
          } catch (err) {
            if (signal.aborted) return;
            await mutate((s) => ({ state: failJob(s, jobId, errMessage(err), now()), result: undefined, changed: [jobId] }));
          }
          return;
        }
        const batch = job.items.slice(job.cursor, job.cursor + Math.max(1, executor.batchSize));
        let outcome: JobBatchOutcome;
        try {
          outcome = await executor.runBatch({ job: view, items: batch, signal });
        } catch (err) {
          if (signal.aborted) return;
          if (err instanceof JobFatalError) {
            await mutate((s) => ({ state: failJob(s, jobId, err.message, now()), result: undefined, changed: [jobId] }));
            return;
          }
          const message = errMessage(err);
          outcome = { failed: batch.map((id) => ({ id, error: message })) };
        }
        // A cancel that arrived during the batch wins: the stored state is already 'cancelled'.
        if (signal.aborted) return;
        await mutate((s) => ({
          state: advanceJob(s, jobId, { count: batch.length, failed: outcome.failed, stats: outcome.stats, now: now() }),
          result: undefined,
          changed: [jobId],
        }));
      }
    } catch (err) {
      // Storage failure or a bug: record it so the job does not look alive forever.
      await mutate((s) => ({ state: failJob(s, jobId, errMessage(err), now()), result: undefined, changed: [jobId] })).catch(
        () => {}
      );
    } finally {
      endJob(key, signal);
      live.delete(jobId);
      drivers.delete(jobId);
      const final = findJob(normalizeJobStore(await deps.read().catch(() => undefined)), jobId);
      if (final) {
        if (isTerminalState(final.state)) {
          settleWaiters(toJobView(final));
          const executor = executors.get(final.kind);
          try {
            await executor?.onSettled?.(toJobView(final));
          } catch {
            /* follow-ups never fail the job */
          }
        }
      }
      await syncAlarmAndKeepalive().catch(() => {});
    }
  }

  function launch(jobId: string): void {
    // `live` was claimed inside the mutation that selected the job.
    const p = drive(jobId);
    drivers.set(jobId, p);
  }

  const runner = {
    /** Plans and stores a job, then runs it in the background. Refuses a second job of a kind. */
    async start(kind: JobKind, params: Record<string, unknown> = {}): Promise<StartResult> {
      const executor = executors.get(kind);
      if (!executor) return { ok: false, error: `Unknown job kind "${kind}".` };
      const plan = await executor.plan(params);
      const id = newId();
      const res = await mutate<StartJobResult>((s) => {
        const r = startJob(s, { id, kind, items: plan.items, params: plan.params ?? params, origin: plan.origin, now: now() });
        if (!r.ok) return { state: s, result: r };
        live.add(id);
        return { state: r.state, result: r, changed: [id] };
      });
      if (!res.ok) {
        return { ok: false, error: `${executor.label} is already running.`, job: toJobView(res.existing) };
      }
      launch(id);
      void syncAlarmAndKeepalive().catch(() => {});
      return { ok: true, jobId: id, job: toJobView(res.job) };
    },

    /** Resolves when the job reaches done / failed / cancelled (undefined for an unknown id). */
    async wait(jobId: string): Promise<JobView | undefined> {
      const promise = new Promise<JobView | undefined>((resolve) => {
        const list = waiters.get(jobId) ?? [];
        list.push(resolve);
        waiters.set(jobId, list);
      });
      const job = findJob(normalizeJobStore(await deps.read()), jobId);
      if (!job) {
        const list = waiters.get(jobId) ?? [];
        waiters.delete(jobId);
        for (const resolve of list) resolve(undefined);
      } else if (isTerminalState(job.state)) {
        settleWaiters(toJobView(job));
      }
      return promise;
    },

    /** All stored jobs, newest first. */
    async list(): Promise<JobView[]> {
      const state = normalizeJobStore(await deps.read());
      return [...state.jobs].reverse().map(toJobView);
    },

    async get(jobId: string): Promise<JobView | undefined> {
      const job = findJob(normalizeJobStore(await deps.read()), jobId);
      return job ? toJobView(job) : undefined;
    },

    /**
     * Cancels a stored job: persists 'cancelled' first (so a restart cannot resume it), then aborts
     * the live run if this worker has one.
     */
    async cancel(jobId: string): Promise<{ found: boolean; cancelled: boolean; job?: JobView }> {
      const res = await mutate((s) => {
        const r = cancelJobRecord(s, jobId, now());
        return { state: r.state, result: r, changed: r.cancelled ? [jobId] : [] };
      });
      if (res.cancelled) cancelJob(persistedJobKey(jobId));
      const job = findJob(res.state, jobId);
      if (res.cancelled) void syncAlarmAndKeepalive().catch(() => {});
      return { found: res.found, cancelled: res.cancelled, ...(job ? { job: toJobView(job) } : {}) };
    },

    /** Picks up unfinished jobs that no driver in this worker owns. Call on worker start and on the alarm. */
    async resume(): Promise<string[]> {
      const ids = await mutate((s) => {
        const r = resumeJobs(s, live, now());
        const picked = r.resumable.map((j) => j.id);
        for (const id of picked) live.add(id);
        const changed = s.jobs.filter((j) => findJob(r.state, j.id)?.state !== j.state || picked.includes(j.id)).map((j) => j.id);
        return { state: r.state, result: picked, changed };
      });
      for (const id of ids) launch(id);
      await syncAlarmAndKeepalive().catch(() => {});
      return ids;
    },

    /** For tests: resolves when every driver started so far has stopped. */
    async idle(): Promise<void> {
      while (drivers.size > 0) await Promise.allSettled([...drivers.values()]);
    },

    liveJobIds(): string[] {
      return [...live];
    },
  };
  return runner;
}

export type JobRunner = ReturnType<typeof createJobRunner>;

/** Error a legacy awaitable handler throws for a job that did not finish. */
export function jobOutcomeError(job: JobView): Error {
  if (job.state === 'cancelled') return new Error(CANCELLED_MESSAGE);
  return new Error(job.error || 'The job failed.');
}

/** chrome.* wiring for the service worker's runner. */
export function chromeJobRunnerDeps(executors: readonly JobExecutor[]): JobRunnerDeps {
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  return {
    read: async () => (await chrome.storage.local.get(JOBS_STORAGE_KEY))[JOBS_STORAGE_KEY],
    write: (state) => chrome.storage.local.set({ [JOBS_STORAGE_KEY]: state }),
    executors,
    broadcast: (job) => {
      const p = chrome.runtime.sendMessage({ type: 'JOB_UPDATED', job }) as unknown;
      (p as Promise<unknown> | undefined)?.catch?.(() => {});
    },
    alarms: () => (chrome as { alarms?: typeof chrome.alarms }).alarms as AlarmsLike | undefined,
    keepalive: {
      // Same keepalive as the headless queue: an extension API call every 20 s while work runs.
      start() {
        if (keepaliveTimer !== null) return;
        keepaliveTimer = setInterval(() => {
          chrome.runtime?.getPlatformInfo?.(() => {
            void chrome.runtime.lastError;
          });
        }, 20_000);
      },
      stop() {
        if (keepaliveTimer === null) return;
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      },
    },
  };
}
