import { describe, expect, it, vi } from 'vitest';
import { createKbRagSync, isRagConfigured, type RagSettings } from '../src/shared/kb-rag-sync';
import { createRagOutbox, outboxRecordKey } from '../src/shared/rag-outbox';
import type { KnowledgeEntry } from '../src/shared/types';

function makeEntry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'v1',
    url: 'https://www.youtube.com/watch?v=v1',
    title: 'Sample',
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 60,
    savedAt: 1,
    updatedAt: 2,
    aiProviderUsed: 'test',
    tldr: 'tldr',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...overrides,
  };
}

const ON: RagSettings = { ragEnabled: true, ragAutoIndex: true, ragEndpointUrl: 'https://rag.example.workers.dev' };
const ORIGIN = 'https://rag.example.workers.dev';
const K = (videoId: string, origin = ORIGIN) => outboxRecordKey(videoId, origin);

function memoryOutbox(clock = { t: 1_000_000 }) {
  const store: { state?: unknown } = {};
  const outbox = createRagOutbox({
    read: async () => store.state,
    write: async (s) => {
      store.state = structuredClone(s);
    },
    now: () => clock.t,
  });
  return { outbox, store, clock };
}

function setup(settings: RagSettings = ON) {
  const calls: string[] = [];
  const db = new Map<string, KnowledgeEntry>();
  const mem = memoryOutbox();
  const deps = {
    putEntry: vi.fn(async (e: KnowledgeEntry) => {
      calls.push(`put:${e.videoId}`);
      db.set(e.videoId, e);
    }),
    deleteEntry: vi.fn(async (id: string) => {
      calls.push(`del:${id}`);
      db.delete(id);
    }),
    getEntry: vi.fn(async (id: string) => db.get(id) ?? null),
    outbox: mem.outbox,
    loadSettings: vi.fn(async () => settings),
    indexEntry: vi.fn(async (_s: RagSettings, e: KnowledgeEntry) => {
      calls.push(`index:${e.videoId}`);
      return { skipped: false, chunkCount: 3 };
    }),
    deleteFromIndex: vi.fn(async (_s: RagSettings, id: string) => {
      calls.push(`unindex:${id}`);
    }),
    log: vi.fn(),
  };
  return { deps, calls, db, mem, sync: createKbRagSync(deps) };
}

describe('isRagConfigured', () => {
  it('requires ragEnabled and a non-blank endpoint', () => {
    expect(isRagConfigured(ON)).toBe(true);
    expect(isRagConfigured({ ...ON, ragEnabled: false })).toBe(false);
    expect(isRagConfigured({ ...ON, ragEndpointUrl: '   ' })).toBe(false);
  });
});

describe('createKbRagSync', () => {
  it('defers indexing without hot retries or starving deletes while Local-only AI is enabled', async () => {
    const settings = { ...ON, aiLocalOnly: true };
    const { sync, deps } = setup(settings);
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('queued');
    expect(await sync.retryNow()).toBe(0);
    expect(await sync.outboxStatus()).toMatchObject({ pending: 1, nextAttemptAt: null });
    deps.deleteFromIndex.mockRejectedValueOnce(new Error('offline'));
    expect(await (await sync.removeEntry('v2')).rag).toBe('failed');
    expect((await sync.outboxStatus()).nextAttemptAt).toEqual(expect.any(Number));
    expect(await sync.retryNow()).toBe(1);
    expect(deps.deleteFromIndex).toHaveBeenCalledTimes(2);
    expect(deps.indexEntry).not.toHaveBeenCalled();
    settings.aiLocalOnly = false;
    expect(await sync.retryNow()).toBe(1);
    expect(deps.indexEntry).toHaveBeenCalledTimes(1);
    expect((await sync.outboxStatus()).pending).toBe(0);
  });

  it('saveEntry persists first, then indexes', async () => {
    const { sync, calls } = setup();
    const { rag } = await sync.saveEntry(makeEntry());
    expect(await rag).toBe('indexed');
    expect(calls).toEqual(['put:v1', 'index:v1']);
  });

  it('removeEntry (permanent delete) deletes from storage and from the index (R-1)', async () => {
    const { sync, calls } = setup();
    const { rag } = await sync.removeEntry('v9');
    expect(await rag).toBe('deleted');
    expect(calls).toEqual(['del:v9', 'unindex:v9']);
  });

  it('never indexes a trashed entry — it is removed from the index instead', async () => {
    const { sync, deps } = setup();
    const { rag } = await sync.saveEntry(makeEntry({ trashedAt: 10 }));
    expect(await rag).toBe('deleted');
    expect(deps.indexEntry).not.toHaveBeenCalled();
    expect(deps.deleteFromIndex).toHaveBeenCalledWith(ON, 'v1');
  });

  it('is a no-op for RAG when not configured, but still persists', async () => {
    const { sync, deps } = setup({ ragEnabled: false, ragAutoIndex: true, ragEndpointUrl: '' });
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('noop');
    expect(await (await sync.removeEntry('v1')).rag).toBe('noop');
    expect(deps.putEntry).toHaveBeenCalledTimes(1);
    expect(deps.deleteEntry).toHaveBeenCalledTimes(1);
    expect(deps.indexEntry).not.toHaveBeenCalled();
    expect(deps.deleteFromIndex).not.toHaveBeenCalled();
  });

  it('respects ragAutoIndex=false for indexing but still deletes', async () => {
    const { sync, deps } = setup({ ...ON, ragAutoIndex: false });
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('noop');
    expect(await (await sync.removeEntry('v1')).rag).toBe('deleted');
    expect(deps.indexEntry).not.toHaveBeenCalled();
  });

  it('uses explicitly passed settings instead of reloading', async () => {
    const { sync, deps } = setup();
    await (await sync.saveEntry(makeEntry(), ON)).rag;
    expect(deps.loadSettings).not.toHaveBeenCalled();
  });

  it('logs RAG failures instead of throwing', async () => {
    const { sync, deps } = setup();
    deps.indexEntry.mockRejectedValueOnce(new Error('HTTP 500'));
    deps.deleteFromIndex.mockRejectedValueOnce(new Error('offline'));
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('failed');
    expect(await (await sync.removeEntry('v1')).rag).toBe('failed');
    expect(deps.log).toHaveBeenCalledWith('warn', expect.stringContaining('HTTP 500'), 'v1');
    expect(deps.log).toHaveBeenCalledWith('warn', expect.stringContaining('offline'), 'v1');
  });

  it('storage errors still propagate (and nothing is indexed)', async () => {
    const { sync, deps } = setup();
    deps.putEntry.mockRejectedValueOnce(new Error('quota'));
    await expect(sync.saveEntry(makeEntry())).rejects.toThrow('quota');
    expect(deps.indexEntry).not.toHaveBeenCalled();
  });

  it('reports unchanged when the server skips by content hash', async () => {
    const { sync, deps } = setup();
    deps.indexEntry.mockResolvedValueOnce({ skipped: true, chunkCount: 0 });
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('unchanged');
  });

  it('serialises RAG work so save-then-trash ends with a delete, not a stale index', async () => {
    const { sync, deps, calls } = setup();
    let release!: () => void;
    deps.indexEntry.mockImplementationOnce(
      (_s, e) =>
        new Promise((resolve) => {
          release = () => {
            calls.push(`index:${e.videoId}`);
            resolve({ skipped: false, chunkCount: 1 });
          };
        })
    );
    const first = await sync.saveEntry(makeEntry());
    const second = await sync.saveEntry(makeEntry({ trashedAt: 5 }));
    await vi.waitFor(() => expect(deps.indexEntry).toHaveBeenCalled());
    expect(deps.deleteFromIndex).not.toHaveBeenCalled();
    release();
    await first.rag;
    await second.rag;
    expect(calls.filter((c) => !c.startsWith('put'))).toEqual(['index:v1', 'unindex:v1']);
  });
});

describe('persisted outbox (#17, R-1)', () => {
  it('a failed delete stays queued, is retried after backoff, and is dropped after success', async () => {
    const { sync, deps, mem } = setup();
    deps.deleteFromIndex.mockRejectedValueOnce(new Error('offline'));
    expect(await (await sync.removeEntry('v1')).rag).toBe('failed');
    let status = await sync.outboxStatus();
    expect(status.pending).toBe(1);
    expect(status.lastError?.message).toContain('offline');

    // Not due yet: nothing is attempted.
    expect(await sync.drainDue()).toBe(0);
    expect(deps.deleteFromIndex).toHaveBeenCalledTimes(1);

    mem.clock.t += 30_001;
    expect(await sync.drainDue()).toBe(1);
    expect(deps.deleteFromIndex).toHaveBeenCalledTimes(2);
    status = await sync.outboxStatus();
    expect(status.pending).toBe(0);
  });

  it('keeps work queued (not attempted, attempts not counted) while RAG is off', async () => {
    const settings: RagSettings = { ...ON, ragEnabled: false };
    const { sync, deps, mem } = setup(settings);
    expect(await (await sync.removeEntry('v1')).rag).toBe('queued');
    expect(deps.deleteFromIndex).not.toHaveBeenCalled();
    let status = await sync.outboxStatus();
    expect(status).toMatchObject({ pending: 1, blocked: 'rag-off' });

    mem.clock.t += 10 * 60_000;
    expect(await sync.drainDue()).toBe(0);
    expect(deps.deleteFromIndex).not.toHaveBeenCalled();
    const rec = (mem.store.state as { records: Record<string, { attempts: number }> }).records[K('v1')];
    expect(rec?.attempts).toBe(0);

    settings.ragEnabled = true;
    expect(await sync.drainDue()).toBe(1);
    expect(deps.deleteFromIndex).toHaveBeenCalledWith(settings, 'v1');
    status = await sync.outboxStatus();
    expect(status).toMatchObject({ pending: 0, blocked: null });
  });

  it('keeps work queued while the host permission is missing', async () => {
    const { deps, mem } = setup();
    let granted = false;
    const sync = createKbRagSync({ ...deps, hasPermission: async () => granted });
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('queued');
    expect(deps.indexEntry).not.toHaveBeenCalled();
    expect((await sync.outboxStatus()).blocked).toBe('permission');
    granted = true;
    expect(await sync.drainDue()).toBe(1);
    expect(deps.indexEntry).toHaveBeenCalledTimes(1);
    expect((await mem.outbox.status()).pending).toBe(0);
  });

  it('a RagPermissionError from the request keeps the record without counting an attempt', async () => {
    const { sync, deps, mem } = setup();
    const permErr = Object.assign(new Error('needs permission'), { name: 'RagPermissionError' });
    deps.indexEntry.mockRejectedValueOnce(permErr);
    expect(await (await sync.saveEntry(makeEntry())).rag).toBe('queued');
    const rec = (mem.store.state as { records: Record<string, { attempts: number }> }).records[K('v1')];
    expect(rec?.attempts).toBe(0);
    expect((await sync.outboxStatus()).blocked).toBe('permission');
  });

  it('work persisted before the request survives a service-worker restart', async () => {
    const first = setup();
    // The request never completes: the worker is "suspended" mid-request.
    first.deps.deleteFromIndex.mockImplementationOnce(() => new Promise(() => {}));
    void (await first.sync.removeEntry('gone')).rag;
    await vi.waitFor(() => expect(first.deps.deleteFromIndex).toHaveBeenCalled());

    // A fresh worker: new sync + new outbox over the same persisted storage.
    const restartedOutbox = createRagOutbox({
      read: async () => first.mem.store.state,
      write: async (s) => {
        first.mem.store.state = structuredClone(s);
      },
      now: () => first.mem.clock.t,
    });
    const deleteFromIndex = vi.fn(async (_s: RagSettings, _id: string) => {});
    const restarted = createKbRagSync({ ...first.deps, outbox: restartedOutbox, deleteFromIndex });
    expect(await restarted.drainDue()).toBe(1);
    expect(deleteFromIndex).toHaveBeenCalledWith(ON, 'gone');
    expect((await restartedOutbox.status()).pending).toBe(0);
  });

  it('bulk saveEntries persists every op before the first request, then drains', async () => {
    const { sync, deps, mem } = setup();
    const pendingAtCall: number[] = [];
    deps.indexEntry.mockImplementation(async () => {
      pendingAtCall.push((await mem.outbox.status()).pending);
      return { skipped: false, chunkCount: 1 };
    });
    const res = await sync.saveEntries([
      makeEntry({ videoId: 'a' }),
      makeEntry({ videoId: 'b' }),
      makeEntry({ videoId: 'c', trashedAt: 5 }),
    ]);
    expect(res).toEqual({ saved: 3, queued: 3 });
    await vi.waitFor(async () => expect((await mem.outbox.status()).pending).toBe(0));
    expect(pendingAtCall[0]).toBe(3);
    expect(deps.indexEntry).toHaveBeenCalledTimes(2);
    expect(deps.deleteFromIndex).toHaveBeenCalledWith(ON, 'c');
  });

  it('retries an index with the latest stored entry, and last write wins per video', async () => {
    const { sync, deps, mem, db } = setup();
    deps.indexEntry.mockRejectedValueOnce(new Error('HTTP 503'));
    await (await sync.saveEntry(makeEntry({ tldr: 'old' }))).rag;
    db.set('v1', makeEntry({ tldr: 'new' }));
    mem.clock.t += 60_000;
    await sync.drainDue();
    expect((deps.indexEntry.mock.calls[1]![1] as KnowledgeEntry).tldr).toBe('new');

    // index then delete for the same video -> one record, op 'delete'
    await mem.outbox.put([{ videoId: 'x', op: 'index', origin: ORIGIN }]);
    await mem.outbox.put([{ videoId: 'x', op: 'delete', origin: ORIGIN }]);
    const recs = (mem.store.state as { records: Record<string, { op: string }> }).records;
    expect(Object.keys(recs)).toEqual([K('x')]);
    expect(recs[K('x')]!.op).toBe('delete');
  });

  it('a queued delete stays for its own server after the RAG URL changes (review fix 6)', async () => {
    const settings: RagSettings = { ...ON };
    const { sync, deps, mem } = setup(settings);
    deps.deleteFromIndex.mockRejectedValueOnce(new Error('HTTP 503'));
    expect(await (await sync.removeEntry('v1')).rag).toBe('failed');

    settings.ragEndpointUrl = 'https://rag.new.example';
    mem.clock.t += 24 * 60 * 60_000;
    expect(await sync.drainDue()).toBe(0);
    expect(deps.deleteFromIndex).toHaveBeenCalledTimes(1); // never sent to the new server
    expect(await sync.outboxStatus()).toMatchObject({ pending: 1, waitingForPreviousServer: 1 });

    settings.ragEndpointUrl = ON.ragEndpointUrl;
    expect(await sync.drainDue()).toBe(1);
    expect(deps.deleteFromIndex).toHaveBeenLastCalledWith(settings, 'v1');
    expect(await sync.outboxStatus()).toMatchObject({ pending: 0, waitingForPreviousServer: 0 });
  });
});

