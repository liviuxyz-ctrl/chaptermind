/** CM-111 offline pilot. Each installation and feed has an isolated IndexedDB database. */
import { revisionOf, type FeedEvent, type FeedPage, type FeedPayload, type PageRequest } from './protocol';

export interface InboxSnapshot {
  cursor: number;
  latestSeq: number;
  floor: number;
  generation: number;
  events: FeedEvent[];
  page: FeedPage | null;
  importId: string;
  through: number | null;
  stagingCursor: number | null;
  enabled: boolean;
}

interface PullOptions {
  limit?: number;
  maxPages?: number;
  resync?: boolean;
  failBeforeCommit?: boolean;
}

interface Copy {
  id: string;
  page: FeedPage | null;
}

interface Subscription {
  version: number;
  enabled: boolean;
  active: Copy;
  staging?: Copy;
}

type Transition = Pick<FeedEvent, 'generation' | 'seq' | 'observedAt' | 'itemId' | 'revision'>;
const stores = ['subscription', 'events', 'payloads', 'current'];
const encoder = new TextEncoder();
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number) => counter(n) && n > 0;
const normalized = (s: string) => typeof s === 'string' && s === s.trim().normalize('NFC') && !/[\r\uD800-\uDFFF]/u.test(s);
// Opaque publisher IDs are byte-sensitive. Normalize display text only.
const identifier = (s: string) => typeof s === 'string' && !!s &&
  !/[\p{Cc}\uD800-\uDFFF]/u.test(s) && encoder.encode(s).length <= 128;
const instant = (s: string) => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const nullableInstant = (s: string | null) => s === null || instant(s);

function requireValid(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(`Invalid discovery ${reason}`);
}

function fixtureUrl(value: string) {
  if (!normalized(value) || encoder.encode(value).length > 2048 || !value.startsWith('https://example.org/')) return false;
  const url = new URL(value);
  return url.origin === 'https://example.org' && !url.username && !url.password && url.href === value;
}

function exactKeys(value: object, fields: string[]) {
  return Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

async function verify(page: FeedPage, request: PageRequest) {
  requireValid(page && exactKeys(page, [
    'schema', 'feedId', 'generation', 'floor', 'after', 'highWater', 'latestSeq', 'items', 'next', 'hasMore',
    'coverageVersion', 'lastAttemptAt', 'lastSuccessAt', 'lastOutcome', 'nextDueAt', 'retryAt', 'missedSlots', 'historyGap',
    ...(Object.hasOwn(page, 'lastMissedAfterSeq') ? ['lastMissedAfterSeq'] : []),
  ]) && page.schema === 'feed-page.v1' && page.feedId === request.feedId &&
    positive(page.generation) && positive(page.floor) && counter(page.after) &&
    counter(page.highWater) && counter(page.latestSeq) && page.latestSeq >= page.highWater &&
    counter(page.next) && page.next <= page.highWater && Array.isArray(page.items) &&
    page.items.length <= request.limit && page.next === page.after + page.items.length &&
    page.hasMore === (page.next < page.highWater) && (!page.hasMore || page.items.length > 0), 'page');
  requireValid(request.bootstrap ? page.after === page.floor - 1 :
    page.after === request.after && page.generation === request.generation, 'cursor or generation');
  requireValid(page.highWater === (request.through ?? page.latestSeq), 'sweep bound');
  const gap = page.historyGap;
  requireValid((gap === null || (Array.isArray(gap) && gap.length === 2 &&
    positive(gap[0]) && counter(gap[1]) && gap[0] <= gap[1] && gap[1] < page.floor)) &&
    (!request.bootstrap || page.floor === 1 || (gap?.[0] === 1 && gap[1] === page.floor - 1)), 'history gap');
  requireValid(counter(page.coverageVersion) && counter(page.missedSlots) &&
    (page.lastMissedAfterSeq === undefined || (counter(page.lastMissedAfterSeq) && page.lastMissedAfterSeq <= page.latestSeq)) &&
    [page.lastAttemptAt, page.lastSuccessAt, page.nextDueAt, page.retryAt].every(nullableInstant) &&
    [null, 'ok', 'unchanged', 'failed'].includes(page.lastOutcome), 'coverage');
  requireValid(page.floor <= page.after + 1, 'retention floor');
  for (const [i, row] of page.items.entries()) {
    requireValid(row && exactKeys(row, [
      'feedId', 'itemId', 'kind', 'title', 'canonicalUrl', 'publishedAt', 'description',
      'publisherId', 'generation', 'seq', 'observedAt', 'revision',
    ]) && row.feedId === page.feedId && row.generation === page.generation &&
      row.seq === page.after + i + 1 && instant(row.observedAt) && nullableInstant(row.publishedAt) &&
      identifier(row.itemId) && identifier(row.publisherId) && normalized(row.title) && !!row.title &&
      [...row.title].length <= 512 && (row.description === null ||
        (normalized(row.description) && [...row.description].length <= 2048)) &&
      ['video', 'release', 'benchmark', 'paper'].includes(row.kind) && fixtureUrl(row.canonicalUrl), 'event');
    requireValid(row.revision === await revisionOf(row), 'revision');
  }
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function copy(): Copy {
  return { id: crypto.randomUUID(), page: null };
}

function importRange(id: string) {
  return IDBKeyRange.bound([id], [id, []]);
}

function discard(tx: IDBTransaction, id: string) {
  tx.objectStore('events').delete(importRange(id));
  tx.objectStore('current').delete(importRange(id));
}

// The synthetic inbox has no pinned evidence. Remove unreferenced payloads after
// a swap, compaction or cancelled import, preserving shared A → B → A content.
async function collectUnused(tx: IDBTransaction) {
  const payloads = tx.objectStore('payloads');
  const [rows, keys] = await Promise.all([
    result(tx.objectStore('events').getAll()) as Promise<Transition[]>,
    result(payloads.getAllKeys()),
  ]);
  const retained = new Set(rows.map((row) => JSON.stringify([row.itemId, row.revision])));
  for (const key of keys) {
    if (!retained.has(JSON.stringify(key))) payloads.delete(key);
  }
}

function mergeHealth(previous: FeedPage | null, page: FeedPage): FeedPage {
  if (!previous || previous.generation !== page.generation) return page;
  const health = previous.coverageVersion > page.coverageVersion ? previous : page;
  return {
    ...page,
    latestSeq: Math.max(previous.latestSeq, page.latestSeq),
    historyGap: page.historyGap ?? previous.historyGap,
    coverageVersion: health.coverageVersion,
    lastAttemptAt: health.lastAttemptAt,
    lastSuccessAt: health.lastSuccessAt,
    lastOutcome: health.lastOutcome,
    nextDueAt: health.nextDueAt,
    retryAt: health.retryAt,
    missedSlots: health.missedSlots,
    lastMissedAfterSeq: health.lastMissedAfterSeq,
  };
}

export class DiscoveryInbox {
  private readonly database: Promise<IDBDatabase>;
  private closed = false;

  constructor(installationId: string, private readonly feedId: string) {
    requireValid(identifier(installationId) && identifier(feedId), 'scope');
    const open = indexedDB.open('cm-discovery-pilot:' + JSON.stringify([installationId, feedId]), 1);
    open.onupgradeneeded = () => {
      for (const store of stores) open.result.createObjectStore(store);
      open.transaction!.objectStore('subscription').add({ version: 1, enabled: true, active: copy() }, 'state');
    };
    this.database = result(open);
  }

  async close() {
    this.closed = true;
    (await this.database).close();
  }

  // The callback may await only requests in this transaction. Resolve after durable commit.
  private async transact<T>(mode: IDBTransactionMode, work: (state: Subscription, tx: IDBTransaction) => T | Promise<T>) {
    const db = await this.database;
    if (this.closed) throw new Error('Inbox closed');
    const tx = db.transaction(stores, mode);
    const complete = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Inbox transaction aborted'));
    });
    try {
      const meta = tx.objectStore('subscription');
      const state: Subscription = await result(meta.get('state'));
      const value = await work(state, tx);
      if (mode === 'readwrite') {
        state.version++;
        meta.put(state, 'state');
      }
      await complete;
      return value;
    } catch (error) {
      try { tx.abort(); } catch { /* Already aborted by IndexedDB. */ }
      await complete.catch(() => {});
      throw error;
    }
  }

  async resetDemo(): Promise<void> {
    await this.transact('readwrite', (state, tx) => {
      for (const name of ['events', 'current', 'payloads']) tx.objectStore(name).clear();
      state.active = copy();
      delete state.staging;
      state.enabled = true;
    });
  }

  async setEnabled(enabled: boolean) {
    await this.transact('readwrite', (state) => { state.enabled = enabled; });
  }

  async cancelResync() {
    await this.transact('readwrite', (state, tx) => {
      if (state.staging) discard(tx, state.staging.id);
      delete state.staging;
      return collectUnused(tx);
    });
  }

  async snapshot(): Promise<InboxSnapshot> {
    return this.transact('readonly', async (state, tx) => {
      const { id, page } = state.active;
      const rows: Transition[] = await result(tx.objectStore('events').getAll(importRange(id)));
      const events = await Promise.all(rows.map(async (row) => {
        const payload: FeedPayload = await result(tx.objectStore('payloads').get([row.itemId, row.revision]));
        return { ...payload, ...row };
      }));
      return {
        events, page, importId: id, cursor: page?.next ?? 0, latestSeq: page?.latestSeq ?? 0,
        floor: page?.floor ?? 1, generation: page?.generation ?? 0, enabled: state.enabled,
        through: page?.hasMore ? page.highWater : null,
        stagingCursor: state.staging ? state.staging.page?.next ?? 0 : null,
      };
    });
  }

  async pull(read: (request: PageRequest) => Promise<FeedPage>, options: PullOptions = {}): Promise<InboxSnapshot> {
    const { limit = 50, maxPages = 4, resync = false, failBeforeCommit = false } = options;
    requireValid(positive(limit) && limit <= 50 && positive(maxPages) && maxPages <= 4, 'page limits');
    let expectedVersion: number | undefined;
    if (resync) {
      expectedVersion = await this.transact('readwrite', (state) => {
        if (!state.enabled) throw new Error('Subscription disabled');
        state.staging ??= copy();
        return state.version + 1;
      });
    }
    for (let i = 0; i < maxPages; i++) {
      const before = await this.transact('readonly', (state) => state);
      if (expectedVersion !== undefined && before.version !== expectedVersion) throw new Error('Stale discovery response');
      if (!before.enabled || !!before.staging !== resync) throw new Error('Inactive import');
      const target = before.staging ?? before.active;
      const last = target.page;
      const request: PageRequest = { feedId: this.feedId, limit };
      if (!last) request.bootstrap = true;
      else {
        request.after = last.next;
        request.generation = last.generation;
        if (last.hasMore) request.through = last.highWater;
      }
      let page: FeedPage;
      try {
        page = structuredClone(await read({ ...request }));
      } catch (error) {
        // A replaced generation or expired cursor cannot resume this staged sweep.
        // Never cancel a later request's staging copy on a delayed error.
        const status = error instanceof Object && 'status' in error ? error.status : null;
        if (resync && (status === 409 || status === 410)) {
          await this.transact('readwrite', (state, tx) => {
            if (state.version !== before.version || state.staging?.id !== target.id) {
              throw new Error('Stale discovery response');
            }
            discard(tx, target.id);
            delete state.staging;
            return collectUnused(tx);
          });
        }
        throw error;
      }
      await verify(page, request);
      const outcome = await this.transact('readwrite', async (state, tx) => {
        const dest = state.staging ?? state.active;
        // Every subscription, cursor and staging change increments this persistent fence.
        if (!state.enabled || state.version !== before.version || dest.id !== target.id ||
            state.active.id !== before.active.id || state.active.page?.next !== before.active.page?.next) {
          throw new Error('Stale discovery response');
        }
        const previous = last ?? state.active.page;
        if (previous) {
          requireValid(page.generation >= previous.generation, 'generation rollback');
          if (page.generation === previous.generation) {
            requireValid(page.floor >= previous.floor && page.highWater >= previous.next, 'retention or cursor rollback');
          }
        }
        if (resync && last && page.floor > last.floor) {
          discard(tx, dest.id);
          delete state.staging;
          await collectUnused(tx);
          return 'restart';
        }
        const events = tx.objectStore('events');
        const current = tx.objectStore('current');
        const compact = last && page.floor > last.floor;
        if (compact) {
          events.delete(IDBKeyRange.bound([dest.id], [dest.id, page.floor], false, true));
          current.delete(importRange(dest.id));
          const retained: Transition[] = await result(events.getAll(importRange(dest.id)));
          for (const row of retained) current.put(row, [dest.id, row.itemId]);
        }
        for (const { generation, seq, observedAt, revision, ...payload } of page.items) {
          const transition: Transition = { generation, seq, observedAt, revision, itemId: payload.itemId };
          tx.objectStore('payloads').put(payload, [payload.itemId, revision]);
          events.add(transition, [dest.id, seq]);
          current.put(transition, [dest.id, payload.itemId]);
        }
        dest.page = mergeHealth(previous, page);
        if (resync && !page.hasMore) {
          discard(tx, state.active.id);
          state.active = dest;
          delete state.staging;
        }
        if (compact || (resync && !page.hasMore)) await collectUnused(tx);
        if (failBeforeCommit) throw new Error('Injected failure before commit');
        return 'ok';
      });
      if (outcome === 'restart') throw new Error('Retention advanced during resync. Start a new bootstrap.');
      if (!page.hasMore) break;
      expectedVersion = before.version + 1;
    }
    return this.snapshot();
  }
}
