import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings, type KnowledgeEntry } from '../src/shared/types';
import { AI_TASK_SLOTS, resolveTaskSettings } from '../src/shared/ai-routing';
import { callAiProvider } from '../src/shared/ai-client';
import { cloudSyncPushExecutor, ragIndexAllExecutor } from '../src/background/services/bulk-jobs';
import { kbSync } from '../src/background/services/kb-sync';
import { workerInferenceFetch } from '../src/background/services/worker-inference';
import type { JobView } from '../src/shared/job-store';
import { runAi } from '../src/background/services/ai';
import { openrouterHandlers } from '../src/background/handlers/openrouter';
import { settingsHandlers } from '../src/background/handlers/settings';
import { bridgeHandlers } from '../src/background/handlers/bridge';
import { createFrameArtifact } from '../src/background/handlers/frame-artifact';
import { runSearchIndexNovelty } from '../src/background/services/novelty-rag';
import { loadSettings, saveSettings, SETTINGS_STORAGE_KEY } from '../src/background/services/settings-store';
import { isAiEngineConfigured } from '../src/sidepanel/ui-logic';

const local = 'http://127.0.0.1:11434/v1';
const remote = 'https://remote.invalid/v1';
const node = { id: 'my-node', name: 'Test node', model: 'test-model', baseUrl: local, supportsVision: true };
const enabled: ExtensionSettings = {
  ...DEFAULT_SETTINGS, aiLocalOnly: true, apiProvider: 'openai', apiKey: 'fixture', apiModel: 'test-model',
  ragEnabled: true, ragEndpointUrl: remote, frameArtifactsEnabled: true,
};
const reply = () => Response.json({ choices: [{ message: { content: 'ok' } }] });
const network = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => {
  throw new Error('Unexpected request');
});
const tabs = vi.fn(async () => []);
let data: Record<string, unknown>;
beforeEach(() => {
  network.mockClear();
  tabs.mockClear();
  data = { [SETTINGS_STORAGE_KEY]: structuredClone(enabled) };
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: structuredClone(data[key]) }),
        set: async (patch: Record<string, unknown>) => Object.assign(data, structuredClone(patch)),
      },
      session: { get: async () => ({ chaptermind_bridge_task: { chatgpt: {
        provider: 'chatgpt', kind: 'ask_kb', id: 'queued', prompt: 'private', createdAt: Date.now(),
      } } }) },
    },
    tabs: { query: tabs },
    runtime: { sendMessage: async () => {} },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('CM-118 loopback-only AI', () => {
  it('blocks bulk indexing and implicit embeddings on sync push, including resumed jobs', async () => {
    for (const executor of [cloudSyncPushExecutor, ragIndexAllExecutor]) {
      await expect(executor.plan({})).rejects.toThrow('Local-only');
      await expect(executor.runBatch({
        job: { origin: new URL(remote).origin } as JobView, items: ['v1'], signal: new AbortController().signal,
      })).rejects.toThrow('Local-only');
    }
    await expect(cloudSyncPushExecutor.finalize!({
      job: { origin: new URL(remote).origin } as JobView, signal: new AbortController().signal,
    })).rejects.toThrow('Local-only');
    for (const endpoint of ['index', 'sync/push', 'search', 'frame-artifact']) {
      await expect(workerInferenceFetch(remote + '/' + endpoint)).rejects.toThrow('Local-only');
    }
    expect(network).not.toHaveBeenCalled();
  });

  it('keeps stale auto-index work pending without spending a retry after the switch changes', async () => {
    const entry = {
      videoId: 'cmPilot0001', title: 'Fixture', channelName: 'Sample', tldr: 'Private abstract',
      tags: [], entities: [], chapters: [], keyTakeaways: [], cleanedTranscript: [],
    } as unknown as KnowledgeEntry;
    const stale = { ...enabled, aiLocalOnly: false, ragAutoIndex: true };
    expect(await kbSync.syncEntry(entry, stale)).toBe('queued');
    expect(await kbSync.outboxStatus()).toMatchObject({ pending: 1, nextAttemptAt: null, lastError: null });
    expect(network).not.toHaveBeenCalled();
  });

  it('blocks every hosted default and task override before provider discovery or inference', async () => {
    for (const apiProvider of ['openrouter', 'openai', 'gemini', 'anthropic', 'deepseek', 'custom'] as const) {
      const settings = { ...enabled, apiProvider, customBaseUrl: remote };
      await expect(runAi(settings, 'private', false)).rejects.toThrow('Local-only');
      await expect(callAiProvider(settings, 'private')).rejects.toThrow('Local-only');
    }
    for (const { slot } of AI_TASK_SLOTS) {
      const settings: ExtensionSettings = { ...enabled, apiProvider: 'custom', customBaseUrl: local,
        aiRouting: { routes: { [slot]: { provider: 'openrouter', model: 'vision', allowPaidOpenRouter: true } } } };
      await expect(runAi(settings, 'private', false, 'any', undefined, slot)).rejects.toThrow('Local-only');
    }
    expect(network).not.toHaveBeenCalled();
  });

  it('blocks public, LAN, Tailscale, local lookalikes and credentials before node probes', async () => {
    for (const baseUrl of [remote, 'http://100.64.0.3/v1', 'http://192.168.0.1', 'https://gpu.ts.net',
      'https://localhost.invalid', 'http://box.local', 'https://localhost@remote.invalid', '', 'file:///local']) {
      const settings: ExtensionSettings = { ...enabled, aiRouting: {
        routes: { chapters: { nodeId: node.id } }, customNodes: [{ ...node, baseUrl }],
      } };
      expect(isAiEngineConfigured(settings)).toBe(false);
      await expect(runAi(settings, 'private', false, 'any', undefined, 'chapters')).rejects.toThrow();
      const probe = await settingsHandlers.NODE_PING({ type: 'NODE_PING', baseUrl });
      expect(probe.ok).toBe(false);
    }
    expect(network).not.toHaveBeenCalled();
  });

  it('rejects missing, disabled, incompatible and sleeping nodes without any fallback', async () => {
    for (const customNodes of [[], [{ ...node, enabled: false }], [{ ...node, supportsVision: false }]]) {
      const settings: ExtensionSettings = { ...enabled, aiRouting: { routes: { visionOcr: { nodeId: node.id } }, customNodes } };
      await expect(resolveTaskSettings(settings, 'visionOcr')).rejects.toThrow('Local-only');
    }
    const settings: ExtensionSettings = { ...enabled, aiRouting: { routes: { chapters: { nodeId: node.id } }, customNodes: [node] } };
    expect(isAiEngineConfigured(settings)).toBe(true);
    network.mockRejectedValueOnce(new Error('asleep'));
    await expect(runAi(settings, 'private', false, 'any', undefined, 'chapters')).rejects.toThrow('unavailable');
    expect(network).toHaveBeenCalledTimes(1);
    expect(network).toHaveBeenCalledWith(local + '/models', expect.objectContaining({ method: 'GET', redirect: 'error' }));
  });

  it('runs approved nodes and retries only the same loopback URL with redirects refused', async () => {
    const settings: ExtensionSettings = { ...enabled, aiRouting: { routes: { chapters: { nodeId: node.id } }, customNodes: [node] } };
    network.mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(new Response('temperature unsupported', { status: 400 }))
      .mockResolvedValueOnce(reply());
    await expect(runAi(settings, 'private', false, 'any', undefined, 'chapters')).resolves.toMatchObject({ text: 'ok' });
    expect(network.mock.calls.map(([url]) => url)).toEqual([local + '/models', local + '/chat/completions', local + '/chat/completions']);
    for (const [, init] of network.mock.calls) {
      expect(init?.redirect).toBe('error');
      expect(init?.headers).not.toHaveProperty('Authorization');
    }
    for (const customBaseUrl of ['http://localhost:11434/v1', 'https://[::1]:8000/v1']) {
      network.mockResolvedValueOnce(reply());
      await callAiProvider({ ...enabled, apiProvider: 'custom', customBaseUrl }, 'private');
      expect(network).toHaveBeenLastCalledWith(customBaseUrl + '/chat/completions', expect.objectContaining({ redirect: 'error' }));
    }
  });

  it('rechecks the saved policy after provider errors and ignores stale caller opt-outs', async () => {
    const stale = { ...enabled, aiLocalOnly: false };
    await expect(openrouterHandlers.TEST_API_CONNECTION({ type: 'TEST_API_CONNECTION', settings: stale })).rejects.toThrow('Local-only');
    expect(network).not.toHaveBeenCalled();
    data[SETTINGS_STORAGE_KEY] = stale;
    network.mockImplementationOnce(async () => {
      data[SETTINGS_STORAGE_KEY] = enabled;
      return new Response('temperature unsupported', { status: 400 });
    });
    await expect(runAi(stale, 'private', false)).rejects.toThrow('Local-only');
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('hides queued subscription prompts and refuses frame and novelty Worker requests', async () => {
    await expect(bridgeHandlers.START_SUBSCRIPTION_BRIDGE({
      type: 'START_SUBSCRIPTION_BRIDGE', kind: 'ask_kb', question: 'private', provider: 'chatgpt',
    })).rejects.toThrow('Local-only');
    expect(await bridgeHandlers.GET_BRIDGE_TASK({ type: 'GET_BRIDGE_TASK' }, {
      sender: {}, fromExtensionPage: false, bridgeProvider: 'chatgpt', senderContext: { kind: 'ai-bridge', provider: 'chatgpt' },
    })).toEqual({ task: null, bridgePillEnabled: false });
    expect(tabs).not.toHaveBeenCalled();
    for (const mode of ['ocr', 'diagram'] as const) {
      expect(await createFrameArtifact({ mode, videoId: 'cmPilot0001', timeSec: 1, dataUrl: 'fixture' }))
        .toMatchObject({ ok: false, code: 'disabled', error: expect.stringContaining('Local-only') });
    }
    const meta = { videoId: 'cmPilot0001', title: 'Clip', url: '', channelName: '', channelUrl: '', description: '', durationSec: 60 };
    expect(await runSearchIndexNovelty(enabled, { meta, transcript: [] }, 1)).toEqual({ ok: false, reason: 'rag-disabled' });
    expect(network).not.toHaveBeenCalled();
  });

  it('persists concurrent changes, rejects invalid flags and keeps the policy out of imported settings', async () => {
    data[SETTINGS_STORAGE_KEY] = {};
    expect((await loadSettings()).aiLocalOnly).toBeFalsy();
    await Promise.all([saveSettings({ aiLocalOnly: true }), saveSettings({ apiModel: 'another' })]);
    await settingsHandlers.SETTINGS_IMPORT({ type: 'SETTINGS_IMPORT', settings: { aiLocalOnly: false } });
    await settingsHandlers.SETTINGS_SAVE({ type: 'SETTINGS_SAVE', settings: { aiLocalOnly: false } }, {
      sender: {}, fromExtensionPage: false, bridgeProvider: undefined, senderContext: { kind: 'youtube' },
    });
    await saveSettings({ aiLocalOnly: null as unknown as boolean });
    expect(await loadSettings()).toMatchObject({ aiLocalOnly: true, apiModel: 'another' });
    await saveSettings({ aiLocalOnly: false });
    expect((await loadSettings()).aiLocalOnly).toBe(false);
    expect(network).not.toHaveBeenCalled();
  });

  it('keeps the existing hosted fallback when the switch is off', async () => {
    const before: ExtensionSettings = { ...enabled, aiLocalOnly: false,
      aiRouting: { routes: { chapters: { nodeId: node.id } }, customNodes: [node] } };
    data[SETTINGS_STORAGE_KEY] = before;
    network.mockRejectedValueOnce(new Error('asleep')).mockResolvedValueOnce(reply());
    await expect(runAi(before, 'fixture', false, 'any', undefined, 'chapters')).resolves.toMatchObject({ text: 'ok' });
    expect(network.mock.calls.map(([url]) => url)).toEqual([local + '/models', 'https://api.openai.com/v1/chat/completions']);
  });
});

describe('OpenRouter sidepanel startup', () => {
  const models = (forceRefresh = false) => openrouterHandlers.OPENROUTER_MODELS({ type: 'OPENROUTER_MODELS', forceRefresh });
  const status = (forceRefresh = false) => openrouterHandlers.OPENROUTER_STATUS({
    type: 'OPENROUTER_STATUS', apiKey: 'fixture-catalog', forceRefresh,
  });

  it('reads only local usage and the model cache, including on cold start and expiry', async () => {
    data[SETTINGS_STORAGE_KEY] = { ...enabled, aiLocalOnly: false };
    expect((await models()).models).toEqual([]);
    const cached = [{ id: 'fixture/model:free' }];
    data.chaptermind_or_free_models = { models: cached, fetchedAt: 1 };
    expect(await models()).toMatchObject({ models: cached, stale: true });
    expect(await status()).toMatchObject({ hasKey: true, keyInfo: null });
    expect(network).not.toHaveBeenCalled();
    network.mockResolvedValueOnce(Response.json({ data: [{ id: 'fixture/new:free', context_length: 32000 }] }));
    expect((await models(true)).models[0]?.id).toBe('fixture/new:free');
    expect((await models()).models[0]?.id).toBe('fixture/new:free');
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]?.[0]).toBe('https://openrouter.ai/api/v1/models');
  });

  it('keeps explicit refresh offline under local-only policy', async () => {
    await expect(models(true)).rejects.toThrow('Local-only');
    await status(true);
    expect(network).not.toHaveBeenCalled();
  });
});
