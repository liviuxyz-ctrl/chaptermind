import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { staleImport } from '../src/shared/kb-import';
import { editVideo } from '../src/shared/kb-storage';
import { syncHandlers } from '../src/background/handlers/sync';
import { saveDeepScan } from '../src/background/services/deep-scan-store';

const db = new Map<string, KnowledgeEntry>();
const pull = vi.fn();
const markSynced = vi.fn();
const queued = vi.fn();
const put = async (entry: KnowledgeEntry) => { db.set(entry.videoId, structuredClone(entry)); };
const video = (videoId: string, updatedAt = 1) => ({ videoId, updatedAt, title: 'Original' } as KnowledgeEntry);
vi.mock('../src/shared/kb-storage', async original => ({
  ...await original<typeof import('../src/shared/kb-storage')>(),
  getAllEntries: async () => structuredClone([...db.values()]),
  getEntry: async (id: string) => structuredClone(db.get(id)),
  putEntry: (row: KnowledgeEntry) => put(row),
  commitImport: async (expected: Map<string, KnowledgeEntry | undefined>, rows: KnowledgeEntry[]) => {
    for (const [id, prior] of expected) {
      if (JSON.stringify(db.get(id)) !== JSON.stringify(prior)) throw new Error(staleImport);
    }
    for (const row of rows) await put(row);
  },
}));
vi.mock('../src/background/services/kb-sync', () => ({
  ragAuthFrom: () => ({}),
  commitLibraryWrite: (write: () => Promise<void>) => write(),
  kbSync: {
    saveEntries: async (rows: KnowledgeEntry[], _: unknown, commit?: () => Promise<void>) => {
      if (commit) await commit();
      else for (const row of rows) await put(row);
      for (const row of rows) queued(row.videoId);
      return { saved: rows.length, queued: rows.length };
    },
  },
}));
vi.mock('../src/shared/github-sync', () => ({ fetchKnowledgeBaseFromGithub: () => pull() }));
vi.mock('../src/shared/rag-client', () => ({ pullCloudSync: () => pull() }));
vi.mock('../src/background/services/github', () => ({ saveGithubSyncState: () => markSynced() }));
vi.mock('../src/background/services/bulk-jobs', () => ({}));
vi.mock('../src/background/services/logs', () => ({ addActivityLog: () => {} }));
vi.mock('../src/background/services/settings-store', () => ({
  loadSettings: async () => ({ ragEndpointUrl: 'https://example.invalid' }),
}));

beforeEach(() => {
  db.clear();
  db.set('first', video('first'));
  vi.clearAllMocks();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.each(['GITHUB_FETCH_ALL', 'CLOUD_SYNC_PULL'] as const)('%s', type => {
  it.each(['edit', 'delete', 'create'])('rejects the whole pull on an overlapping %s', async action => {
    pull.mockImplementationOnce(async () => {
      if (action === 'edit') db.set('first', { ...video('first'), myTake: 'Same timestamp' });
      if (action === 'delete') db.delete('first');
      if (action === 'create') db.set('next', { ...video('next'), myTake: 'Created locally' });
      const entries = [video('first', 2), video('next', 2)];
      return { entries, entriesToSave: entries };
    });
    await expect(syncHandlers[type]()).rejects.toThrow(/changed/i);
    expect(markSynced).not.toHaveBeenCalled();
    expect(queued).not.toHaveBeenCalled();
    expect(db.get('first')?.updatedAt).toBe(action === 'delete' ? undefined : 1);
    expect(db.get('next')?.myTake).toBe(action === 'create' ? 'Created locally' : undefined);
    if (action === 'edit') expect(db.get('first')?.myTake).toBe('Same timestamp');
  });

  it('accepts a change to an unrelated video while downloading', async () => {
    pull.mockImplementationOnce(async () => {
      db.set('other', { ...video('other'), myTake: 'Untouched' });
      const entries = [video('first', 2)];
      return { entries, entriesToSave: entries, fetchedCount: 1, totalRemote: 1, syncedHashes: {} };
    });
    expect((await syncHandlers[type]()).ok).toBe(true);
    expect(db.get('first')?.updatedAt).toBe(2);
    expect(db.get('other')?.myTake).toBe('Untouched');
    expect(queued).toHaveBeenCalledExactlyOnceWith('first');
  });
});

it('checks a remote trash change against the same snapshot as the fetched entries', async () => {
  pull.mockImplementationOnce(async () => {
    db.set('first', { ...video('first'), myTake: 'Keep' });
    return { entriesToSave: [video('next')], remoteTrashed: [{ videoId: 'first', trashedAt: 4 }] };
  });
  await expect(syncHandlers.GITHUB_FETCH_ALL()).rejects.toThrow(/changed/i);
  expect(db.has('next')).toBe(false);
  expect(db.get('first')).toEqual({ ...video('first'), myTake: 'Keep' });
  expect(queued).not.toHaveBeenCalled();
});

it('combines a remote entry and newer trash marker in one write', async () => {
  pull.mockResolvedValueOnce({ entriesToSave: [video('first', 3)],
    remoteTrashed: [{ videoId: 'first', trashedAt: 4 }], syncedHashes: {} });
  expect((await syncHandlers.GITHUB_FETCH_ALL()).ok).toBe(true);
  expect(db.get('first')).toMatchObject({ updatedAt: 4, trashedAt: 4 });
  expect(queued).toHaveBeenCalledExactlyOnceWith('first');
});

it('updates deep scan segments without clobbering a note already being saved', async () => {
  let scanning!: () => void;
  const started = new Promise<void>(resolve => { scanning = resolve; });
  vi.stubGlobal('chrome', {
    storage: { local: { get: async () => ({}), set: async () => scanning() } },
    tabs: { query: async () => [] },
  });
  const writing = editVideo('first', async () => {
    const row = db.get('first')!;
    await started;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await put({ ...row, myTake: 'Keep' });
  });
  await Promise.all([writing, saveDeepScan('first', [])]);
  expect(db.get('first')).toMatchObject({ aiSponsors: [], myTake: 'Keep' });
});
