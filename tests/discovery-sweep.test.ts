import { describe, expect, it, vi } from 'vitest';
import { comparisonSample } from '../src/shared/discovery/comparison';
import type { InboxSnapshot } from '../src/shared/discovery/inbox';
import type { FeedPage, PageRequest } from '../src/shared/discovery/protocol';
import { runSweep, sweepCaps, type SweepSource } from '../src/shared/discovery/sweep';

const wire = (page: FeedPage) => new TextEncoder().encode(JSON.stringify(page));

// Cursor spy only. C2 owns validation, transaction fencing and retention in the browser.
async function fixture(pageSize = 1) {
  const sample = await comparisonSample(2, 'dev');
  const pages = [sample, ...sample.additionalSources!].map(s => structuredClone(s.page!));
  const requests: PageRequest[] = [];
  const sources = pages.map((page): SweepSource => {
    const { feedId } = page;
    const saved: InboxSnapshot = { enabled: true, importId: 'copy-' + feedId, cursor: 0, generation: 0,
      floor: 1, latestSeq: 0, events: [], page: null, through: null, stagingCursor: null };
    return {
      feedId,
      inbox: {
        async snapshot() { return structuredClone(saved); },
        async pull(read, options) {
          expect(options?.maxPages).toBe(1);
          const request: PageRequest = { feedId, limit: options!.limit! };
          if (!saved.page) request.bootstrap = true;
          else {
            request.after = saved.cursor;
            request.generation = saved.generation;
            if (saved.through !== null) request.through = saved.through;
          }
          requests.push(request);
          const result = await read(request);
          if (result.feedId !== feedId) throw new Error('Rejected by C2');
          saved.page = result;
          saved.cursor = result.next;
          saved.generation = result.generation;
          saved.latestSeq = result.latestSeq;
          saved.through = result.hasMore ? result.highWater : null;
          return structuredClone(saved);
        },
      },
      async read({ after = 0, through, limit }, maxBytes) {
        const highWater = through ?? page.latestSeq;
        const next = Math.min(highWater, after + Math.min(limit, pageSize));
        const body = wire({ ...page, after, next, highWater, items: page.items.slice(after, next), hasMore: next < highWater });
        return body.length <= maxBytes ? body : null;
      },
    };
  });
  return { sources, requests, pages };
}

describe('CM-111 cross-source import wake', () => {
  it('rotates one installation budget and resumes pinned cursors after a wake', async () => {
    const { sources, requests } = await fixture();
    const first = await runSweep(sources);
    expect(requests.map(r => r.feedId)).toEqual(['bench', 'lab', 'rel', 'bench']);
    expect(first).toMatchObject({ nextFeedId: 'lab', stop: 'pages', used: { pages: 4, items: 4 } });
    expect(first.progress.map(r => r.backlog)).toEqual([2, 3, 5]);
    const second = await runSweep(sources, { nextFeedId: first.nextFeedId });
    expect(requests.slice(4).map(r => [r.feedId, r.after, r.through])).toEqual([
      ['lab', 1, 4], ['rel', 1, 6], ['bench', 2, 4], ['lab', 2, 4],
    ]);
    expect(second.nextFeedId).toBe('rel');
    const third = await runSweep(sources, { nextFeedId: second.nextFeedId });
    const final = await runSweep(sources, { nextFeedId: third.nextFeedId });
    expect(final.stop).toBe('complete');
    expect(final.progress.map(r => r.cutoff?.cursor)).toEqual([4, 4, 6]);
    expect(final.progress.every(r => r.state === 'caught-up')).toBe(true);
  });

  it('limits the final request and remembers prior coverage for deferred sources', async () => {
    const { sources, requests } = await fixture(50);
    const first = await runSweep(sources, { limits: { items: 5 } });
    expect(requests.map(r => r.limit)).toEqual([5, 1]);
    expect(first).toMatchObject({ stop: 'items', nextFeedId: 'rel', used: { items: 5 } });
    expect(first.progress[2]).toMatchObject({ state: 'deferred', cutoff: null, backlog: null });
    const next = await runSweep(sources, { nextFeedId: first.nextFeedId, limits: { pages: 1 } });
    expect(next.progress[1]).toMatchObject({ state: 'deferred', attempts: 0, backlog: 3,
      cutoff: { generation: 7, importId: 'copy-lab', cursor: 1, floor: 1, through: 4 } });
    expect(requests[2]?.limit).toBe(50);
  });

  it('stops at 200 transitions across all sources even with three deep histories', async () => {
    const { sources, pages, requests } = await fixture(50);
    for (const page of pages) {
      // Repeated transitions keep the two original video identities.
      const original = page.items;
      page.items = Array.from({ length: 150 }, (_, i) => ({ ...original[i % original.length]!, seq: i + 1 }));
      page.latestSeq = 150;
    }
    const result = await runSweep(sources);
    expect(result.used).toMatchObject({ items: 200, pages: 4 });
    expect(requests.map(r => r.limit)).toEqual([50, 50, 50, 50]);
    expect(result.progress.map(r => r.backlog)).toEqual([50, 100, 100]);
  });

  it('reports newer commits at a pinned bound without opening a second sweep', async () => {
    const { sources, pages, requests } = await fixture(2);
    const rel = [sources[2]!];
    pages[2]!.latestSeq = 4;
    await runSweep(rel, { limits: { pages: 1 } });
    pages[2]!.latestSeq = 6;
    const result = await runSweep(rel);
    expect(result.progress[0]).toMatchObject({ state: 'backlog', backlog: 2, cutoff: { cursor: 4, through: null } });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.through).toBe(4);
    expect((await runSweep(rel)).progress[0]!.backlog).toBe(0);
    expect(requests[2]!.through).toBeUndefined();
  });

  it.each([[403, 'denied'], [410, 'gap'], [409, 'gap'], [503, 'delayed'], [500, 'failed']] as const)(
    'isolates a %i response and preserves earlier commits', async (status, state) => {
      const { sources } = await fixture(2);
      const read = sources[0]!.read;
      const retryAt = '2026-12-12T08:00:00.000Z';
      sources[0]!.read = async (...args) => {
        if (args[0].after) throw { status, retryAt };
        return read(...args);
      };
      const result = await runSweep(sources);
      expect(result.used.pages).toBe(4);
      expect(result.progress[0]).toMatchObject({ state, cutoff: { cursor: 2, through: 4 }, backlog: 2,
        retryAt: status === 503 ? retryAt : null });
      expect(result.progress.slice(1).map(r => r.cutoff?.cursor)).toEqual([2, 2]);
    });

  it('reports a caught-up cursor independently of a failed poll and missed slots', async () => {
    const { sources, pages } = await fixture(50);
    const lastSuccessAt = '2026-12-10T00:00:00.000Z';
    Object.assign(pages[1]!, { lastOutcome: 'failed', lastSuccessAt, missedSlots: 2 });
    const result = await runSweep(sources);
    expect(result.progress[1]).toMatchObject({ state: 'caught-up', backlog: 0,
      health: { lastSuccessAt, lastOutcome: 'failed', missedSlots: 2 } });
  });

  it('charges failed validation and still reaches the final feed', async () => {
    const { sources, pages } = await fixture(50);
    const bad = wire({ ...pages[1]!, feedId: 'foreign' });
    sources[1]!.read = async () => bad;
    const result = await runSweep(sources);
    expect(result.progress.map(r => r.state)).toEqual(['caught-up', 'failed', 'caught-up']);
    expect(result.used.items).toBe(14);
    expect(result.used.bytes).toBe(wire(pages[0]!).length + bad.length + wire(pages[2]!).length);
  });

  it('applies one UTF-8 envelope allowance and gives a partially funded turn first chance next time', async () => {
    const { sources, pages } = await fixture(50);
    const bytes = wire(pages[0]!).length + 1;
    const first = await runSweep(sources, { limits: { bytes } });
    expect(first).toMatchObject({ stop: 'bytes', nextFeedId: 'lab', used: { pages: 2, bytes: bytes - 1 } });
    expect(first.progress[1]).toMatchObject({ state: 'oversize', cutoff: null });
    const second = await runSweep(sources, { nextFeedId: first.nextFeedId, limits: { bytes: 1 } });
    expect(second).toMatchObject({ nextFeedId: 'rel', used: { pages: 1, bytes: 0 } });
  });

  it('rejects an oversized body whole even when the reader ignores its allowance', async () => {
    const { sources } = await fixture();
    sources[0]!.read = async () => new Uint8Array(12);
    const result = await runSweep(sources, { limits: { bytes: 11 } });
    expect(result.progress[0]).toMatchObject({ state: 'oversize', cutoff: null });
    expect(result.stop).toBe('bytes');
  });

  it('counts malformed bytes and never admits an over-limit page', async () => {
    const { sources, pages } = await fixture();
    sources[0]!.read = async () => new Uint8Array([255]);
    sources[1]!.read = async () => wire(pages[1]!);
    const result = await runSweep(sources, { limits: { items: 1 } });
    expect(result.progress.map(r => r.state)).toEqual(['failed', 'failed', 'backlog']);
    expect(result.used.items).toBe(1);
    expect(result.used.bytes).toBeGreaterThan(wire(pages[1]!).length);
  });

  it('rejects a late body before C2 even if the global clock expires during a later turn', async () => {
    const { sources, requests } = await fixture();
    let time = 0;
    for (const source of sources) {
      const read = source.read;
      source.read = async (...args) => { time += 6; return read(...args); };
    }
    const result = await runSweep(sources, { limits: { ms: 10 }, now: () => time });
    expect(result).toMatchObject({ stop: 'ms', nextFeedId: 'rel' });
    expect(requests).toHaveLength(2);
    expect(result.progress[0]!.cutoff?.cursor).toBe(1);
    expect(result.progress[1]).toMatchObject({ state: 'timeout', cutoff: null });
  });

  it('rejects a valid page resolved synchronously by the abort listener', async () => {
    const { sources, pages } = await fixture();
    vi.useFakeTimers();
    try {
      const body = wire(pages[0]!);
      const onAbort = vi.fn();
      sources[0]!.read = (_request, _max, signal) => new Promise(resolve => {
        signal.addEventListener('abort', () => { onAbort(); resolve(body); }, { once: true });
      });
      // The alarm may fire before a coarse monotonic clock observes the deadline.
      const result = runSweep(sources, { limits: { ms: 8 }, now: () => 0 });
      await vi.advanceTimersByTimeAsync(8);
      const report = await result;
      expect(onAbort).toHaveBeenCalledOnce();
      expect((await sources[0]!.inbox.snapshot()).cursor).toBe(0);
      expect(report).toMatchObject({ stop: 'ms', nextFeedId: 'lab', used: { pages: 1, bytes: 0, items: 0 } });
      expect(report.progress[0]).toMatchObject({ state: 'timeout', cutoff: null });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('aborts a hung read and fences a reply that arrives after the wake', async () => {
    const { sources, pages } = await fixture();
    vi.useFakeTimers();
    try {
      let finish!: (body: Uint8Array) => void;
      const pending = new Promise<Uint8Array>(resolve => { finish = resolve; });
      let signal: AbortSignal | undefined;
      sources[0]!.read = (_request, _max, s) => { signal = s; return pending; };
      const result = runSweep(sources);
      await vi.advanceTimersByTimeAsync(sweepCaps.ms);
      expect(await result).toMatchObject({ stop: 'ms', nextFeedId: 'lab' });
      expect(signal?.aborted).toBe(true);
      finish(wire(pages[0]!));
      expect((await sources[0]!.inbox.snapshot()).cursor).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('rejects duplicate or unknown feeds and attempts to multiply limits before reading', async () => {
    const { sources, requests } = await fixture();
    await expect(runSweep([...sources, sources[0]!])).rejects.toThrow();
    await expect(runSweep([sources[0]!, sources[0]!])).rejects.toThrow();
    await expect(runSweep(sources, { nextFeedId: 'unknown' })).rejects.toThrow();
    for (const [key, cap] of Object.entries(sweepCaps)) {
      for (const n of [NaN, 0, 0.1, cap + 1]) await expect(runSweep(sources, { limits: { [key]: n } })).rejects.toThrow();
    }
    expect(requests).toHaveLength(0);
  });
});
