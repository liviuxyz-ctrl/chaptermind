import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ragHandlers } from '../src/background/handlers/rag';
import { searchSpaceRag } from '../src/shared/rag-client';
import { DEFAULT_SPACES, SPACES_STORAGE_KEY } from '../src/shared/spaces';
import type { KnowledgeEntry } from '../src/shared/types';

const mock = vi.hoisted(() => ({
  entries: vi.fn(), settings: vi.fn(), ai: vi.fn(), log: vi.fn(), storage: vi.fn(), fetch: vi.fn(),
}));
vi.mock('../src/shared/kb-storage', async original => ({
  ...await original<typeof import('../src/shared/kb-storage')>(), getAllEntries: mock.entries,
}));
vi.mock('../src/background/services/ai', () => ({ runAi: mock.ai }));
vi.mock('../src/background/services/settings-store', () => ({ loadSettings: mock.settings }));
vi.mock('../src/background/services/kb-sync', () => ({ ragAuthFrom: () => 'fixture-key', kbSync: {} }));
vi.mock('../src/background/services/logs', () => ({ addActivityLog: mock.log }));
vi.mock('../src/background/services/bulk-jobs', () => ({ runJobAndWait: vi.fn() }));

const base = 'https://worker.example.org';
const endpoint = base + '/search/space-v1';
const question = 'Where is the memory test?';
const contract = 'space-v1';
const settings = { ragEnabled: true, ragEndpointUrl: base, aiLocalOnly: false };
const entry = (videoId: string, patch: Partial<KnowledgeEntry> = {}) => ({
  videoId, spaceId: 'dev', title: 'Local memory ' + videoId, channelName: 'Sample', updatedAt: 123,
  savedAt: 120, tldr: 'Memory test', chapters: [], tags: [], entities: [], keyTakeaways: [], cleanedTranscript: [],
  ...patch,
} as KnowledgeEntry);
const hit = (videoId: string) => ({ score: 1, chunk: { id: videoId + ':tx:1', videoId, startSec: 0,
  title: 'Clip', channelName: 'Sample', text: 'Remote passage ' + videoId } });
const ask = (spaceId?: string) => ragHandlers.ASK_KB_API({ type: 'ASK_KB_API', question, spaceId });
const success = () => Response.json({ ok: true, contract, hits: [hit('good1')] });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('chrome', { storage: { local: { get: mock.storage } } });
  vi.stubGlobal('fetch', mock.fetch);
  mock.storage.mockResolvedValue({});
  mock.settings.mockResolvedValue(settings);
  mock.ai.mockResolvedValue({ text: 'Answer' });
  mock.entries.mockResolvedValue([entry('good1', { stance: 'adopt' }), entry('mute1', { stance: 'exclude' }),
    entry('away1', { spaceId: 'finance' }), entry('gone1', { trashedAt: 123 }),
    entry('unknown1', { spaceId: 'removed' }), entry('legacy1', { spaceId: undefined, category: 'Stocks' })]);
});
afterEach(() => vi.unstubAllGlobals());

describe('CM-117 Ask Space', () => {
  it('keeps literal all in scope when a legacy index ignores the tag and local keywords miss', async () => {
    mock.entries.mockResolvedValue([entry('other1', { tags: ['ALL'] }), entry('good1', { tags: ['all'] })]);
    mock.fetch.mockResolvedValueOnce(Response.json({ hits: [hit('other1')] }));
    const answer = await ragHandlers.ASK_KB_API({ type: 'ASK_KB_API', question: 'unmatchedxyz', tagFilter: 'all' });
    expect(answer.ragUsed).toBe(false);
    expect(answer.entries.map(e => e.videoId)).toEqual(['good1']);
    expect(mock.ai.mock.calls[0]![1]).not.toContain('other1');
  });

  it('sends only the resolved active selection after an anonymous capability check and preserves stance', async () => {
    mock.fetch.mockResolvedValueOnce(Response.json({ contract })).mockResolvedValueOnce(success());
    const answer = await ask('dev');
    expect(answer.ragUsed).toBe(true);
    expect(answer.entries.map(e => e.videoId)).toEqual(['good1']);
    expect(mock.fetch).toHaveBeenCalledTimes(2);
    const [url, init] = mock.fetch.mock.calls[1]!;
    expect(url).toBe(endpoint);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer fixture-key' } });
    expect(JSON.parse(init.body)).toEqual({ query: question, contract, topK: 12, videoIds: ['good1'], filters: {} });
    expect(mock.ai.mock.calls[0]![1]).toContain('USER STANCE: ADOPT');
    expect(mock.ai.mock.calls[0]![1]).toContain('Remote passage good1');
  });

  it('resolves old unassigned entries by the existing local category rules', async () => {
    mock.fetch.mockResolvedValueOnce(Response.json({ contract })).mockResolvedValueOnce(Response.json({ ok: true, contract, hits: [] }));
    await ask('finance');
    expect(JSON.parse(mock.fetch.mock.calls[1]![1].body).videoIds).toEqual(['away1', 'legacy1']);
  });

  it.each([401, 404, 302, 'legacy', 'future', 'malformed'])(
    'keeps user data local to retrieval on unsupported %s probes', async mode => {
      const probe = typeof mode === 'number' ? new Response('', { status: mode }) :
        mode === 'malformed' ? new Response('bad', { headers: { 'Content-Type': 'application/json' } }) :
        Response.json(mode === 'legacy' ? { ok: true } : { contract: 'space-v2' });
      mock.fetch.mockResolvedValueOnce(probe);
      const answer = await ask('dev');
      expect(answer.ragUsed).toBe(false);
      expect(answer.entries.map(e => e.videoId)).toEqual(['good1']);
      expect(mock.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = mock.fetch.mock.calls[0]!;
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store' });
      expect(init.headers).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(mock.ai.mock.calls[0]![1]).not.toMatch(/away1|gone1|mute1|unknown1|legacy1/);
    });

  it.each([{ ok: true, hits: [hit('good1')] }, { ok: true, contract, hits: [hit('away1'), hit('good1')] },
    { ok: true, contract, hits: [hit('mute1')] }])('refuses stale or mixed-scope response %# without retry', async body => {
    mock.fetch.mockResolvedValueOnce(Response.json({ contract })).mockResolvedValueOnce(Response.json(body));
    expect((await ask('dev')).ragUsed).toBe(false);
    expect(mock.ai.mock.calls[0]![1]).not.toContain('Remote passage');
    expect(mock.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, 'all'])('retains the original unscoped contract for %s', async space => {
    mock.fetch.mockResolvedValueOnce(Response.json({ hits: [hit('good1')] }));
    expect((await ask(space)).ragUsed).toBe(true);
    expect(mock.fetch).toHaveBeenCalledTimes(1);
    expect(mock.fetch.mock.calls[0]![0]).toBe(base + '/search');
    expect(JSON.parse(mock.fetch.mock.calls[0]![1].body)).toEqual({ query: question, filters: {}, topK: 12 });
  });

  it('skips even capability discovery when AI is local only', async () => {
    mock.settings.mockResolvedValue({ ...settings, aiLocalOnly: true });
    for (const space of ['dev', 'all', undefined]) expect((await ask(space)).ragUsed).toBe(false);
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it.each(['dev', 'all'])('rechecks Local-only AI after host permission for %s', async space => {
    vi.stubGlobal('chrome', { storage: { local: { get: mock.storage } }, permissions: {
      contains: async () => {
        mock.settings.mockResolvedValue({ ...settings, aiLocalOnly: true });
        return true;
      },
    } });
    if (space === 'dev') await expect(ask(space)).rejects.toThrow('changed');
    else expect((await ask(space)).ragUsed).toBe(false);
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('prevents a scoped POST after enabling Local-only AI during the capability probe', async () => {
    mock.fetch.mockImplementationOnce(async () => {
      mock.settings.mockResolvedValue({ ...settings, aiLocalOnly: true });
      return Response.json({ contract });
    });
    await expect(ask('dev')).rejects.toThrow('changed');
    expect(mock.fetch).toHaveBeenCalledTimes(1);
    expect(mock.fetch.mock.calls[0]![1].method).toBe('GET');
    expect(mock.ai).not.toHaveBeenCalled();
  });

  it('fails closed on unavailable, duplicate, deleted or empty Spaces', async () => {
    mock.storage.mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ [SPACES_STORAGE_KEY]: [...DEFAULT_SPACES, DEFAULT_SPACES[0]] });
    for (const space of ['dev', 'dev', 'removed', '', 'mindset']) await expect(ask(space)).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
    expect(mock.ai).not.toHaveBeenCalled();
  });

  it.each(['probe', 'retrieval', 'answer'])('rejects membership loss during %s', async phase => {
    const revoke = () => mock.entries.mockResolvedValue([entry('good1', { stance: 'exclude' })]);
    mock.fetch.mockImplementationOnce(async () => {
      if (phase === 'probe') revoke();
      return Response.json({ contract });
    }).mockImplementationOnce(async () => {
      if (phase === 'retrieval') revoke();
      return success();
    });
    mock.ai.mockImplementation(async () => { revoke(); return { text: 'stale' }; });
    await expect(ask('dev')).rejects.toThrow('changed');
    expect(mock.fetch).toHaveBeenCalledTimes(phase === 'probe' ? 1 : 2);
    expect(mock.ai).toHaveBeenCalledTimes(phase === 'answer' ? 1 : 0);
  });

  it('never sends a truncated or invalid membership set', async () => {
    for (const ids of [[], ['bad:id'], ['good1', 'good1'], Array.from({ length: 1025 }, (_, i) => 'clip' + i)]) {
      await expect(searchSpaceRag(base, 'key', question, {}, ids, async () => {})).rejects.toThrow('selection');
    }
    expect(mock.fetch).not.toHaveBeenCalled();
  });
});
