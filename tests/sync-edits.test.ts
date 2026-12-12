import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { planImport, staleImport, validPullEntry } from '../src/shared/kb-import';
import { DEFAULT_SPACES } from '../src/shared/spaces';
import { editVideo } from '../src/shared/kb-storage';
import { syncHandlers } from '../src/background/handlers/sync';
import { saveDeepScan } from '../src/background/services/deep-scan-store';

const db = new Map<string, KnowledgeEntry>();
const pull = vi.fn();
const markSynced = vi.fn();
const queued = vi.fn();
const put = async (entry: KnowledgeEntry) => { db.set(entry.videoId, structuredClone(entry)); };
const video = (videoId: string, updatedAt = 1): KnowledgeEntry => ({
  videoId, updatedAt, title: 'Original', savedAt: 1, durationSec: 60, url: '', channelName: 'Fixture',
  channelUrl: '', aiProviderUsed: 'fixture', tldr: 'Summary', chapters: [], aiSponsors: [],
  sponsorBlockCount: 0, sponsorTimeStrippedSec: 0, keyTakeaways: [], entities: [], tags: [], cleanedTranscript: [],
});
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
  vi.stubGlobal('chrome', { storage: { session: { remove: vi.fn(async () => {}) } } });
  db.clear();
  db.set('first', video('first'));
  vi.clearAllMocks();
});
afterEach(() => { vi.unstubAllGlobals(); });

const card = { id: 'legacy', title: 'Card', body: 'Keep', kind: 't1' } as const;
const frame = { id: 'frame', text: 'Code', summary: 'Note', timeSec: 0, createdAt: 1, kind: 'code' } as const;
const chapter = { id: 'chapter', title: 'Intro', startTime: 0, endTime: 1, source: 'youtube' } as const;
const sponsor = { uuid: 'segment', startTime: 0, endTime: 1, category: 'sponsor', actionType: 'skip', source: 'ai' } as const;
const malformed = [
  ['duplicate card', { knowledgeCards: [card, { ...card, body: 'Other' }] }],
  ['trimmed card ID', { knowledgeCards: [card, { ...card, id: ' legacy ' }] }],
  ['truncated card ID', { knowledgeCards: [{ ...card, id: 'a'.repeat(64) }, { ...card, id: 'a'.repeat(65) }] }],
  ['duplicate frame', { frameArtifacts: [frame, { ...frame, text: 'Other' }] }],
  ['duplicate chapter', { chapters: [chapter, chapter] }],
  ['duplicate segment', { aiSponsors: [sponsor, sponsor] }],
  ['empty ID', { knowledgeCards: [{ ...card, id: '   ' }] }],
  ['chapter source', { chapters: [{ ...chapter, source: 'invalid' }] }],
  ['sponsor category', { aiSponsors: [{ ...sponsor, category: 'invalid' }] }],
  ['sponsor source', { aiSponsors: [{ ...sponsor, source: 'invalid' }] }],
  ['sponsor action', { aiSponsors: [{ ...sponsor, actionType: 'invalid' }] }],
  ['entity type', { entities: [{ name: 'Example', note: '', timestampSec: 0, type: 'invalid' }] }],
  ['card origin', { knowledgeCards: [{ ...card, origin: 'invalid' }] }],
  ['frame kind', { frameArtifacts: [{ ...frame, kind: 'invalid' }] }],
  ['clip origin', { keyTakeaways: [{ text: 'Text', timestampSec: 0, origin: 'invalid' }] }],
  ['tag origin', { tagsOrigin: 'invalid' }],
] as const;

it.each(malformed)('counts invalid %s in local preview and excludes it even with replacement selected', async (_, patch) => {
  const valid = video('next');
  const plan = await planImport([valid, { ...video('first', 8), ...patch }], [video('first')], DEFAULT_SPACES);
  expect(plan.preview).toMatchObject({ created: 1, invalid: 1, conflicts: 0 });
  expect(plan.commit(plan.preview.token, true).writes).toEqual([valid]);
});

it('preserves legacy unmarked rows, optional provenance and IDs scoped to their own nested lists', async () => {
  const row = { ...video('first'), knowledgeCards: [card, { ...card, id: 'new', origin: 'extraction' }],
    keyTakeaways: [{ text: 'Clip', timestampSec: 0 }], frameArtifacts: [{ ...frame, id: card.id }],
    chapters: [chapter], aiSponsors: [sponsor, { ...sponsor, uuid: 'poi', category: 'poi_highlight',
      source: 'sponsorblock', actionType: 'poi', votes: -1 }] };
  expect(validPullEntry(row)).toBe(true);
  const plan = await planImport([row], [], DEFAULT_SPACES);
  expect(plan.commit().writes).toEqual([row]);
});

describe.each(['GITHUB_FETCH_ALL', 'CLOUD_SYNC_PULL'] as const)('%s', type => {
  it.each(['edit', 'delete', 'create'])('rejects the whole pull on an overlapping %s', async action => {
    pull.mockImplementationOnce(async () => {
      if (action === 'edit') db.set('first', { ...video('first'), myTake: 'Same timestamp' });
      if (action === 'delete') db.delete('first');
      if (action === 'create') db.set('next', { ...video('next'), myTake: 'Created locally' });
      const entries = [video('first', 2), video('next', 2)];
      return { ok: true, entries, entriesToSave: entries };
    });
    await expect(syncHandlers[type]()).rejects.toThrow(/changed/i);
    expect(markSynced).not.toHaveBeenCalled();
    expect(queued).not.toHaveBeenCalled();
    expect(db.get('first')?.updatedAt).toBe(action === 'delete' ? undefined : 1);
    expect(db.get('next')?.myTake).toBe(action === 'create' ? 'Created locally' : undefined);
    if (action === 'edit') expect(db.get('first')?.myTake).toBe('Same timestamp');
  });

  it.each(malformed)('rejects the entire pull for invalid %s', async (_, patch) => {
    const prior = { ...video('first'), myTake: 'Keep' };
    db.set('first', prior);
    const entries = [video('next'), { ...video('first', 8), ...patch }];
    pull.mockResolvedValueOnce({ ok: true, entries, entriesToSave: entries });
    await expect(syncHandlers[type]()).rejects.toThrow(/invalid/i);
    expect([...db.values()]).toEqual([prior]);
    expect(queued).not.toHaveBeenCalled();
    expect(markSynced).not.toHaveBeenCalled();
  });

  it.each(['missing fields', 'invalid cards', 'duplicate', 'bad profile'])('rejects %s before any write', async fault => {
    const prior = { ...video('first'), watchedSec: 8, myTake: 'Keep' };
    db.set('first', prior);
    const valid = video('first', 8);
    const bad = fault === 'missing fields' ? { videoId: 'first', updatedAt: 2 } :
      fault === 'invalid cards' ? { ...valid, knowledgeCards: [null] } : valid;
    const entries = [video('next'), bad];
    if (fault === 'duplicate') entries.push(video('first', 7));
    const profile = fault === 'bad profile' ? { topicsCare: 123 } : undefined;
    pull.mockResolvedValueOnce({ ok: true, entries, entriesToSave: entries, profile, remoteInterests: profile });
    await expect(syncHandlers[type]()).rejects.toThrow(/invalid/i);
    expect(db.get('first')).toEqual(prior);
    expect(db.has('next')).toBe(false);
    expect(queued).not.toHaveBeenCalled();
    expect(markSynced).not.toHaveBeenCalled();
  });

  it.each(['progress', 'card'])('detects a same-timestamp %s edit while downloading', async field => {
    pull.mockImplementationOnce(async () => {
      db.set('first', { ...video('first'), ...(field === 'progress' ? { watchedSec: 25 } :
        { knowledgeCards: [{ id: 'one', title: 'Clip', body: 'Keep', kind: 't1' as const }] }) });
      const entries = [video('first', 2)];
      return { ok: true, entries, entriesToSave: entries };
    });
    await expect(syncHandlers[type]()).rejects.toThrow(/changed/i);
    expect(queued).not.toHaveBeenCalled();
  });

  it('accepts a change to an unrelated video while downloading', async () => {
    pull.mockImplementationOnce(async () => {
      db.set('other', { ...video('other'), myTake: 'Untouched' });
      const entries = [video('first', 2)];
      return { ok: true, entries, entriesToSave: entries, fetchedCount: 1, totalRemote: 1, syncedHashes: {} };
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
