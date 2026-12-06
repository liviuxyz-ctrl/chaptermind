/**
 * The persisted job runner (#23) against an in-memory storage that outlives runner instances:
 * creating a second runner on the same storage is how a killed and restarted worker is simulated.
 */
import { describe, expect, it, vi } from 'vitest';
import { createJobRunner, JOBS_ALARM, type JobExecutor } from '../src/background/services/job-runner';
import { JobFatalError, normalizeJobStore, type JobStoreState, type JobView } from '../src/shared/job-store';

function makeStorage() {
  const box: { state?: unknown } = {};
  return {
    box,
    read: async () => (box.state === undefined ? undefined : structuredClone(box.state)),
    write: vi.fn(async (s: JobStoreState) => {
      box.state = structuredClone(s);
    }),
    jobs: () => normalizeJobStore(box.state).jobs,
  };
}

interface Harness {
  processed: string[];
  /** Items whose runBatch never settles (the worker "dies" there). */
  hangOn: Set<string>;
  failOn: Map<string, string>;
  fatalOn: Set<string>;
  finalized: number;
}

function makeExecutor(h: Harness, batchSize = 1): JobExecutor {
  return {
    kind: 'rag-index-all',
    label: 'Search indexing',
    batchSize,
    plan: async (params) => ({
      items: (params.items as string[]) ?? ['a', 'b', 'c', 'd', 'e'],
      origin: 'https://rag.example',
    }),
    runBatch: async ({ items }) => {
      const failed: Array<{ id: string; error: string }> = [];
      let indexed = 0;
      for (const id of items) {
        if (h.hangOn.has(id)) await new Promise(() => {});
        if (h.fatalOn.has(id)) throw new JobFatalError(`fatal at ${id}`);
        h.processed.push(id);
        const err = h.failOn.get(id);
        if (err) failed.push({ id, error: err });
        else indexed += 1;
      }
      return { failed, stats: { indexed } };
    },
    finalize: async () => {
      h.finalized += 1;
      return { stats: { finalized: 1 } };
    },
  };
}

function harness(): Harness {
  return { processed: [], hangOn: new Set(), failOn: new Map(), fatalOn: new Set(), finalized: 0 };
}

let idSeq = 0;
function makeRunner(storage: ReturnType<typeof makeStorage>, executor: JobExecutor, extra: { broadcast?: (j: JobView) => void; alarms?: unknown } = {}) {
  return createJobRunner({
    read: storage.read,
    write: storage.write,
    executors: [executor],
    newId: () => `job-${++idSeq}`,
    broadcast: extra.broadcast,
    alarms: extra.alarms ? () => extra.alarms as never : undefined,
  });
}

describe('job runner (#23)', () => {
  it('runs every item in batches, persisting the cursor after each batch, then finalizes', async () => {
    const storage = makeStorage();
    const h = harness();
    const broadcasts: JobView[] = [];
    const runner = makeRunner(storage, makeExecutor(h, 2), { broadcast: (j) => broadcasts.push(j) });
    const cursors: number[] = [];
    storage.write.mockImplementation(async (s: JobStoreState) => {
      storage.box.state = structuredClone(s);
      cursors.push(s.jobs[0]?.cursor ?? -1);
    });
    const started = await runner.start('rag-index-all');
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const job = await runner.wait(started.jobId);
    expect(job).toMatchObject({ state: 'done', cursor: 5, done: 5, total: 5, stats: { indexed: 5, finalized: 1 } });
    expect(h.processed).toEqual(['a', 'b', 'c', 'd', 'e']);
    // 2 + 2 + 1: the cursor was stored at 2, 4 and 5.
    expect(cursors).toEqual(expect.arrayContaining([2, 4, 5]));
    expect(h.finalized).toBe(1);
    expect(broadcasts.at(-1)).toMatchObject({ id: started.jobId, state: 'done' });
    expect(broadcasts.every((b) => !('items' in b))).toBe(true);
  });

  it('start returns before the job has finished', async () => {
    const storage = makeStorage();
    const h = harness();
    h.hangOn.add('a');
    const runner = makeRunner(storage, makeExecutor(h));
    const started = await runner.start('rag-index-all');
    expect(started.ok && started.job.state).toBe('queued');
    expect(storage.jobs()[0]!.state).not.toBe('done');
  });

  it('never runs two jobs of the same kind at once', async () => {
    const storage = makeStorage();
    const h = harness();
    h.hangOn.add('a');
    const runner = makeRunner(storage, makeExecutor(h));
    const first = await runner.start('rag-index-all');
    const second = await runner.start('rag-index-all');
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: 'Search indexing is already running.' });
    if (!second.ok && first.ok) expect(second.job?.id).toBe(first.jobId);
    expect(storage.jobs()).toHaveLength(1);
  });

  it('records single item failures and keeps going', async () => {
    const storage = makeStorage();
    const h = harness();
    h.failOn.set('b', 'HTTP 500');
    const runner = makeRunner(storage, makeExecutor(h));
    const started = await runner.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    const job = await runner.wait(started.jobId);
    expect(job).toMatchObject({ state: 'done', done: 4, failedCount: 1, failedItems: [{ id: 'b', error: 'HTTP 500' }] });
    expect(h.processed).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('a thrown (non-fatal) batch error marks the batch failed and continues', async () => {
    const storage = makeStorage();
    const h = harness();
    const exec = makeExecutor(h);
    const base = exec.runBatch;
    exec.runBatch = async (ctx) => {
      if (ctx.items.includes('c')) throw new Error('timeout');
      return base(ctx);
    };
    const runner = makeRunner(storage, exec);
    const started = await runner.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    const job = await runner.wait(started.jobId);
    expect(job).toMatchObject({ state: 'done', failedCount: 1, failedItems: [{ id: 'c', error: 'timeout' }] });
  });

  it('a JobFatalError fails the whole job', async () => {
    const storage = makeStorage();
    const h = harness();
    h.fatalOn.add('c');
    const runner = makeRunner(storage, makeExecutor(h));
    const started = await runner.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    const job = await runner.wait(started.jobId);
    expect(job).toMatchObject({ state: 'failed', error: 'fatal at c', cursor: 2 });
    expect(h.processed).toEqual(['a', 'b']);
    expect(h.finalized).toBe(0);
  });

  it('a refused plan stores nothing', async () => {
    const storage = makeStorage();
    const exec = makeExecutor(harness());
    exec.plan = async () => {
      throw new Error('Configure a RAG Endpoint URL first.');
    };
    const runner = makeRunner(storage, exec);
    await expect(runner.start('rag-index-all')).rejects.toThrow('Configure');
    expect(storage.jobs()).toEqual([]);
  });

  it('resumes after the worker died, from the stored cursor, without redoing finished items', async () => {
    const storage = makeStorage();
    const before = harness();
    before.hangOn.add('c'); // the old worker is killed while item c runs
    const dying = makeRunner(storage, makeExecutor(before));
    const started = await dying.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    await vi.waitFor(() => expect(storage.jobs()[0]!.cursor).toBe(2));
    expect(before.processed).toEqual(['a', 'b']);

    // A new worker instance: fresh runner, same storage, no in-memory state.
    const after = harness();
    const restarted = makeRunner(storage, makeExecutor(after));
    expect(await restarted.resume()).toEqual([started.jobId]);
    const job = await restarted.wait(started.jobId);
    expect(after.processed).toEqual(['c', 'd', 'e']);
    expect(job).toMatchObject({ state: 'done', done: 5, cursor: 5, resumes: 1 });
    // Resuming again does nothing: the job is finished.
    expect(await restarted.resume()).toEqual([]);
  });

  it('resume does not start a second driver for a job this worker is already running', async () => {
    const storage = makeStorage();
    const h = harness();
    h.hangOn.add('b');
    const runner = makeRunner(storage, makeExecutor(h));
    await runner.start('rag-index-all');
    expect(await runner.resume()).toEqual([]);
    expect(storage.jobs()[0]!.resumes).toBe(0);
  });

  it('cancel mid-run stops between items and is stored', async () => {
    const storage = makeStorage();
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exec = makeExecutor(h);
    const base = exec.runBatch;
    exec.runBatch = async (ctx) => {
      if (ctx.items.includes('b')) await gate;
      return base(ctx);
    };
    const runner = makeRunner(storage, exec);
    const started = await runner.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    await vi.waitFor(() => expect(h.processed).toEqual(['a']));
    const waiting = runner.wait(started.jobId);
    expect(await runner.cancel(started.jobId)).toMatchObject({ found: true, cancelled: true });
    release();
    const job = await waiting;
    await runner.idle();
    expect(job).toMatchObject({ state: 'cancelled', cursor: 1 });
    expect(h.processed).toEqual(['a', 'b']); // b was already in flight; c, d, e never ran
    expect(storage.jobs()[0]).toMatchObject({ state: 'cancelled', cursor: 1 });
    expect(h.finalized).toBe(0);
  });

  it('cancel after a worker restart (no in-memory signal) is stored and the job never resumes', async () => {
    const storage = makeStorage();
    const before = harness();
    before.hangOn.add('b');
    const dying = makeRunner(storage, makeExecutor(before));
    const started = await dying.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    await vi.waitFor(() => expect(storage.jobs()[0]!.cursor).toBe(1));

    const after = harness();
    const restarted = makeRunner(storage, makeExecutor(after));
    expect(await restarted.cancel(started.jobId)).toMatchObject({ found: true, cancelled: true });
    expect(await restarted.resume()).toEqual([]);
    expect(after.processed).toEqual([]);
    expect(storage.jobs()[0]).toMatchObject({ state: 'cancelled', cursor: 1 });
    // A third start of the worker still does not pick it up.
    expect(await makeRunner(storage, makeExecutor(harness())).resume()).toEqual([]);
  });

  it('cancel of an unknown id reports not found', async () => {
    const runner = makeRunner(makeStorage(), makeExecutor(harness()));
    expect(await runner.cancel('nope')).toEqual({ found: false, cancelled: false });
  });

  it('keeps a 1-minute alarm while a job is unfinished and clears it afterwards', async () => {
    const storage = makeStorage();
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exec = makeExecutor(h);
    const base = exec.runBatch;
    exec.runBatch = async (ctx) => {
      await gate;
      return base(ctx);
    };
    const alarms = { create: vi.fn(), clear: vi.fn(), get: vi.fn(async () => undefined) };
    const runner = makeRunner(storage, exec, { alarms });
    const started = await runner.start('rag-index-all');
    if (!started.ok) throw new Error(started.error);
    await vi.waitFor(() => expect(alarms.create).toHaveBeenCalledWith(JOBS_ALARM, { periodInMinutes: 1 }));
    release();
    await runner.wait(started.jobId);
    await runner.idle();
    expect(alarms.clear).toHaveBeenCalledWith(JOBS_ALARM);
  });

  it('list returns jobs newest first without their item lists', async () => {
    const storage = makeStorage();
    const runner = makeRunner(storage, makeExecutor(harness()));
    const a = await runner.start('rag-index-all', { items: ['x'] });
    if (!a.ok) throw new Error(a.error);
    await runner.wait(a.jobId);
    const b = await runner.start('rag-index-all', { items: ['y'] });
    if (!b.ok) throw new Error(b.error);
    await runner.wait(b.jobId);
    const jobs = await runner.list();
    expect(jobs.map((j) => j.id)).toEqual([b.jobId, a.jobId]);
    expect(jobs.every((j) => !('items' in j))).toBe(true);
  });
});
