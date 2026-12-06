/**
 * Persisted bulk jobs (roadmap #23, review A-3 / A-5 / A-6). Pure reducers over one stored state,
 * so the runner in src/background/services/job-runner.ts stays thin and the rules are testable.
 *
 * A job is planned once (its item ids are frozen in `items`), then processed in order; `cursor` is
 * the index of the next item to process and is persisted after every batch. Rules:
 * - Never two non-terminal jobs of one kind (startJob refuses the second).
 * - A queued/running job found without a live driver (the worker was killed) resumes from its
 *   cursor, never from zero. A job that keeps restarting at the same cursor is failed after
 *   `maxStalledResumes` restarts, so one poisoned item cannot loop the worker forever.
 * - Cancel is a stored state: it holds across worker restarts.
 * - Single item failures are recorded (first `maxFailedItems` kept) and the job continues; after
 *   `maxConsecutiveFailedBatches` batches in a row where every item failed the job fails.
 * - Only `maxFinished` finished jobs are kept (oldest dropped first).
 */

export type JobKind = 'rag-index-all' | 'cloud-sync-push' | 'kb-auto-tag-all' | 'kb-auto-categorize-all';

export const JOB_KINDS: readonly JobKind[] = [
  'rag-index-all',
  'cloud-sync-push',
  'kb-auto-tag-all',
  'kb-auto-categorize-all',
];

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface JobFailedItem {
  id: string;
  error: string;
}

export interface JobRecord {
  id: string;
  kind: JobKind;
  state: JobState;
  /** Small, JSON-safe options captured when the job was planned. */
  params: Record<string, unknown>;
  /** Item ids frozen at plan time (video ids). */
  items: string[];
  total: number;
  /** Index of the next item to process. */
  cursor: number;
  /** Items processed without error. */
  done: number;
  failedCount: number;
  /** The first failures (capped). */
  failedItems: JobFailedItem[];
  /** Per-kind counters (indexed, skipped, updated, ...). */
  stats: Record<string, number>;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  error?: string;
  /** Origin of the server the job sends data to; the job never sends to any other origin. */
  origin?: string;
  /** Times the job was picked up again after its driver was lost. */
  resumes: number;
  /** Consecutive resumes that found the cursor where the previous resume left it. */
  stalledResumes: number;
  lastResumeCursor?: number;
  /** Batches in a row in which every item failed. */
  consecutiveFailedBatches: number;
}

/** What the panel gets: everything but the item list. */
export type JobView = Omit<JobRecord, 'items'>;

export interface JobStoreState {
  /** Oldest first. */
  jobs: JobRecord[];
}

export const JOB_STORE_LIMITS = {
  maxFinished: 20,
  maxFailedItems: 50,
  maxStalledResumes: 3,
  maxConsecutiveFailedBatches: 5,
  maxErrorLength: 300,
} as const;

/** Thrown by an executor when the whole job must stop (server changed, permission missing, ...). */
export class JobFatalError extends Error {
  readonly fatal = true;
  constructor(message: string) {
    super(message);
    this.name = 'JobFatalError';
  }
}

export function isJobKind(v: unknown): v is JobKind {
  return typeof v === 'string' && (JOB_KINDS as readonly string[]).includes(v);
}

export function isTerminalState(state: JobState): boolean {
  return state === 'done' || state === 'failed' || state === 'cancelled';
}

export function emptyJobStore(): JobStoreState {
  return { jobs: [] };
}

function clip(message: string): string {
  const m = String(message ?? '');
  return m.length > JOB_STORE_LIMITS.maxErrorLength ? `${m.slice(0, JOB_STORE_LIMITS.maxErrorLength - 1)}…` : m;
}

const STATES: readonly JobState[] = ['queued', 'running', 'done', 'failed', 'cancelled'];
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function normalizeJob(raw: unknown): JobRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<JobRecord>;
  if (typeof r.id !== 'string' || !r.id || !isJobKind(r.kind)) return null;
  if (!STATES.includes(r.state as JobState)) return null;
  const items = Array.isArray(r.items) ? r.items.filter((x): x is string => typeof x === 'string') : [];
  const stats: Record<string, number> = {};
  if (r.stats && typeof r.stats === 'object') {
    for (const [k, v] of Object.entries(r.stats)) if (typeof v === 'number' && Number.isFinite(v)) stats[k] = v;
  }
  return {
    id: r.id,
    kind: r.kind,
    state: r.state as JobState,
    params: r.params && typeof r.params === 'object' ? { ...r.params } : {},
    items,
    total: items.length,
    cursor: Math.min(Math.max(0, Math.floor(num(r.cursor))), items.length),
    done: num(r.done),
    failedCount: num(r.failedCount),
    failedItems: Array.isArray(r.failedItems)
      ? r.failedItems
          .filter((f) => f && typeof f.id === 'string')
          .map((f) => ({ id: f.id, error: clip(f.error) }))
          .slice(0, JOB_STORE_LIMITS.maxFailedItems)
      : [],
    stats,
    startedAt: num(r.startedAt),
    updatedAt: num(r.updatedAt),
    ...(typeof r.finishedAt === 'number' ? { finishedAt: r.finishedAt } : {}),
    ...(typeof r.error === 'string' ? { error: r.error } : {}),
    ...(typeof r.origin === 'string' ? { origin: r.origin } : {}),
    resumes: num(r.resumes),
    stalledResumes: num(r.stalledResumes),
    ...(typeof r.lastResumeCursor === 'number' ? { lastResumeCursor: r.lastResumeCursor } : {}),
    consecutiveFailedBatches: num(r.consecutiveFailedBatches),
  };
}

export function normalizeJobStore(raw: unknown): JobStoreState {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as JobStoreState).jobs)) return emptyJobStore();
  const seen = new Set<string>();
  const jobs: JobRecord[] = [];
  for (const j of (raw as JobStoreState).jobs) {
    const job = normalizeJob(j);
    if (!job || seen.has(job.id)) continue;
    seen.add(job.id);
    jobs.push(job);
  }
  return { jobs };
}

export function toJobView(job: JobRecord): JobView {
  const { items: _items, ...view } = job;
  void _items;
  return structuredCloneSafe(view);
}

function structuredCloneSafe<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export function findJob(state: JobStoreState, id: string): JobRecord | undefined {
  return state.jobs.find((j) => j.id === id);
}

export function activeJobOfKind(state: JobStoreState, kind: JobKind): JobRecord | undefined {
  return state.jobs.find((j) => j.kind === kind && !isTerminalState(j.state));
}

function replaceJob(state: JobStoreState, job: JobRecord): JobStoreState {
  return { jobs: state.jobs.map((j) => (j.id === job.id ? job : j)) };
}

/** Drops the oldest finished jobs beyond the cap. Unfinished jobs are never dropped. */
export function pruneFinished(state: JobStoreState, maxFinished: number = JOB_STORE_LIMITS.maxFinished): JobStoreState {
  const finished = state.jobs.filter((j) => isTerminalState(j.state));
  if (finished.length <= maxFinished) return state;
  const drop = new Set(
    [...finished]
      .sort((a, b) => (a.finishedAt ?? a.updatedAt) - (b.finishedAt ?? b.updatedAt))
      .slice(0, finished.length - maxFinished)
      .map((j) => j.id)
  );
  return { jobs: state.jobs.filter((j) => !drop.has(j.id)) };
}

export interface StartJobInput {
  id: string;
  kind: JobKind;
  items: string[];
  params?: Record<string, unknown>;
  origin?: string;
  now: number;
}

export type StartJobResult =
  | { ok: true; state: JobStoreState; job: JobRecord }
  | { ok: false; state: JobStoreState; error: 'already-running'; existing: JobRecord };

/** Adds a queued job, unless a job of the same kind is still queued or running. */
export function startJob(state: JobStoreState, input: StartJobInput): StartJobResult {
  const existing = activeJobOfKind(state, input.kind);
  if (existing) return { ok: false, state, error: 'already-running', existing };
  const items = [...input.items];
  const job: JobRecord = {
    id: input.id,
    kind: input.kind,
    state: 'queued',
    params: { ...(input.params ?? {}) },
    items,
    total: items.length,
    cursor: 0,
    done: 0,
    failedCount: 0,
    failedItems: [],
    stats: {},
    startedAt: input.now,
    updatedAt: input.now,
    ...(input.origin ? { origin: input.origin } : {}),
    resumes: 0,
    stalledResumes: 0,
    consecutiveFailedBatches: 0,
  };
  return { ok: true, state: pruneFinished({ jobs: [...state.jobs, job] }), job };
}

/** queued -> running. No-op for any other state. */
export function markRunning(state: JobStoreState, id: string, now: number): JobStoreState {
  const job = findJob(state, id);
  if (!job || job.state !== 'queued') return state;
  return replaceJob(state, { ...job, state: 'running', updatedAt: now });
}

export interface ProgressInput {
  /** Items consumed by this batch (the cursor advances by this much). */
  count: number;
  failed?: JobFailedItem[];
  stats?: Record<string, number>;
  now: number;
}

/**
 * Advances the cursor after a batch. Ignored unless the job is queued/running (a cancel that
 * landed while the batch ran wins). Fails the job after too many all-failed batches in a row.
 */
export function advanceJob(state: JobStoreState, id: string, input: ProgressInput): JobStoreState {
  const job = findJob(state, id);
  if (!job || isTerminalState(job.state)) return state;
  const count = Math.max(0, Math.min(Math.floor(input.count), job.total - job.cursor));
  const failed = (input.failed ?? []).slice(0, count);
  const stats = { ...job.stats };
  for (const [k, v] of Object.entries(input.stats ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) stats[k] = (stats[k] ?? 0) + v;
  }
  const allFailed = count > 0 && failed.length >= count;
  const consecutiveFailedBatches = allFailed ? job.consecutiveFailedBatches + 1 : 0;
  const failedItems = [...job.failedItems, ...failed.map((f) => ({ id: f.id, error: clip(f.error) }))].slice(
    0,
    JOB_STORE_LIMITS.maxFailedItems
  );
  let next: JobRecord = {
    ...job,
    state: 'running',
    cursor: job.cursor + count,
    done: job.done + (count - failed.length),
    failedCount: job.failedCount + failed.length,
    failedItems,
    stats,
    updatedAt: input.now,
    consecutiveFailedBatches,
  };
  if (consecutiveFailedBatches >= JOB_STORE_LIMITS.maxConsecutiveFailedBatches) {
    next = {
      ...next,
      state: 'failed',
      finishedAt: input.now,
      error: clip(`Stopped after ${consecutiveFailedBatches} failed batches in a row: ${failed[failed.length - 1]?.error ?? 'unknown error'}`),
    };
  }
  return pruneFinished(replaceJob(state, next));
}

/** Merges counters without moving the cursor (used by the final step of a job). */
export function addJobStats(state: JobStoreState, id: string, stats: Record<string, number>, now: number): JobStoreState {
  const job = findJob(state, id);
  if (!job || isTerminalState(job.state)) return state;
  const merged = { ...job.stats };
  for (const [k, v] of Object.entries(stats)) {
    if (typeof v === 'number' && Number.isFinite(v)) merged[k] = (merged[k] ?? 0) + v;
  }
  return replaceJob(state, { ...job, stats: merged, updatedAt: now });
}

function terminate(state: JobStoreState, id: string, to: JobState, now: number, error?: string): JobStoreState {
  const job = findJob(state, id);
  if (!job || isTerminalState(job.state)) return state;
  const next: JobRecord = { ...job, state: to, updatedAt: now, finishedAt: now };
  if (error !== undefined) next.error = clip(error);
  return pruneFinished(replaceJob(state, next));
}

export function finishJob(state: JobStoreState, id: string, now: number): JobStoreState {
  return terminate(state, id, 'done', now);
}

export function failJob(state: JobStoreState, id: string, error: string, now: number): JobStoreState {
  return terminate(state, id, 'failed', now, error);
}

/** Cancels a queued/running job. `cancelled` is false when the job is unknown or already finished. */
export function cancelJobRecord(
  state: JobStoreState,
  id: string,
  now: number
): { state: JobStoreState; found: boolean; cancelled: boolean } {
  const job = findJob(state, id);
  if (!job) return { state, found: false, cancelled: false };
  if (isTerminalState(job.state)) return { state, found: true, cancelled: false };
  return { state: terminate(state, id, 'cancelled', now, 'Cancelled by user.'), found: true, cancelled: true };
}

/**
 * Picks the unfinished jobs to drive again, skipping the ones already driven (`liveIds`). Each
 * keeps its cursor. Running jobs count a resume; one that restarts at the same cursor
 * `maxStalledResumes` times is failed instead. A second unfinished job of a kind (only possible
 * with hand-edited storage) is failed so that kind never runs twice.
 */
export function resumeJobs(
  state: JobStoreState,
  liveIds: ReadonlySet<string>,
  now: number
): { state: JobStoreState; resumable: JobRecord[] } {
  let next = state;
  const resumable: JobRecord[] = [];
  const kindTaken = new Set<JobKind>();
  for (const j of state.jobs) if (liveIds.has(j.id) && !isTerminalState(j.state)) kindTaken.add(j.kind);
  for (const original of state.jobs) {
    if (isTerminalState(original.state) || liveIds.has(original.id)) continue;
    if (kindTaken.has(original.kind)) {
      next = failJob(next, original.id, 'Another job of this kind is already running.', now);
      continue;
    }
    kindTaken.add(original.kind);
    let job = findJob(next, original.id)!;
    if (job.state === 'running') {
      const stalled = job.lastResumeCursor === job.cursor ? job.stalledResumes + 1 : 0;
      job = { ...job, resumes: job.resumes + 1, stalledResumes: stalled, lastResumeCursor: job.cursor, updatedAt: now };
      next = replaceJob(next, job);
      if (stalled >= JOB_STORE_LIMITS.maxStalledResumes) {
        next = failJob(next, job.id, `Stopped: the extension restarted ${stalled + 1} times at item ${job.cursor + 1} of ${job.total}.`, now);
        continue;
      }
    }
    resumable.push(findJob(next, job.id)!);
  }
  return { state: pruneFinished(next), resumable };
}
