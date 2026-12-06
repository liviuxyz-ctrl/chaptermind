import { describe, expect, it, vi } from 'vitest';
import { createKbRagSync, isRagConfigured, type RagSettings } from '../src/shared/kb-rag-sync';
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

function setup(settings: RagSettings = ON) {
  const calls: string[] = [];
  const deps = {
    putEntry: vi.fn(async (e: KnowledgeEntry) => {
      calls.push(`put:${e.videoId}`);
    }),
    deleteEntry: vi.fn(async (id: string) => {
      calls.push(`del:${id}`);
    }),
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
  return { deps, calls, sync: createKbRagSync(deps) };
}

describe('isRagConfigured', () => {
  it('requires ragEnabled and a non-blank endpoint', () => {
    expect(isRagConfigured(ON)).toBe(true);
    expect(isRagConfigured({ ...ON, ragEnabled: false })).toBe(false);
    expect(isRagConfigured({ ...ON, ragEndpointUrl: '   ' })).toBe(false);
  });
});

describe('createKbRagSync', () => {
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
