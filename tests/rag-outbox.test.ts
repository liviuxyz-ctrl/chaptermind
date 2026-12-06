import { describe, expect, it } from 'vitest';
import { backoffDelayMs, createRagOutbox, type OutboxState } from '../src/shared/rag-outbox';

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
    const [rec] = await outbox.put([{ videoId: 'v', op: 'delete' }]);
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
    const [rec] = await outbox.put([{ videoId: 'v', op: 'index' }]);
    expect(await outbox.fail('v', rec!.rev, 'e1')).toBe('retry');
    expect(await outbox.fail('v', rec!.rev, 'e2')).toBe('retry');
    expect(await outbox.fail('v', rec!.rev, 'e3')).toBe('gave-up');
    const status = await outbox.status();
    expect(status.pending).toBe(0);
    expect(status.lastError?.message).toMatch(/Gave up on search-index index after 3 attempts: e3/);
  });

  it('an ack or fail for a superseded rev never touches the newer record', async () => {
    const { outbox, state } = make();
    const [old] = await outbox.put([{ videoId: 'v', op: 'index' }]);
    const [newer] = await outbox.put([{ videoId: 'v', op: 'delete' }]);
    expect(await outbox.ack('v', old!.rev)).toBe(false);
    expect(await outbox.fail('v', old!.rev, 'late')).toBe('superseded');
    expect(state().records.v).toMatchObject({ op: 'delete', rev: newer!.rev, attempts: 0 });
    expect(await outbox.ack('v', newer!.rev)).toBe(true);
    expect(state().records.v).toBeUndefined();
  });

  it('caps its size, evicting the oldest index records before deletes', async () => {
    const { outbox, clock, state } = make({ maxRecords: 3 });
    await outbox.put([{ videoId: 'd1', op: 'delete' }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'i1', op: 'index' }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'i2', op: 'index' }]);
    clock.t += 1;
    await outbox.put([{ videoId: 'd2', op: 'delete' }]);
    expect(Object.keys(state().records).sort()).toEqual(['d1', 'd2', 'i2']);
    expect(state().lastError?.message).toMatch(/outbox full: dropped 1/);
  });

  it('ignores malformed stored data', async () => {
    const { outbox, store } = make();
    store.state = {
      records: {
        a: { videoId: 'b', op: 'index' },
        c: { videoId: 'c', op: 'zap' },
        ok: { videoId: 'ok', op: 'delete' },
      },
    };
    expect((await outbox.status()).pending).toBe(1);
    store.state = 'garbage';
    expect((await outbox.status()).pending).toBe(0);
  });

  it('makeAllDue makes backed-off records due now', async () => {
    const { outbox } = make();
    const [rec] = await outbox.put([{ videoId: 'v', op: 'delete' }]);
    await outbox.fail('v', rec!.rev, 'x');
    expect(await outbox.due()).toHaveLength(0);
    expect(await outbox.makeAllDue()).toBe(1);
    expect(await outbox.due()).toHaveLength(1);
  });
});
