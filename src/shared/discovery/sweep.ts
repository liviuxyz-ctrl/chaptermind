import type { DiscoveryInbox, InboxSnapshot } from './inbox';
import type { FeedPage, PageRequest } from './protocol';

export const sweepCaps = Object.freeze({ pages: 4, items: 200, bytes: 1_048_576, ms: 10_000 });
type Limits = { [K in keyof typeof sweepCaps]: number };

export interface SweepSource {
  feedId: string;
  inbox: Pick<DiscoveryInbox, 'pull' | 'snapshot'>;
  /** Return null without delivering a body when it would exceed the remaining allowance. */
  read(request: PageRequest, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null>;
}

interface Options {
  nextFeedId?: string;
  limits?: Partial<Limits>;
  now?: () => number;
}

type State = 'deferred' | 'caught-up' | 'backlog' | 'failed' | 'denied' | 'delayed' | 'gap' | 'inactive' | 'oversize' | 'timeout';
interface Progress {
  feedId: string;
  state: State;
  retryAt: string | null;
  health: Pick<FeedPage, 'lastSuccessAt' | 'lastOutcome' | 'historyGap' | 'retryAt' | 'missedSlots' | 'nextDueAt'> | null;
  attempts: number;
  cutoff: Pick<InboxSnapshot, 'generation' | 'importId' | 'floor' | 'cursor' | 'through' | 'latestSeq'> | null;
  /** Last known outstanding transitions. A failed read cannot establish current coverage. */
  backlog: number | null;
}

function record(row: Progress, snapshot: InboxSnapshot) {
  const { page, generation, importId, floor, cursor, through, latestSeq } = snapshot;
  if (page && page.feedId !== row.feedId) throw new Error('Inbox mismatch');
  if (page) {
    row.cutoff = { generation, importId, floor, cursor, through, latestSeq };
    row.backlog = latestSeq - cursor;
    const { lastSuccessAt, lastOutcome, historyGap, retryAt, missedSlots, nextDueAt } = page;
    row.health = { lastSuccessAt, lastOutcome, historyGap, retryAt, missedSlots, nextDueAt };
  }
  if (!snapshot.enabled || snapshot.stagingCursor !== null) row.state = 'inactive';
}

function validId(id: string) {
  return typeof id === 'string' && id.length > 0 && !/[\p{Cc}\uD800-\uDFFF]/u.test(id) &&
    new TextEncoder().encode(id).length <= 128;
}

/**
 * One explicit installation wake. The caller supplies approved ports in a stable
 * order and retains nextFeedId. Only the inbox owns durable cursors and through.
 */
export async function runSweep(sources: readonly SweepSource[], options: Options = {}) {
  const limits: Limits = { ...sweepCaps, ...options.limits };
  for (const key of Object.keys(sweepCaps) as (keyof Limits)[]) {
    const n = limits[key];
    if (!Number.isSafeInteger(n) || n <= 0 || n > sweepCaps[key]) throw new RangeError('Invalid sweep allowance');
  }
  const feeds = sources.map(s => ({ feedId: s.feedId, inbox: s.inbox, read: s.read.bind(s) }));
  if (!feeds.length || feeds.length > 3 || !feeds.every(s => validId(s.feedId)) ||
      new Set(feeds.map(s => s.feedId)).size !== feeds.length) throw new RangeError('Invalid approved feeds');
  let turn = options.nextFeedId === undefined ? 0 : feeds.findIndex(s => s.feedId === options.nextFeedId);
  if (turn < 0) throw new RangeError('Unknown continuation');
  const progress: Progress[] = feeds.map(({ feedId }) =>
    ({ feedId, state: 'deferred', health: null, retryAt: null, attempts: 0, cutoff: null, backlog: null }));
  const pending = new Set(feeds.map(s => s.feedId));
  const now = options.now ?? (() => performance.now());
  const start = now();
  let elapsed = 0;
  function remaining() {
    const ms = now() - start;
    elapsed = Number.isFinite(ms) && ms >= elapsed ? ms : Infinity;
    return limits.ms - elapsed;
  }
  let pages = 0, items = 0, bytes = 0;
  let stop: keyof Limits | 'complete' = 'complete';
  while (pending.size) {
    if (remaining() <= 0) { stop = 'ms'; break; }
    if (bytes >= limits.bytes) { stop = 'bytes'; break; }
    if (items >= limits.items) { stop = 'items'; break; }
    if (pages >= limits.pages) { stop = 'pages'; break; }
    const index = turn;
    turn = (turn + 1) % feeds.length;
    const source = feeds[index]!;
    if (!pending.delete(source.feedId)) continue;
    const row = progress[index]!;
    const limit = Math.min(50, limits.items - items);
    row.attempts++;
    pages++; // A transport failure or rejected page still costs a turn.
    const controller = new AbortController();
    let timedOut = false, tooLarge = false, requested = false;
    try {
      const snapshot = await source.inbox.pull(async request => {
        if (requested || request.feedId !== row.feedId || request.limit !== limit) throw new Error('Unexpected request');
        requested = true;
        const ms = remaining();
        if (ms <= 0) { timedOut = true; throw new Error('Deadline'); }
        const available = limits.bytes - bytes;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const alarm = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              // Abort listeners can synchronously resolve the reader.
              reject(new Error('Deadline'));
              controller.abort();
            }, ms);
          });
          const body = await Promise.race([source.read(request, available, controller.signal), alarm]);
          if (timedOut) throw new Error('Deadline');
          if (body === null || body.byteLength > available) {
            tooLarge = true;
            throw new Error('Body exceeds allowance');
          }
          bytes += body.byteLength;
          const page: FeedPage = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
          if (!Array.isArray(page?.items) || page.items.length > limit) throw new Error('Invalid item count');
          items += page.items.length;
          if (remaining() <= 0) { timedOut = true; throw new Error('Deadline'); }
          return page; // C2 validates the envelope, digests and subscription fence before commit.
        } finally { clearTimeout(timer); }
      }, { maxPages: 1, limit });
      row.state = snapshot.latestSeq > snapshot.cursor ? 'backlog' : 'caught-up';
      record(row, snapshot);
      // A newer latestSeq outside the pinned sweep waits for the next wake.
      if (row.state === 'backlog' && snapshot.through !== null) pending.add(row.feedId);
    } catch (error) {
      if (timedOut) {
        row.state = 'timeout';
        stop = 'ms';
        break;
      }
      const code = error instanceof Object && 'status' in error ? error.status : null;
      if (tooLarge) row.state = 'oversize';
      else if (code === 401 || code === 403) row.state = 'denied';
      else if (code === 409 || code === 410) row.state = 'gap';
      else if (code === 429 || code === 503) {
        row.state = 'delayed';
        if (error instanceof Object && 'retryAt' in error && typeof error.retryAt === 'string' &&
            Number.isFinite(Date.parse(error.retryAt))) row.retryAt = new Date(error.retryAt).toISOString();
      } else row.state = 'failed';
      if (remaining() > 0) {
        try { record(row, await source.inbox.snapshot()); } catch { /* Keep the last known cutoff. */ }
      }
      if (tooLarge) {
        // Retry first with a full allowance only when other pages consumed bytes.
        if (bytes > 0) turn = index;
        stop = 'bytes';
        break;
      }
    }
  }
  // A deferred source may have a dated cutoff from an earlier wake.
  for (const [index, row] of progress.entries()) {
    if (row.attempts || stop === 'ms' || remaining() <= 0) continue;
    try { record(row, await feeds[index]!.inbox.snapshot()); } catch { row.state = 'failed'; }
  }
  remaining();
  return { progress, nextFeedId: feeds[turn]!.feedId, stop,
    used: { pages, items, bytes, ms: Number.isFinite(elapsed) ? elapsed : null } };
}
