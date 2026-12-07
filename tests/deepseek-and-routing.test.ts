import { describe, expect, it } from 'vitest';
import { callAiProviderDetailed } from '../src/shared/ai-client';
import {
  isVisionCapableModel,
  probeLocalNodeHealth,
  resolveTaskSettings,
} from '../src/shared/ai-routing';
import { DEFAULT_SETTINGS, redactSecrets, type ExtensionSettings } from '../src/shared/types';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DeepSeek provider (direct API)', () => {
  it('calls https://api.deepseek.com/v1/chat/completions with temperature & json format for deepseek-chat', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    let capturedAuth = '';

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      return mockJsonResponse({
        model: 'deepseek-chat',
        choices: [{ message: { content: '{"ok":true}' } }],
      });
    };

    const s: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'deepseek',
      apiKey: 'sk-deepseek-test-123456',
      apiModel: 'deepseek-chat',
    };
    const res = await callAiProviderDetailed(s, 'Return JSON', true, fakeFetch);
    expect(res.text).toBe('{"ok":true}');
    expect(res.model).toBe('deepseek-chat');
    expect(capturedUrl).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(capturedAuth).toBe('Bearer sk-deepseek-test-123456');
    expect(capturedBody.temperature).toBe(0.2);
    expect(capturedBody.response_format).toEqual({ type: 'json_object' });
  });

  it('omits temperature for deepseek-reasoner (reasoning model constraint)', async () => {
    let capturedBody: Record<string, unknown> = {};
    const fakeFetch: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return mockJsonResponse({
        model: 'deepseek-reasoner',
        choices: [{ message: { content: 'Reasoned synthesis answer.' } }],
      });
    };

    const s: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'deepseek',
      apiKey: 'sk-deepseek-test-123456',
      apiModel: 'deepseek-reasoner',
    };
    const res = await callAiProviderDetailed(s, 'Compare two talks', false, fakeFetch);
    expect(res.text).toBe('Reasoned synthesis answer.');
    expect('temperature' in capturedBody).toBe(false);
  });
});

describe('Per-task Multi-AI Routing & Local Ollama Auto-Fallback', () => {
  it('blocks text-only DeepSeek models on visionOcr while allowing multimodal vision models', () => {
    expect(isVisionCapableModel('deepseek', 'deepseek-chat')).toBe(false);
    expect(isVisionCapableModel('deepseek', 'deepseek-reasoner')).toBe(false);
    expect(isVisionCapableModel('openrouter', 'deepseek/deepseek-r1')).toBe(false);
    expect(isVisionCapableModel('gemini', 'gemini-2.5-flash')).toBe(true);
    expect(isVisionCapableModel('openrouter', 'anthropic/claude-sonnet-4')).toBe(true);
    expect(
      isVisionCapableModel('custom', 'qwen2.5-vl:7b', {
        id: 'n1',
        name: 'Ollama',
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen2.5-vl:7b',
        supportsVision: true,
      })
    ).toBe(true);
  });

  it('allows per-slot paid OpenRouter model for diagramSvg while keeping bulk chapters locked to free', async () => {
    const base: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'openrouter',
      apiKey: 'sk-or-test-key-123456',
      openrouterAutoFree: true,
      openrouterFreeOnly: true,
      aiRouting: {
        routes: {
          diagramSvg: {
            provider: 'openrouter',
            model: 'anthropic/claude-sonnet-4',
            allowPaidOpenRouter: true,
          },
        },
      },
    };

    const bulk = await resolveTaskSettings(base, 'chapters');
    expect(bulk.settings.openrouterFreeOnly).toBe(true);
    expect(bulk.settings.openrouterAutoFree).toBe(true);

    const svg = await resolveTaskSettings(base, 'diagramSvg');
    expect(svg.fellBack).toBe(false);
    expect(svg.settings.apiProvider).toBe('openrouter');
    expect(svg.settings.apiModel).toBe('anthropic/claude-sonnet-4');
    expect(svg.settings.openrouterAutoFree).toBe(false);
    expect(svg.settings.openrouterFreeOnly).toBe(false);
  });

  it('routes to Local Ollama when /models health check succeeds and falls back to cloud when asleep', async () => {
    const base: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'openrouter',
      apiKey: 'sk-or-test-key-123456',
      aiRouting: {
        customNodes: [
          {
            id: 'ollama1',
            name: 'Local Ollama',
            baseUrl: 'http://localhost:11434/v1',
            model: 'qwen2.5:14b',
            supportsVision: false,
            apiKey: 'local-secret',
            enabled: true,
          },
        ],
        routes: {
          chapters: { nodeId: 'ollama1' },
          visionOcr: { nodeId: 'ollama1' },
        },
      },
    };

    // Online Ollama -> routes to local custom endpoint
    const online = await resolveTaskSettings(base, 'chapters', {
      checkNodeHealth: async () => true,
    });
    expect(online.fellBack).toBe(false);
    expect(online.settings.apiProvider).toBe('custom');
    expect(online.settings.customBaseUrl).toBe('http://localhost:11434/v1');
    expect(online.settings.apiModel).toBe('qwen2.5:14b');

    // Offline Ollama -> falls back cleanly to OpenRouter
    const offline = await resolveTaskSettings(base, 'chapters', {
      checkNodeHealth: async () => false,
    });
    expect(offline.fellBack).toBe(true);
    expect(offline.settings.apiProvider).toBe('openrouter');
    expect(offline.fallbackReason).toContain('unreachable');

    // Vision slot rejects non-vision Ollama node
    const vis = await resolveTaskSettings(base, 'visionOcr', {
      checkNodeHealth: async () => true,
    });
    expect(vis.fellBack).toBe(true);
    expect(vis.fallbackReason).toContain('Vision');

    // Secrets on custom nodes are stripped by redactSecrets
    const redacted = redactSecrets(base);
    expect(redacted.aiRouting?.customNodes?.[0]?.apiKey).toBeUndefined();
  });

  it('probeLocalNodeHealth returns true on 200 and false on error or invalid URL', async () => {
    expect(
      await probeLocalNodeHealth('http://localhost:11434/v1', 500, async () => mockJsonResponse({ data: [] }, 200))
    ).toBe(true);
    expect(
      await probeLocalNodeHealth('http://localhost:11434/v1', 500, async () => {
        throw new Error('ECONNREFUSED');
      })
    ).toBe(false);
    expect(await probeLocalNodeHealth('http://example.com/v1', 500)).toBe(false);
  });
});
