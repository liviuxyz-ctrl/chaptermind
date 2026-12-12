/**
 * Persisted outbox for RAG index work (review R-1, architecture change 2, roadmap #17).
 *
 * One record per (videoId, RAG origin), last write wins ('index' or 'delete'). Records live in
 * chrome.storage.local (through the injected `read`/`write`), so a suspended service worker loses
 * nothing: a record is removed only after the Worker acknowledged the operation. Pure logic;
 * storage and clock are injected.
 *
 * Privacy (review fix 6): each record carries the origin of the RAG server it was enqueued for and
 * is only ever sent there. `delete` records are never dropped automatically: they are retried at
 * the max backoff forever, are never evicted, and when the configured server changed they stay
 * queued (reported as `waitingForPreviousServer`) instead of going to the new server. Only `index`
 * records are given up (attempt cap), evicted (size cap) or dropped when their server is no
 * longer the configured one (indexing is a cache; a delete is the user's request to forget).
 */

export type OutboxOp = 'index' | 'delete';

export interface OutboxRecord {
  videoId: string;
  op: OutboxOp;
  /** Origin of the RAG server this operation is for ('' only for records stored before origins). */
  origin: string;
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
  /** `delete` records for a server other than the configured one (kept, never sent elsewhere). */
  waitingForPreviousServer: number;
}

export interface RagOutboxOptions {
  read(): Promise<unknown>;
  write(state: OutboxState): Promise<void>;
  now?: () => number;
  /** Size cap (records). Only 'index' records are evicted (oldest first); deletes are never dropped. */
  maxRecords?: number;
  /** An 'index' record is dropped after this many failed attempts ('delete' records never are). */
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

/** Storage key of a record: one per video per RAG server. */
export function outboxRecordKey(videoId: string, origin: string): string {
  return `${videoId}@${origin}`;
}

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
      if (!rec || typeof rec !== 'object' || typeof rec.videoId !== 'string') continue;
      if (rec.op !== 'index' && rec.op !== 'delete') continue;
      const origin = typeof rec.origin === 'string' ? rec.origin : '';
      // Records stored before origins were keyed by videoId alone (origin '', adopted later).
      const legacy = id === rec.videoId && !origin;
      if (legacy || id === outboxRecordKey(rec.videoId, origin)) {
        records[outboxRecordKey(rec.videoId, origin)] = {
          videoId: rec.videoId,
          op: rec.op,
          origin,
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

  /**
   * Size cap: evict the oldest 'index' records only. Deletes are never evicted, so a queue full of
   * deletes may exceed the cap; in that case new index records are refused (evicted right away).
   */
  function evictOverflow(state: OutboxState): number {
    const overflow = Object.keys(state.records).length - maxRecords;
    if (overflow <= 0) return 0;
    const victims = Object.entries(state.records)
      .filter(([, r]) => r.op === 'index')
      .sort(([, a], [, b]) => a.enqueuedAt - b.enqueuedAt)
      .slice(0, overflow);
    for (const [key] of victims) delete state.records[key];
    if (victims.length > 0) {
      state.lastError = {
        message: `Search-index outbox full: dropped ${victims.length} oldest pending index operation(s) (deletes are kept).`,
        at: now(),
      };
    }
    return victims.length;
  }

  function findByRev(state: OutboxState, videoId: string, rev: string): [string, OutboxRecord] | null {
    for (const entry of Object.entries(state.records)) {
      if (entry[1].videoId === videoId && entry[1].rev === rev) return entry;
    }
    return null;
  }

  /** Records stored before origins existed belong to the server configured when first seen. */
  function adoptLegacy(state: OutboxState, origin: string): boolean {
    let changed = false;
    for (const [key, rec] of Object.entries(state.records)) {
      if (rec.origin) continue;
      delete state.records[key];
      const next = outboxRecordKey(rec.videoId, origin);
      // A record already queued for this server is newer (last write wins).
      if (!state.records[next]) state.records[next] = { ...rec, origin };
      changed = true;
    }
    return changed;
  }

  /**
   * Persist index/delete operations for the RAG server at `origin` (last write per video and
   * server wins). Returns the stored records (a refused index record is not returned).
   */
  function put(items: Array<{ videoId: string; op: OutboxOp; origin: string }>): Promise<OutboxRecord[]> {
    return mutate((state) => {
      const t = now();
      const stored: OutboxRecord[] = [];
      for (const item of items) {
        if (!item.videoId) continue;
        const origin = item.origin ?? '';
        if (origin) adoptLegacy(state, origin);
        const rec: OutboxRecord = {
          videoId: item.videoId,
          op: item.op,
          origin,
          rev: nextRev(),
          enqueuedAt: t,
          attempts: 0,
          nextAttemptAt: t,
        };
        state.records[outboxRecordKey(item.videoId, origin)] = rec;
        stored.push(rec);
      }
      evictOverflow(state);
      return {
        changed: stored.length > 0,
        result: stored.filter((r) => state.records[outboxRecordKey(r.videoId, r.origin)]?.rev === r.rev),
      };
    });
  }

  /** The operation for `rev` succeeded (or is moot): drop the record if it was not superseded. */
  function ack(videoId: string, rev: string): Promise<boolean> {
    return mutate((state) => {
      const found = findByRev(state, videoId, rev);
      if (found) delete state.records[found[0]];
      state.lastSuccessAt = now();
      state.blocked = null;
      return { changed: true, result: Boolean(found) };
    });
  }

  /**
   * The operation for `rev` failed: schedule a retry with backoff. An 'index' record is dropped
   * after maxAttempts; a 'delete' record is never dropped and keeps retrying at the max backoff.
   * Returns 'retry' | 'gave-up' | 'superseded'.
   */
  function fail(videoId: string, rev: string, message: string): Promise<'retry' | 'gave-up' | 'superseded'> {
    return mutate((state) => {
      const t = now();
      const found = findByRev(state, videoId, rev);
      state.blocked = null;
      if (!found) {
        state.lastError = { message, videoId, at: t };
        return { changed: true, result: 'superseded' as const };
      }
      const [key, rec] = found;
      rec.attempts += 1;
      rec.lastError = message;
      if (rec.op === 'index' && rec.attempts >= maxAttempts) {
        delete state.records[key];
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

  /**
   * The configured RAG server is `origin`: legacy records without an origin are assigned to it,
   * and 'index' records for any other server are dropped (that index is no longer configured).
   * 'delete' records for other servers stay queued. Returns the number of index records dropped.
   */
  function useOrigin(origin: string): Promise<number> {
    return mutate((state) => {
      let changed = adoptLegacy(state, origin);
      let dropped = 0;
      for (const [key, rec] of Object.entries(state.records)) {
        if (rec.op === 'index' && rec.origin !== origin) {
          delete state.records[key];
          dropped += 1;
          changed = true;
        }
      }
      return { changed, result: dropped };
    });
  }

  /** Records for the server at `origin` (undefined = every record; no origin yet = the current server's). */
  function forOrigin(records: OutboxRecord[], origin: string | undefined): OutboxRecord[] {
    return origin === undefined ? records : records.filter((r) => !r.origin || r.origin === origin);
  }

  /** Records due now (or all with `force`), oldest first; with `origin`, only that server's. */
  function due(force = false, origin?: string): Promise<OutboxRecord[]> {
    return mutate((state) => {
      const t = now();
      const list = forOrigin(Object.values(state.records), origin)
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

  /** Queue status; with `origin` (the configured server), deletes for other servers are counted apart. */
  function status(origin?: string, deletesOnly = false): Promise<RagOutboxStatus> {
    return mutate((state) => {
      const recs = Object.values(state.records);
      const sendable = forOrigin(recs, origin).filter((r) => !deletesOnly || r.op === 'delete');
      return {
        changed: false,
        result: {
          pending: recs.length,
          nextAttemptAt: sendable.length ? Math.min(...sendable.map((r) => r.nextAttemptAt)) : null,
          lastError: state.lastError,
          lastSuccessAt: state.lastSuccessAt,
          blocked: recs.length ? state.blocked : null,
          waitingForPreviousServer: recs.filter((r) => r.op === 'delete' && !sendable.includes(r)).length,
        },
      };
    });
  }

  return { put, ack, fail, setBlocked, useOrigin, due, makeAllDue, status };
}

export type RagOutbox = ReturnType<typeof createRagOutbox>;
