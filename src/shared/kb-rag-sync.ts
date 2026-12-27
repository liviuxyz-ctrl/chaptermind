import type { ExtensionSettings, KnowledgeEntry } from './types';
import type { OutboxOp, RagOutbox, RagOutboxStatus } from './rag-outbox';
import { endpointOrigin } from './settings-security';
import { externalEntry, retainSponsorBlockRanges, validSponsorBlockRanges } from './saved-sponsor-ranges';

/**
 * One place where Library writes keep the RAG search index in step (review R-1, R-7, G-13).
 * Every path that changes an entry's indexed content or metadata goes through `saveEntry`,
 * every permanent delete goes through `removeEntry`. RAG work is serialised (so a save followed
 * by a trash never ends with a stale index), never throws, and is a no-op when no RAG endpoint is set.
 *
 * Roadmap #17: each index/delete is first written to a persisted outbox (one record per video,
 * last write wins) and removed only after the Worker acknowledged it. Failed operations are retried
 * with backoff by `drainDue()` (alarm tick, service-worker start, every save). While RAG is turned
 * off or the host permission is missing, records stay queued and are not attempted.
 *
 * Review fix 6: every record carries the origin of the RAG server it was queued for and is sent
 * only there. After the server changes, deletes for the previous server stay queued (reported as
 * `waitingForPreviousServer` in the status) and are sent if that server is configured again.
 */

export type RagSettings = Pick<ExtensionSettings, 'ragEnabled' | 'ragAutoIndex' | 'ragEndpointUrl'>;

/** 'queued' = persisted in the outbox but not attempted now (RAG off / no permission / deferred). */
export type RagSyncOutcome = 'indexed' | 'unchanged' | 'deleted' | 'noop' | 'failed' | 'queued';

export interface KbRagSyncDeps<S extends RagSettings = RagSettings> {
  putEntry(entry: KnowledgeEntry, original?: KnowledgeEntry | null): Promise<void>;
  deleteEntry(videoId: string, original?: KnowledgeEntry): Promise<void>;
  /** Latest stored entry, used when a queued 'index' record is retried. */
  getEntry(videoId: string): Promise<KnowledgeEntry | null>;
  loadSettings(): Promise<S>;
  indexEntry(settings: S, entry: KnowledgeEntry): Promise<{ skipped: boolean; chunkCount: number }>;
  deleteFromIndex(settings: S, videoId: string): Promise<void>;
  log(level: 'success' | 'warn', message: string, videoId?: string): void;
  outbox: RagOutbox;
  /** False when the extension lacks host permission for the RAG origin (records stay queued). */
  hasPermission?(settings: S): Promise<boolean>;
  /** Called after the outbox may have changed, so the caller can (re)schedule a retry tick. */
  onOutboxChange?(): void;
}

export interface KbWriteResult {
  /** Resolves once the RAG index/delete for this write has finished (never rejects). */
  rag: Promise<RagSyncOutcome>;
}

/** Records processed per drain step; the next step is queued behind any new user writes. */
const DRAIN_BATCH = 10;

export function isRagConfigured(settings: RagSettings): boolean {
  return Boolean(settings.ragEnabled && (settings.ragEndpointUrl ?? '').trim());
}

/** An endpoint is set (even if RAG is currently off): index work is worth keeping for later. */
export function hasRagEndpoint(settings: RagSettings): boolean {
  return Boolean((settings.ragEndpointUrl ?? '').trim());
}

/** The origin outbox records for these settings are bound to ('' when no endpoint is set). */
export function ragOrigin(settings: RagSettings): string {
  return endpointOrigin(settings.ragEndpointUrl);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPermissionError(err: unknown): boolean {
  return err instanceof Error && err.name === 'RagPermissionError';
}

export function createKbRagSync<S extends RagSettings>(deps: KbRagSyncDeps<S>) {
  let chain: Promise<unknown> = Promise.resolve();
  /** videoIds whose immediate attempt is queued or running; drainDue leaves them alone. */
  const immediate = new Map<string, number>();
  let drainQueued: Promise<number> | null = null;

  function enqueue<T>(task: () => Promise<T>, fallback: T): Promise<T> {
    const run = chain.then(task, task).catch(() => fallback);
    chain = run;
    return run;
  }

  function changed() {
    try {
      deps.onOutboxChange?.();
    } catch {
      /* scheduling is best effort */
    }
  }

  async function blocked(settings: S): Promise<boolean> {
    if (!isRagConfigured(settings)) {
      await deps.outbox.setBlocked('rag-off');
      return true;
    }
    if (deps.hasPermission && !(await deps.hasPermission(settings))) {
      await deps.outbox.setBlocked('permission');
      return true;
    }
    return false;
  }

  /** Persist the operation in the outbox. Null = nothing to keep in step (no endpoint / auto-index off). */
  async function persist(settings: S, videoId: string, op: OutboxOp): Promise<{ rev: string | null } | null> {
    if (!hasRagEndpoint(settings)) return null;
    if (op === 'index' && !settings.ragAutoIndex) return null;
    try {
      const [rec] = await deps.outbox.put([{ videoId, op, origin: ragOrigin(settings) }]);
      changed();
      if (!rec) {
        // Refused: the outbox is full of pending deletes, which are never dropped to make room.
        deps.log('warn', 'Search-index outbox is full of pending deletes; trying this index update once without retry.', videoId);
        return { rev: null };
      }
      return { rev: rec.rev };
    } catch (err) {
      // Storage trouble must not cost the user the index update: still try once, unpersisted.
      deps.log('warn', `Search-index outbox unavailable (${errMessage(err)}); trying once without retry.`, videoId);
      return { rev: null };
    }
  }

  async function attempt(
    settings: S,
    videoId: string,
    op: OutboxOp,
    rev: string | null,
    snapshot?: KnowledgeEntry
  ): Promise<RagSyncOutcome> {
    try {
      if (await blocked(settings)) return rev ? 'queued' : 'noop';
      let effectiveOp = op;
      let entry: KnowledgeEntry | null = null;
      if (op === 'index') {
        entry = snapshot ?? (await deps.getEntry(videoId));
        if (!entry) {
          // Gone from the Library without a delete record: nothing to index.
          if (rev) await deps.outbox.ack(videoId, rev);
          return 'noop';
        }
        // Trashed entries must never be (re)indexed; make sure they are gone instead.
        if (entry.trashedAt) effectiveOp = 'delete';
        else if (!settings.ragAutoIndex) {
          if (rev) await deps.outbox.ack(videoId, rev);
          return 'noop';
        }
      }
      try {
        if (effectiveOp === 'index' && entry) {
          const res = await deps.indexEntry(settings, externalEntry(entry));
          if (rev) await deps.outbox.ack(videoId, rev);
          if (res.skipped) return 'unchanged';
          deps.log('success', `RAG indexed ${res.chunkCount} chunks`, videoId);
          return 'indexed';
        }
        await deps.deleteFromIndex(settings, videoId);
        if (rev) await deps.outbox.ack(videoId, rev);
        return 'deleted';
      } catch (err) {
        if (isPermissionError(err)) {
          await deps.outbox.setBlocked('permission');
          return rev ? 'queued' : 'failed';
        }
        const verdict = rev ? await deps.outbox.fail(videoId, rev, errMessage(err)) : 'gave-up';
        const suffix = verdict === 'retry' ? ' (queued for retry)' : verdict === 'gave-up' && rev ? ' (gave up)' : '';
        if (effectiveOp === 'index') {
          deps.log('warn', `RAG index skipped: ${errMessage(err)}${suffix}`, videoId);
        } else {
          deps.log('warn', `RAG delete failed (video may still appear in search): ${errMessage(err)}${suffix}`, videoId);
        }
        return 'failed';
      }
    } finally {
      changed();
    }
  }

  /** Persist the op, then attempt it now in the serialised chain (immediate path). */
  async function scheduleNow(
    settings: S,
    videoId: string,
    op: OutboxOp,
    snapshot?: KnowledgeEntry
  ): Promise<RagSyncOutcome> {
    const stored = await persist(settings, videoId, op);
    if (!stored) return 'noop';
    immediate.set(videoId, (immediate.get(videoId) ?? 0) + 1);
    return enqueue(async () => {
      try {
        return await attempt(settings, videoId, op, stored.rev, snapshot);
      } finally {
        const n = (immediate.get(videoId) ?? 1) - 1;
        if (n <= 0) immediate.delete(videoId);
        else immediate.set(videoId, n);
      }
    }, 'failed' as RagSyncOutcome);
  }

  /** Index (or, for trashed entries, delete) an entry that is already persisted. */
  function syncEntry(entry: KnowledgeEntry, settings?: S): Promise<RagSyncOutcome> {
    return (async () => {
      const s = settings ?? (await deps.loadSettings());
      return scheduleNow(s, entry.videoId, entry.trashedAt ? 'delete' : 'index', entry);
    })().catch(() => 'failed' as const);
  }

  /** Persist an entry, then schedule its RAG index update. Storage errors still throw. */
  async function saveEntry(entry: KnowledgeEntry, settings?: S, original?: KnowledgeEntry | null): Promise<KbWriteResult> {
    await deps.putEntry(entry, original);
    return { rag: syncEntry(entry, settings) };
  }

  /** Permanently delete an entry, then schedule its removal from the RAG index. */
  async function removeEntry(videoId: string, settings?: S, original?: KnowledgeEntry): Promise<KbWriteResult> {
    await deps.deleteEntry(videoId, original);
    const rag = (async () => scheduleNow(settings ?? (await deps.loadSettings()), videoId, 'delete'))().catch(
      () => 'failed' as const
    );
    return { rag };
  }

  /**
   * Bulk writes (import, pull): every entry is stored and its op persisted in the outbox before
   * anything is sent, then the outbox is drained. A worker suspended half-way loses nothing.
   */
  async function saveEntries(entries: KnowledgeEntry[], settings?: S): Promise<{ saved: number; queued: number }> {
    // Validate the entire import before its first local write. An old JSON file has no timings.
    for (const entry of entries) {
      if (entry?.sponsorBlockRanges !== undefined && (typeof entry.videoId !== 'string' ||
          !/^[\w-]{11}$/.test(entry.videoId) || !validSponsorBlockRanges(entry.sponsorBlockRanges, entry.durationSec)))
        throw new Error('Invalid saved SponsorBlock times. Check the Library file.');
    }
    const s = settings ?? (await deps.loadSettings());
    let saved = 0;
    let queued = 0;
    for (const entry of entries) {
      if (!entry?.videoId) continue;
      // Re-read just this video. A local edit since the import or pull began must not
      // be replaced with a stale marker snapshot read before the external operation.
      const prior = await deps.getEntry(entry.videoId);
      await deps.putEntry(retainSponsorBlockRanges(entry, prior ?? undefined), prior);
      saved += 1;
      if (await persist(s, entry.videoId, entry.trashedAt ? 'delete' : 'index')) queued += 1;
    }
    void drainDue();
    return { saved, queued };
  }

  /**
   * Retry due outbox records (oldest first), DRAIN_BATCH per step. Safe to call often: concurrent
   * calls share one queued step. Resolves with the number of records attempted in this step.
   */
  function drainDue(): Promise<number> {
    if (drainQueued) return drainQueued;
    const step = enqueue(async () => {
      drainQueued = null;
      const settings = await deps.loadSettings();
      if (!hasRagEndpoint(settings)) return 0;
      if (await blocked(settings)) {
        changed();
        return 0;
      }
      // Only this server's records are sent; index work for a server no longer configured is dropped,
      // deletes for it stay queued.
      const origin = ragOrigin(settings);
      await deps.outbox.useOrigin(origin);
      const due = (await deps.outbox.due(false, origin)).filter((r) => !immediate.has(r.videoId));
      const batch = due.slice(0, DRAIN_BATCH);
      for (const rec of batch) {
        await attempt(settings, rec.videoId, rec.op, rec.rev);
      }
      if (due.length > batch.length) void drainDue();
      return batch.length;
    }, 0);
    drainQueued = step;
    // If the step failed before clearing the flag, do not leave it stuck.
    void step.finally(() => {
      if (drainQueued === step) drainQueued = null;
    });
    return step;
  }

  /** Make every queued record due now and drain ("Retry now"). */
  async function retryNow(): Promise<number> {
    await deps.outbox.makeAllDue();
    return drainDue();
  }

  async function outboxStatus(): Promise<RagOutboxStatus> {
    const settings = await deps.loadSettings();
    return deps.outbox.status(ragOrigin(settings));
  }

  return { syncEntry, saveEntry, removeEntry, saveEntries, drainDue, retryNow, outboxStatus };
}
