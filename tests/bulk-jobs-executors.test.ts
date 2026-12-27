/**
 * AI bulk job executors (#23) without an AI engine. Found by the offline e2e: with no key, every
 * auto-tag batch failed with the same "no API key" error and the job still ended as "done"
 * ("Tagged 0 of 5 videos" in a success banner). It now stops as Failed with one clear reason.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionSettings, KnowledgeEntry } from '../src/shared/types';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { JobFatalError, type JobView } from '../src/shared/job-store';

const h = vi.hoisted(() => ({
  settings: {} as unknown,
  runAi: vi.fn(async (..._args: unknown[]) => ({ text: '{"tags":{}}', label: 'test' })),
  entries: new Map<string, unknown>(),
}));

vi.mock('../src/background/services/settings-store', () => ({
  loadSettings: async () => h.settings,
}));
vi.mock('../src/background/services/ai', () => ({
  runAi: (...args: unknown[]) => h.runAi(...args),
}));
vi.mock('../src/shared/kb-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/kb-storage')>();
  return {
    ...actual,
    getEntry: async (id: string) => h.entries.get(id) ?? null,
    getAllEntries: async () => [...h.entries.values()],
    putEntry: async (entry: KnowledgeEntry, original?: KnowledgeEntry) => {
      if (original && original !== h.entries.get(entry.videoId)) throw new Error('conflict');
      h.entries.set(entry.videoId, entry);
    },
  };
});

const { autoTagAllExecutor, autoCategorizeAllExecutor, hasAiEngineForJob, NO_AI_ENGINE_FOR_JOB } = await import(
  '../src/background/services/bulk-jobs'
);

const settings = (over: Partial<ExtensionSettings>): ExtensionSettings => ({ ...DEFAULT_SETTINGS, ...over });
const jobView = (kind: JobView['kind']): JobView =>
  ({
    id: 'j1',
    kind,
    state: 'running',
    params: {},
    total: 1,
    cursor: 0,
    done: 0,
    failedCount: 0,
    failedItems: [],
    stats: {},
    startedAt: 1,
    updatedAt: 1,
    resumes: 0,
    stalledResumes: 0,
    consecutiveFailedBatches: 0,
  }) as JobView;

beforeEach(() => {
  h.runAi.mockClear();
  h.entries.clear();
  h.entries.set('vid00000001', { videoId: 'vid00000001', title: 'A video', tags: [], tldr: '' } as unknown as KnowledgeEntry);
});

describe('hasAiEngineForJob', () => {
  it('needs a key for the provider, or a Custom endpoint URL', () => {
    expect(hasAiEngineForJob(settings({ apiProvider: 'openrouter', apiKey: '' }))).toBe(false);
    expect(hasAiEngineForJob(settings({ apiProvider: 'openrouter', apiKey: '  ' }))).toBe(false);
    expect(hasAiEngineForJob(settings({ apiProvider: 'openai', apiKey: 'k' }))).toBe(true);
    expect(hasAiEngineForJob(settings({ apiProvider: 'gemini', apiKey: '', providerKeys: { gemini: 'k' } }))).toBe(true);
    expect(hasAiEngineForJob(settings({ apiProvider: 'custom', customBaseUrl: '' }))).toBe(false);
    expect(hasAiEngineForJob(settings({ apiProvider: 'custom', customBaseUrl: 'http://localhost:11434/v1' }))).toBe(true);
  });
});

describe('account changes during AI bulk jobs', () => {
  it.each([
    { executor: autoTagAllExecutor, field: 'tags', result: ['new'], stat: 'updated' },
    { executor: autoCategorizeAllExecutor, field: 'category', result: 'Work', stat: 'categorized' },
  ])('keeps phone changes and finishes unaffected $field edits', async ({ executor, field, result, stat }) => {
    h.settings = settings({ apiProvider: 'openai', apiKey: 'k', kbCategories: ['Work'], ragEnabled: false });
    const first = 'vid00000001', second = 'vid00000002';
    h.entries.set(second, { videoId: second, title: 'Another video', tags: [] });
    h.runAi.mockImplementationOnce(async () => {
      h.entries.set(first, { videoId: first, myTake: 'Phone' });
      return { text: JSON.stringify({ [first]: result, [second]: result }), label: 'test' };
    });
    const out = await executor.runBatch({
      job: jobView(executor.kind), items: [first, second], signal: new AbortController().signal,
    });
    expect(out.failed).toEqual([{ id: first, error: expect.stringContaining('changed') }]);
    expect(out.stats?.[stat]).toBe(1);
    expect(h.entries.get(first)).toEqual({ videoId: first, myTake: 'Phone' });
    expect(h.entries.get(second)).toMatchObject({ [field]: result });
  });
});

describe('AI bulk executors without an AI engine', () => {
  it('auto-tag stops the job (JobFatalError) before calling the AI', async () => {
    h.settings = settings({ apiProvider: 'openrouter', apiKey: '', providerKeys: {} });
    const run = autoTagAllExecutor.runBatch({ job: jobView('kb-auto-tag-all'), items: ['vid00000001'], signal: new AbortController().signal });
    await expect(run).rejects.toBeInstanceOf(JobFatalError);
    await expect(run).rejects.toThrow(NO_AI_ENGINE_FOR_JOB);
    expect(h.runAi).not.toHaveBeenCalled();
  });

  it('auto-categorize stops the job the same way', async () => {
    h.settings = settings({ apiProvider: 'openai', apiKey: '', providerKeys: {}, kbCategories: ['Work'] });
    const run = autoCategorizeAllExecutor.runBatch({
      job: jobView('kb-auto-categorize-all'),
      items: ['vid00000001'],
      signal: new AbortController().signal,
    });
    await expect(run).rejects.toBeInstanceOf(JobFatalError);
    expect(h.runAi).not.toHaveBeenCalled();
  });

  it('with a key the batch runs as before', async () => {
    h.settings = settings({ apiProvider: 'openai', apiKey: 'k' });
    const out = await autoTagAllExecutor.runBatch({
      job: jobView('kb-auto-tag-all'),
      items: ['vid00000001'],
      signal: new AbortController().signal,
    });
    expect(h.runAi).toHaveBeenCalledTimes(1);
    expect(out.stats).toMatchObject({ updated: 0 });
  });
});
