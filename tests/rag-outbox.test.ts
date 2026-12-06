import { describe, expect, it } from 'vitest';
import { backoffDelayMs, createRagOutbox, outboxRecordKey, type OutboxState } from '../src/shared/rag-outbox';

const O = 'https://rag.example.workers.dev';
const K = (videoId: string, origin = O) => outboxRecordKey(videoId, origin);

function make(opts: { maxRecords?: number; maxAttempts?: number } = {}) {
  const clock = { t: 1_000 };
  const store: { state?: unknown } = {};
  const outbox = createRagOutbox({
    read: async () => store.state,
    write: async (s) => {
      store.state = structuredClone(s);
    },
    now: () => clock.t,
    baseDelayMs: 1_000,
    maxDelayMs: 8_000,
    ...opts,
  });
  const state = () => store.state as OutboxState;
  return { outbox, clock, store, state };
}

describe('rag outbox (#17)', () => {
  it('backoff doubles per attempt and is capped', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffDelayMs(n, 1_000, 8_000))).toEqual([
      1_000, 2_000, 4_000, 8_000, 8_000, 8_000,
    ]);
  });

  it('fail schedules the next attempt with backoff and reports it in status', async () => {
    const { outbox, clock } = make();
    const [rec] = await outbox.put([{ videoId: 'v', op: 'delete', origin: O }]);
    expect(await outbox.fail('v', rec!.rev, 'HTTP 500')).toBe('retry');
    expect(await outbox.due()).toEqual([]);
    const status = await outbox.status();
    expect(status).toMatchObject({ pending: 1, nextAttemptAt: clock.t + 1_000 });
    expect(status.lastError).toMatchObject({ message: 'HTTP 500', videoId: 'v' });
    clock.t += 1_000;
    expect((await outbox.due()).map((r) => r.videoId)).toEqual(['v']);
  });

  it('drops a record after maxAttempts and says so', async () => {
    const { outbox } = make({ maxAttempts: 3 });
    const [rec] = await outbox.put([{ videoId: 'v', op: 'index', origin: O }]);
    expect(await outbox.fail('v', rec!.rev, 'e1')).toBe('retry');
    expect(await outbox.fail('v', rec!.rev, 'e2')).toBe('retry');
    expect(await outbox.fail('v', rec!.rev, 'e3')).toBe('gave-up');
    const status = await outbox.status();
    expect(status.pending).toBe(0);
    expect(status.lastError?.message).toMatch(/Gave up on search-index index after 3 attempts: e3/);
  });

  it('an ack or fail for a superseded rev never touches the newer record', async () => {
    const { outbox, state } = make();
    const [old] = await outbox.put([{ videoId: 'v', op: 'index', origin: O }]);
    const [newer] = await outbox.put([{ videoId: 'v', op: 'delete', origin: O }]);
    expect(await outbox.ack('v', old!.rev)).toBe(false);
    expect(await outbox.fail('v', old!.rev, 'late')).toBe('superseded');
    expect(state().records[K('v')]).toMatchObject({ op: 'delete', rev: newer!.rev, attempts: 0 });
    expect(await outbox.ack('v', newer!.rev)).toBe(true);
    expect(state().records[K('v')]).toBeUndefined();
  });

  it('caps its size, evicting the oldest index records before deletes', async () => {
    const { outbox, clock, state } = make({ maxRecords: 3 });
    await outbox.put([{ videoId: 'd1', op: 'delete', origin: O }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'i1', op: 'index', origin: O }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'i2', op: 'index', origin: O }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'd2', op: 'delete', origin: O }]);
    expect(Object.keys(state().records).sort()).toEqual([K('d1'), K('d2'), K('i2')]);
    expect(state().lastError?.message).toMatch(/outbox full: dropped 1/);
  });

  it('ignores malformed stored data', async () => {
    const { outbox, store } = make();
    store.state = {
      records: {
        a: { videoId: 'b', op: 'index' },
        c: { videoId: 'c', op: 'zap' },
        ok: { videoId: 'ok', op: 'delete' },
        [K('ok2')]: { videoId: 'ok2', op: 'delete', origin: O },
        wrong: { videoId: 'w', op: 'delete', origin: O },
      },
    };
    expect((await outbox.status()).pending).toBe(2);
    store.state = 'garbage';
    expect((await outbox.status()).pending).toBe(0);
  });

  it('makeAllDue makes backed-off records due now', async () => {
    const { outbox } = make();
    const [rec] = await outbox.put([{ videoId: 'v', op: 'delete', origin: O }]);
    await outbox.fail('v', rec!.rev, 'x');
    expect(await outbox.due()).toHaveLength(0);
    expect(await outbox.makeAllDue()).toBe(1);
    expect(await outbox.due()).toHaveLength(1);
  });

  it('never gives up on a delete: it keeps retrying at the max backoff (review fix 6)', async () => {
    const { outbox, clock, state } = make({ maxAttempts: 3 });
    const [rec] = await outbox.put([{ videoId: 'v', op: 'delete', origin: O }]);
    for (let i = 0; i < 12; i++) expect(await outbox.fail('v', rec!.rev, `e${i}`)).toBe('retry');
    expect(state().records[K('v')]).toMatchObject({ op: 'delete', attempts: 12, nextAttemptAt: clock.t + 8_000 });
  });

  it('when full, evicts only index records and refuses new index records rather than dropping deletes', async () => {
    const { outbox, clock, state } = make({ maxRecords: 2 });
    await outbox.put([{ videoId: 'd1', op: 'delete', origin: O }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'd2', op: 'delete', origin: O }]);
    clock.t += 1;
    expect(await outbox.put([{ videoId: 'i1', op: 'index', origin: O }])).toEqual([]);
    const [d3] = await outbox.put([{ videoId: 'd3', op: 'delete', origin: O }]);
    expect(d3).toMatchObject({ videoId: 'd3', op: 'delete' });
    expect(Object.keys(state().records).sort()).toEqual([K('d1'), K('d2'), K('d3')]);
  });

  it('binds each record to its server and sends it only there', async () => {
    const { outbox, state } = make();
    const NEW = 'https://rag.new.example';
    await outbox.put([{ videoId: 'v', op: 'delete', origin: O }]);
    await outbox.put([{ videoId: 'i', op: 'index', origin: O }]);
    // A save for the same video on the new server does not replace the old server's delete.
    await outbox.put([{ videoId: 'v', op: 'index', origin: NEW }]);
    expect(state().records[K('v')]).toMatchObject({ op: 'delete', origin: O });

    expect(await outbox.useOrigin(NEW)).toBe(1); // the old server's index work is dropped
    expect((await outbox.due(false, NEW)).map((r) => `${r.videoId}@${r.origin}`)).toEqual([`v@${NEW}`]);
    expect(await outbox.status(NEW)).toMatchObject({ pending: 2, waitingForPreviousServer: 1 });
    // Back on the old server, its delete is sent there.
    expect((await outbox.due(false, O)).map((r) => r.videoId)).toEqual(['v']);
    expect((await outbox.due(false, O))[0]).toMatchObject({ op: 'delete', origin: O });
  });

  it('assigns the current origin to records stored before origins existed', async () => {
    const { outbox, store, state } = make();
    store.state = { records: { v: { videoId: 'v', op: 'delete', rev: 'r1', attempts: 2 } } };
    await outbox.useOrigin(O);
    expect(state().records).toEqual({ [K('v')]: expect.objectContaining({ videoId: 'v', origin: O, rev: 'r1' }) });
    // Later, on another server, it waits for this one.
    expect(await outbox.status('https://other.example')).toMatchObject({ waitingForPreviousServer: 1 });
    expect(await outbox.due(false, 'https://other.example')).toEqual([]);
  });
});
