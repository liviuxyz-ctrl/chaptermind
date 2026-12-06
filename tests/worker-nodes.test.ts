import { describe, expect, it } from 'vitest';
import { isLocalOrTailscaleHost, validateBaseUrl } from '../src/shared/ai-client';
import {
  nodeOriginPatternForUrl,
  parseDiscoveredModels,
  pingCustomNode,
} from '../src/shared/ai-routing';
import { DEFAULT_SETTINGS, redactSecrets } from '../src/shared/types';

describe('Local & Tailscale worker node origin/URL rules', () => {
  it('recognizes loopback, Tailscale CGNAT (100.64.0.0/10), *.ts.net, and RFC1918 LAN hosts', () => {
    expect(isLocalOrTailscaleHost('localhost')).toBe(true);
    expect(isLocalOrTailscaleHost('127.0.0.1')).toBe(true);
    expect(isLocalOrTailscaleHost('100.64.0.1')).toBe(true);
    expect(isLocalOrTailscaleHost('100.101.42.9')).toBe(true);
    expect(isLocalOrTailscaleHost('100.127.255.254')).toBe(true);
    expect(isLocalOrTailscaleHost('gpu-box.tail9a21.ts.net')).toBe(true);
    expect(isLocalOrTailscaleHost('192.168.1.50')).toBe(true);
    expect(isLocalOrTailscaleHost('10.0.0.12')).toBe(true);
    expect(isLocalOrTailscaleHost('172.20.1.5')).toBe(true);

    // Public IPs and public domains must NOT be treated as local/Tailscale
    expect(isLocalOrTailscaleHost('100.63.0.1')).toBe(false);
    expect(isLocalOrTailscaleHost('100.128.0.1')).toBe(false);
    expect(isLocalOrTailscaleHost('8.8.8.8')).toBe(false);
    expect(isLocalOrTailscaleHost('evil.example.com')).toBe(false);
  });

  it('normalizes Tailscale and LAN base URLs while rejecting plaintext public http', () => {
    expect(validateBaseUrl('http://100.101.42.9:11434/v1/')).toBe('http://100.101.42.9:11434/v1');
    expect(validateBaseUrl('http://workstation.tail9a21.ts.net:11434/v1')).toBe(
      'http://workstation.tail9a21.ts.net:11434/v1'
    );
    expect(validateBaseUrl('https://workstation.tail9a21.ts.net/v1')).toBe(
      'https://workstation.tail9a21.ts.net/v1'
    );
    expect(() => validateBaseUrl('http://evil.example.com/v1')).toThrow(/https/i);
  });

  it('produces exact Chrome optional_host_permissions origin patterns (port stripped)', () => {
    expect(nodeOriginPatternForUrl('http://localhost:11434/v1')).toBe('http://localhost/*');
    expect(nodeOriginPatternForUrl('http://100.88.12.5:11434/v1')).toBe('http://100.88.12.5/*');
    expect(nodeOriginPatternForUrl('http://gpu.tail123.ts.net:8000/v1')).toBe('http://gpu.tail123.ts.net/*');
    expect(nodeOriginPatternForUrl('https://gpu.tail123.ts.net:8443/v1')).toBe('https://gpu.tail123.ts.net/*');
    expect(nodeOriginPatternForUrl('http://public.example.com/v1')).toBeNull();
    expect(nodeOriginPatternForUrl('javascript:alert(1)')).toBeNull();
  });
});

describe('pingCustomNode & model discovery', () => {
  it('parses OpenAI /v1/models and Ollama /api/tags payloads cleanly', () => {
    expect(
      parseDiscoveredModels({
        data: [{ id: 'qwen2.5:14b' }, { id: 'llama3.2-vision:11b' }, { id: 'qwen2.5:14b' }],
      })
    ).toEqual(['llama3.2-vision:11b', 'qwen2.5:14b']);

    expect(
      parseDiscoveredModels({
        models: [{ name: 'deepseek-r1:32b' }, { model: 'qwen2.5-coder:14b' }],
      })
    ).toEqual(['deepseek-r1:32b', 'qwen2.5-coder:14b']);
  });

  it('sends Bearer token when provided and returns discovered models + latency', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String(((init?.headers ?? {}) as Record<string, string>).Authorization ?? '');
      return new Response(
        JSON.stringify({ data: [{ id: 'qwen2.5:14b' }, { id: 'llama3.2-vision:11b' }] }),
        { status: 200 }
      );
    };

    const res = await pingCustomNode('http://100.101.42.9:11434/v1', {
      apiKey: 'ts-secret-token-9999',
      fetchFn: mockFetch as typeof fetch,
    });
    expect(res.ok).toBe(true);
    expect(res.latencyMs).toBeGreaterThanOrEqual(1);
    expect(res.models).toEqual(['llama3.2-vision:11b', 'qwen2.5:14b']);
    expect(seenUrl).toBe('http://100.101.42.9:11434/v1/models');
    expect(seenAuth).toBe('Bearer ts-secret-token-9999');
  });

  it('scrubs node API keys on error and handles offline timeouts gracefully', async () => {
    const errFetch = async () =>
      new Response('Unauthorized for token ts-super-secret-xyz123', { status: 401 });
    const errRes = await pingCustomNode('http://100.101.42.9:11434/v1', {
      apiKey: 'ts-super-secret-xyz123',
      fetchFn: errFetch as typeof fetch,
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.error).not.toContain('ts-super-secret-xyz123');
    expect(errRes.error).toContain('[redacted]');

    const timeoutFetch = (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          rej(e);
        });
      });
    const toRes = await pingCustomNode('http://100.101.42.9:11434/v1', {
      timeoutMs: 200,
      fetchFn: timeoutFetch as typeof fetch,
    });
    expect(toRes.ok).toBe(false);
    expect(toRes.error).toMatch(/timed out/i);

    const safe = redactSecrets({
      ...DEFAULT_SETTINGS,
      aiRouting: {
        customNodes: [
          {
            id: 'ts1',
            name: 'Tailscale GPU',
            baseUrl: 'http://100.101.42.9:11434/v1',
            model: 'qwen2.5:14b',
            apiKey: 'ts-super-secret-xyz123',
          },
        ],
      },
    });
    expect(safe.aiRouting?.customNodes?.[0]?.apiKey).toBeUndefined();
  });
});
