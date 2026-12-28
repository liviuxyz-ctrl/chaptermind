import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callAiProviderDetailed } from '../src/shared/ai-client';
import {
  AI_COST_KEY, addRuns, formatUsd, modelPrice, parseUsage, recordAnalysisRuns, redoChoices,
  suggestedChoice, usageCostUsd, withModelChoice, type AnalysisRun,
} from '../src/shared/ai-cost';
import { resolveTaskSettings } from '../src/shared/ai-routing';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';

const settings = (patch: Partial<ExtensionSettings>): ExtensionSettings => ({ ...DEFAULT_SETTINGS, ...patch });
const run = (usd: number | null, at = 1): AnalysisRun =>
  ({ label: 'openai:gpt-6.1-terra', usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }, usd, at });

describe('token usage', () => {
  it.each([
    ['openai', { usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens: 9 } }],
    ['deepseek', { usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 40, completion_tokens: 9 } }],
    ['anthropic', { usage: { input_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 9 } }],
    ['gemini', { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 4, thoughtsTokenCount: 5 } }],
  ] as const)('reads %s replies', (provider, reply) => {
    expect(parseUsage(provider, reply)).toEqual({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 9 });
  });

  it('takes the charged amount from OpenRouter only, and ignores missing usage', () => {
    const reply = { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.02 } };
    expect(parseUsage('openrouter', reply)?.costUsd).toBe(0.02);
    expect(parseUsage('custom', reply)).not.toHaveProperty('costUsd');
    for (const bad of [null, {}, { usage: null }, { usage: { prompt_tokens: 'x' } }]) expect(parseUsage('openai', bad)).toBeNull();
  });
});

describe('prices', () => {
  const usage = { inputTokens: 13_500, cachedInputTokens: 0, outputTokens: 5_100 };

  it('prices a run, with cached tokens at the lower rate', () => {
    expect(usageCostUsd('openai', 'gpt-6.1-terra', usage)).toBeCloseTo(0.039, 6);
    expect(usageCostUsd('openai', 'gpt-6.1-terra-2026-10-01', usage)).toBeCloseTo(0.039, 6);
    expect(usageCostUsd('openai', 'gpt-6.1-terra', { ...usage, cachedInputTokens: 13_500 })).toBeCloseTo(0.026175, 6);
    expect(usageCostUsd('openrouter', 'anthropic/claude-opus-5.6', usage)).toBeCloseTo(0.156, 6);
    expect(usageCostUsd('openrouter', 'openai/gpt-6.1-terra', { ...usage, costUsd: 0.5 })).toBe(0.5);
  });

  it('never invents a price', () => {
    expect(modelPrice('custom', 'gpt-6.1-terra')).toBeNull();
    expect(modelPrice('openai', 'gpt-99')).toBeNull();
    expect(modelPrice('openai', 'constructor')).toBeNull();
    expect(modelPrice('openrouter', 'x/y:free')).toEqual([0, 0, 0]);
  });

  it('follows dated and time-of-day prices', () => {
    expect(modelPrice('gemini', 'gemini-3.8-flash', Date.UTC(2026, 11, 31))![0]).toBe(0.75);
    expect(modelPrice('gemini', 'gemini-3.8-flash', Date.UTC(2027, 0, 1))![0]).toBe(1.5);
    expect(modelPrice('deepseek', 'deepseek-flash', Date.UTC(2026, 11, 28, 2))![0]).toBe(0.3); // Monday peak
    expect(modelPrice('deepseek', 'deepseek-flash', Date.UTC(2026, 11, 28, 5))![0]).toBe(0.15);
    expect(modelPrice('deepseek', 'deepseek-flash', Date.UTC(2026, 11, 27, 2))![0]).toBe(0.15); // Sunday
  });

  it.each([[0, 'Free'], [0.0004, '<0.1¢'], [0.004, '0.4¢'], [0.0096, '1¢'], [0.039, '4¢'], [0.996, '$1.00'], [1.234, '$1.23']])(
    'shows %s as %s', (usd, text) => expect(formatUsd(usd)).toBe(text));
});

describe('redo models', () => {
  it('offers only providers with a key, current provider first, and includes the model in Settings', () => {
    const list = redoChoices(settings({ apiProvider: 'openai', apiKey: 'k', apiModel: 'gpt-7', providerKeys: { anthropic: 'k' } }));
    expect([...new Set(list.map((c) => c.provider))]).toEqual(['openai', 'anthropic']);
    expect(list).toContainEqual({ provider: 'openai', model: 'gpt-7' });
    expect(redoChoices(settings({ apiProvider: 'custom', apiKey: '', providerKeys: {} }))).toEqual([]);
  });

  it('offers no paid OpenRouter model while free-only is on', () => {
    const base = { apiProvider: 'openrouter', apiKey: 'k', providerKeys: {}, apiModel: 'openai/gpt-6.2-sol' } as const;
    expect(redoChoices(settings({ ...base, openrouterFreeOnly: true }))).toEqual([{ provider: 'openrouter', model: 'openrouter/free' }]);
    expect(redoChoices(settings({ ...base, openrouterFreeOnly: false })).length).toBeGreaterThan(5);
  });

  it('suggests the next step up', () => {
    const list = redoChoices(settings({ apiProvider: 'openai', apiKey: 'k', apiModel: 'gpt-6.1-terra', providerKeys: {} }));
    expect(suggestedChoice(list, 'openai:gpt-6.1-terra')?.model).toBe('gpt-6.2-sol');
    expect(suggestedChoice(list, 'openai:gpt-6-luna')?.model).toBe('gpt-6.1-terra');
    expect(suggestedChoice(list, 'subscription:chatgpt')).toEqual(list[0]);
  });

  it('changes the model and key for one run without touching the saved settings', async () => {
    const base = settings({ apiProvider: 'openai', apiKey: 'o', apiModel: 'gpt-6.1-terra', providerKeys: { anthropic: 'a' },
      aiRouting: { routes: { chapters: { nodeId: 'n' }, deepScan: { provider: 'openai' } } } });
    const before = structuredClone(base);
    const next = withModelChoice(base, { provider: 'anthropic', model: 'claude-opus-5-6' });
    const route = await resolveTaskSettings(next, 'chapters');
    expect(route.settings).toMatchObject({ apiProvider: 'anthropic', apiModel: 'claude-opus-5-6', apiKey: 'a' });
    expect(next.aiRouting?.routes?.deepScan).toEqual({ provider: 'openai' });
    expect(base).toEqual(before);
    expect(withModelChoice(base, undefined)).toBe(base);
  });

  it('keeps the free-only guard and rejects bad choices', async () => {
    const base = settings({ apiProvider: 'openrouter', apiKey: 'k', openrouterFreeOnly: true });
    const route = await resolveTaskSettings(withModelChoice(base, { provider: 'openrouter', model: 'openai/gpt-6.2-sol' }), 'chapters');
    const fetchFn = vi.fn();
    await expect(callAiProviderDetailed(route.settings, 'x', true, fetchFn)).rejects.toThrow('not a free model');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(() => withModelChoice(base, { provider: 'openai', model: 'gpt-6.2-sol' })).toThrow('API key');
    expect(() => withModelChoice(base, { provider: 'custom', model: 'x' })).toThrow('from the list');
    expect(() => withModelChoice(base, { provider: 'openrouter', model: 'https://evil' })).toThrow('from the list');
  });
});

describe('Claude requests', () => {
  const body = async (apiModel: string) => {
    let sent: Record<string, unknown> = {};
    const res = await callAiProviderDetailed(settings({ apiProvider: 'anthropic', apiKey: 'k', apiModel }), 'x', true, async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 3, output_tokens: 2 } }));
    });
    expect(res.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
    return sent;
  };

  it.each(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-4-8'])('leaves room to think and sends no temperature to %s', async (model) => {
    const sent = await body(model);
    expect(sent).not.toHaveProperty('temperature');
    expect(sent.max_tokens).toBe(16_000);
  });

  it('leaves older models as they were', async () => {
    expect(await body('claude-sonnet-4-6')).toMatchObject({ temperature: 0.2, max_tokens: 4096 });
  });
});

describe('retired Claude models', () => {
  const sentModel = async (patch: Partial<ExtensionSettings>) => {
    let model: unknown;
    const res = await callAiProviderDetailed(settings({ apiKey: 'k', openrouterFreeOnly: false, ...patch }), 'x', false, async (_url, init) => {
      model = JSON.parse(String(init?.body)).model;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }], choices: [{ message: { content: 'OK' } }] }));
    });
    expect(res.model).toBe(model);
    return model;
  };

  it.each([
    ['anthropic', '', 'claude-sonnet-5-6'],
    ['anthropic', 'claude-sonnet-4-20250514', 'claude-sonnet-5-6'],
    ['openrouter', 'anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-5.6'],
    ['anthropic', 'claude-opus-4-6', 'claude-opus-4-6'],
    ['custom', 'claude-sonnet-4-0', 'claude-sonnet-4-0'],
  ] as const)('%s with "%s" saved uses %s', async (apiProvider, apiModel, expected) => {
    expect(await sentModel({ apiProvider, apiModel })).toBe(expected);
  });

  it('does not offer a retired model for a redo', () => {
    const models = redoChoices(settings({ apiProvider: 'anthropic', apiKey: 'k', apiModel: 'claude-sonnet-4-20250514' })).map((c) => c.model);
    expect(models).toContain('claude-sonnet-5-6');
    expect(models).not.toContain('claude-sonnet-4-20250514');
  });
});

describe('cost records', () => {
  let local: Record<string, unknown>;
  beforeEach(() => {
    local = {};
    vi.stubGlobal('chrome', { storage: { local: {
      get: async (key: string) => structuredClone({ [key]: local[key] }),
      set: async (items: object) => { await Promise.resolve(); Object.assign(local, structuredClone(items)); },
    } } });
  });

  it('adds up runs, and counts a failed reply without calling it the last analysis', () => {
    let costs = addRuns({}, 'v', [run(0.04)], true);
    costs = addRuns(costs, 'v', [run(0.08, 2)], false);
    costs = addRuns(costs, 'v', [run(null, 3)], false);
    expect(costs.v).toMatchObject({ runs: 3, unpricedRuns: 1, last: { usd: 0.04 } });
    expect(costs.v!.usd).toBeCloseTo(0.12);
  });

  it('keeps every record when analyses finish together', async () => {
    await Promise.all(['a', 'b', 'c', 'a'].map((id) => recordAnalysisRuns(id, [run(0.01)], true)));
    expect(local[AI_COST_KEY]).toMatchObject({ a: { runs: 2 }, b: { runs: 1 }, c: { runs: 1 } });
  });

  it('drops the oldest videos past the cap', () => {
    const many = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`v${i}`, { usd: 0, runs: 1, unpricedRuns: 0, at: i + 10 }]));
    const next = addRuns(many, 'new', [run(0.01, 99_999)], true);
    expect(Object.keys(next)).toHaveLength(2000);
    expect(next).toHaveProperty('new');
    expect(next).not.toHaveProperty('v0');
  });
});
