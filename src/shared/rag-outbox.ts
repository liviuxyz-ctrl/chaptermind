/**
 * Persisted outbox for RAG index work (review R-1, architecture change 2, roadmap #17).
 *
 * One record per videoId, last write wins ('index' or 'delete'). Records live in
 * chrome.storage.local (through the injected `read`/`write`), so a suspended service worker loses
 * nothing: a record is removed only after the Worker acknowledged the operation, or when it is
 * given up (attempt cap) or evicted (size cap). Pure logic; storage and clock are injected.
 */

export type OutboxOp = 'index' | 'delete';

export interface OutboxRecord {
  videoId: string;
  op: OutboxOp;
  /** Changes on every enqueue; an ack/fail for an older rev never touches a newer record. */
  rev: string;
  enqueuedAt: number;
  /** Failed attempts so far (blocked runs — RAG off / no permission — are not counted). */
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
}

export type OutboxBlockedReason = 'rag-off' | 'permission';

export interface OutboxState {
  records: Record<string, OutboxRecord>;
  lastError: { message: string; videoId?: string; at: number } | null;
  lastSuccessAt: number | null;
  blocked: OutboxBlockedReason | null;
}

export interface RagOutboxStatus {
  pending: number;
  /** Earliest time a pending record is due (null when empty). */
  nextAttemptAt: number | null;
  lastError: { message: string; videoId?: string; at: number } | null;
  lastSuccessAt: number | null;
  /** Why the queue is not being drained right now, if it is not. */
  blocked: OutboxBlockedReason | null;
}

export interface RagOutboxOptions {
  read(): Promise<unknown>;
  write(state: OutboxState): Promise<void>;
  now?: () => number;
  /** Size cap (records). Oldest 'index' records are evicted first, then oldest 'delete'. */
  maxRecords?: number;
  /** A record is dropped after this many failed attempts. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export const OUTBOX_DEFAULTS = {
  maxRecords: 2000,
  maxAttempts: 10,
  baseDelayMs: 30_000,
  maxDelayMs: 60 * 60_000,
} as const;

export function emptyOutboxState(): OutboxState {
  return { records: {}, lastError: null, lastSuccessAt: null, blocked: null };
}

function normalizeState(raw: unknown): OutboxState {
  const base = emptyOutboxState();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Partial<OutboxState>;
  const records: Record<string, OutboxRecord> = {};
  if (r.records && typeof r.records === 'object') {
    for (const [id, rec] of Object.entries(r.records)) {
      if (
        rec &&
        typeof rec === 'object' &&
        typeof rec.videoId === 'string' &&
        rec.videoId === id &&
        (rec.op === 'index' || rec.op === 'delete')
      ) {
        records[id] = {
          videoId: id,
          op: rec.op,
          rev: String(rec.rev ?? ''),
          enqueuedAt: Number(rec.enqueuedAt) || 0,
          attempts: Number(rec.attempts) || 0,
          nextAttemptAt: Number(rec.nextAttemptAt) || 0,
          ...(typeof rec.lastError === 'string' ? { lastError: rec.lastError } : {}),
        };
      }
    }
  }
  return {
    records,
    lastError: r.lastError && typeof r.lastError === 'object' ? r.lastError : null,
    lastSuccessAt: typeof r.lastSuccessAt === 'number' ? r.lastSuccessAt : null,
    blocked: r.blocked === 'rag-off' || r.blocked === 'permission' ? r.blocked : null,
  };
}

/** Delay before retry number `attempts` (1-based): base * 2^(attempts-1), capped. */
export function backoffDelayMs(attempts: number, baseDelayMs: number, maxDelayMs: number): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(exp, 30));
}

export function createRagOutbox(options: RagOutboxOptions) {
  const now = options.now ?? (() => Date.now());
  const maxRecords = options.maxRecords ?? OUTBOX_DEFAULTS.maxRecords;
  const maxAttempts = options.maxAttempts ?? OUTBOX_DEFAULTS.maxAttempts;
  const baseDelayMs = options.baseDelayMs ?? OUTBOX_DEFAULTS.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? OUTBOX_DEFAULTS.maxDelayMs;
  let chain: Promise<unknown> = Promise.resolve();
  let revCounter = 0;

  /** Serialised read-modify-write of the persisted state. */
  function mutate<T>(fn: (state: OutboxState) => { changed: boolean; result: T }): Promise<T> {
    const run = chain.then(async () => {
      const state = normalizeState(await options.read());
      const { changed, result } = fn(state);
      if (changed) await options.write(state);
      return result;
    });
    chain = run.catch(() => undefined);
    return run;
  }

  function nextRev(): string {
    revCounter = (revCounter + 1) % 1_000_000;
    return `${now().toString(36)}-${revCounter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function evictOverflow(state: OutboxState): number {
    const ids = Object.keys(state.records);
    const overflow = ids.length - maxRecords;
    if (overflow <= 0) return 0;
    const order = Object.values(state.records).sort((a, b) => {
      if (a.op !== b.op) return a.op === 'index' ? -1 : 1;
      return a.enqueuedAt - b.enqueuedAt;
    });
    for (const rec of order.slice(0, overflow)) delete state.records[rec.videoId];
    state.lastError = {
      message: `Search-index outbox full: dropped ${overflow} oldest pending operation(s).`,
      at: now(),
    };
    return overflow;
  }

  /** Persist index/delete operations (last write per videoId wins). Returns the stored records. */
  function put(items: Array<{ videoId: string; op: OutboxOp }>): Promise<OutboxRecord[]> {
    return mutate((state) => {
      const t = now();
      const stored: OutboxRecord[] = [];
      for (const item of items) {
        if (!item.videoId) continue;
        const rec: OutboxRecord = {
          videoId: item.videoId,
          op: item.op,
          rev: nextRev(),
          enqueuedAt: t,
          attempts: 0,
          nextAttemptAt: t,
        };
        state.records[item.videoId] = rec;
        stored.push(rec);
      }
      evictOverflow(state);
      return { changed: stored.length > 0, result: stored.filter((r) => state.records[r.videoId]?.rev === r.rev) };
    });
  }

  /** The operation for `rev` succeeded (or is moot): drop the record if it was not superseded. */
  function ack(videoId: string, rev: string): Promise<boolean> {
    return mutate((state) => {
      const rec = state.records[videoId];
      const matches = rec?.rev === rev;
      if (matches) delete state.records[videoId];
      state.lastSuccessAt = now();
      state.blocked = null;
      return { changed: true, result: matches };
    });
  }

  /**
   * The operation for `rev` failed: schedule a retry with backoff, or drop it after maxAttempts.
   * Returns 'retry' | 'gave-up' | 'superseded'.
   */
  function fail(videoId: string, rev: string, message: string): Promise<'retry' | 'gave-up' | 'superseded'> {
    return mutate((state) => {
      const t = now();
      const rec = state.records[videoId];
      state.blocked = null;
      if (!rec || rec.rev !== rev) {
        state.lastError = { message, videoId, at: t };
        return { changed: true, result: 'superseded' as const };
      }
      rec.attempts += 1;
      rec.lastError = message;
      if (rec.attempts >= maxAttempts) {
        delete state.records[videoId];
        state.lastError = {
          message: `Gave up on search-index ${rec.op} after ${rec.attempts} attempts: ${message}`,
          videoId,
          at: t,
        };
        return { changed: true, result: 'gave-up' as const };
      }
      rec.nextAttemptAt = t + backoffDelayMs(rec.attempts, baseDelayMs, maxDelayMs);
      state.lastError = { message, videoId, at: t };
      return { changed: true, result: 'retry' as const };
    });
  }

  /** Remember why draining is paused (records stay queued, attempts are not counted). */
  function setBlocked(reason: OutboxBlockedReason | null): Promise<void> {
    return mutate((state) => {
      const changed = state.blocked !== reason;
      state.blocked = reason;
      return { changed, result: undefined };
    });
  }

  /** Records due now (or all with `force`), oldest first. */
  function due(force = false): Promise<OutboxRecord[]> {
    return mutate((state) => {
      const t = now();
      const list = Object.values(state.records)
        .filter((r) => force || r.nextAttemptAt <= t)
        .sort((a, b) => a.enqueuedAt - b.enqueuedAt);
      return { changed: false, result: list };
    });
  }

  /** Make every record due now (manual "retry now"). */
  function makeAllDue(): Promise<number> {
    return mutate((state) => {
      const t = now();
      const recs = Object.values(state.records);
      for (const r of recs) r.nextAttemptAt = t;
      return { changed: recs.length > 0, result: recs.length };
    });
  }

  function status(): Promise<RagOutboxStatus> {
    return mutate((state) => {
      const recs = Object.values(state.records);
      return {
        changed: false,
        result: {
          pending: recs.length,
          nextAttemptAt: recs.length ? Math.min(...recs.map((r) => r.nextAttemptAt)) : null,
          lastError: state.lastError,
          lastSuccessAt: state.lastSuccessAt,
          blocked: recs.length ? state.blocked : null,
        },
      };
    });
  }

  return { put, ack, fail, setBlocked, due, makeAllDue, status };
}

export type RagOutbox = ReturnType<typeof createRagOutbox>;
