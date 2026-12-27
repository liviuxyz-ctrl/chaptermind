import { describe, expect, it } from 'vitest';
import {
  AiProviderError,
  callAiProvider,
  callAiProviderDetailed,
  scrubSecret,
  validateBaseUrl,
} from '../src/shared/ai-client';
import { DEFAULT_SETTINGS, redactSecrets, type ExtensionSettings } from '../src/shared/types';

function makeOpenAiSettings(model: string): ExtensionSettings {
  return {
    ...DEFAULT_SETTINGS,
    apiProvider: 'openai',
    apiKey: 'sk-test',
    apiModel: model,
  };
}

describe('direct providers are independent of web tabs', () => {
  it.each([
    ['openai', 'api.openai.com', 'gpt-4.1-mini'],
    ['openrouter', 'openrouter.ai', 'openrouter/free'],
    ['gemini', 'generativelanguage.googleapis.com', 'gemini-2.5-flash'],
    ['anthropic', 'api.anthropic.com', 'claude-sonnet-4-20250514'],
    ['deepseek', 'api.deepseek.com', 'deepseek-chat'],
    ['custom', 'localhost', 'llama3.2'],
  ] as const)('keeps %s on its API for legacy profiles, with and without explicit opt-in', async (apiProvider, host, apiModel) => {
    const destinations: string[] = [];
    for (const webTabsEnabled of [false, true]) {
      const settings = { ...DEFAULT_SETTINGS, aiMode: 'subscription' as const, apiProvider, apiModel,
        apiKey: apiProvider === 'custom' ? '' : 'fixture', webTabsEnabled };
      const result = await callAiProviderDetailed(settings, 'Reply OK', false, async input => {
        destinations.push(new URL(String(input)).hostname);
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: 'OK' }],
          candidates: [{ content: { parts: [{ text: 'OK' }] } }],
          choices: [{ message: { content: 'OK' } }],
        }));
      });
      expect(result.text).toBe('OK');
      expect(result.model).toBe(apiModel);
    }
    expect(destinations).toEqual([host, host]);
  });
});

describe('callAiProvider temperature handling', () => {
  it.each([
    ['gpt-5-mini', false],
    ['o3-mini', false],
    ['gpt-6.1-terra', true],
    ['gpt-6.1-terra-2026-10-01', true],
  ] as const)('omits temperature on the first request for %s', async (model, supportsJson) => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch = async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
        { status: 200 }
      );
    };

    const reply = await callAiProvider(
      makeOpenAiSettings(model),
      'Reply OK',
      true,
      mockFetch as typeof fetch
    );
    expect(reply).toBe('OK');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.temperature).toBeUndefined();
    expect(bodies[0]?.model).toBe(model);
    expect(bodies[0]?.response_format).toEqual(supportsJson ? { type: 'json_object' } : undefined);
  });

  it('retries without temperature if an OpenAI-compatible model rejects temperature 0.2 with HTTP 400', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const mockFetch = async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.",
              type: 'invalid_request_error',
              param: 'temperature',
              code: 'unsupported_value',
            },
          }),
          { status: 400 }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
        { status: 200 }
      );
    };

    const reply = await callAiProvider(
      makeOpenAiSettings('some-future-reasoning-model'),
      'Reply OK',
      false,
      mockFetch as typeof fetch
    );
    expect(reply).toBe('OK');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.temperature).toBe(0.2);
    expect(bodies[1]?.temperature).toBeUndefined();
  });
});

describe('OpenRouter & security hardening in ai-client', () => {
  it('sends OpenRouter fallback models array and attribution headers', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};

    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: 'google/gemma-4-31b-it:free',
          choices: [{ message: { content: 'OK' } }],
        }),
        {
          status: 200,
          headers: { 'x-ratelimit-limit': '50', 'x-ratelimit-remaining': '49' },
        }
      );
    };

    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'openrouter',
      apiKey: 'sk-or-v1-testsecret1234567890',
      openrouterAutoFree: true,
      openrouterFreeOnly: true,
    };

    const res = await callAiProviderDetailed(settings, 'Reply OK', false, mockFetch as typeof fetch, {
      openrouterModels: ['google/gemma-4-31b-it:free', 'openrouter/free'],
    });

    expect(seenUrl).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(seenHeaders.Authorization).toBe('Bearer sk-or-v1-testsecret1234567890');
    expect(seenHeaders['X-Title']).toBe('ChapterMind');
    expect(seenBody.models).toEqual(['google/gemma-4-31b-it:free', 'openrouter/free']);
    expect(res.model).toBe('google/gemma-4-31b-it:free');
    expect(res.rateLimit?.remaining).toBe(49);
  });

  it('refuses paid OpenRouter models when openrouterFreeOnly is enabled', async () => {
    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'openrouter',
      apiKey: 'sk-or-v1-testsecret1234567890',
      apiModel: 'anthropic/claude-sonnet-4',
      openrouterFreeOnly: true,
    };

    await expect(
      callAiProvider(settings, 'hi', false, (() => {
        throw new Error('fetch should not be called');
      }) as unknown as typeof fetch)
    ).rejects.toThrow(/not a free model/i);
  });

  it('retries once on short 429 and throws AiProviderError on long 429', async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'Slow down' } }), {
          status: 429,
          headers: { 'retry-after': '1' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
      });
    };

    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'openrouter',
      apiKey: 'sk-or-v1-testsecret1234567890',
      apiModel: 'openrouter/free',
    };

    const reply = await callAiProvider(settings, 'OK', false, mockFetch as typeof fetch, {
      sleep: async () => {},
    });
    expect(reply).toBe('OK');
    expect(calls).toBe(2);

    const always429 = async () =>
      new Response(JSON.stringify({ error: { message: 'Daily limit exceeded' } }), {
        status: 429,
        headers: { 'retry-after': '3600' },
      });

    await expect(
      callAiProvider(settings, 'OK', false, always429 as typeof fetch, {
        sleep: async () => {},
      })
    ).rejects.toBeInstanceOf(AiProviderError);
  });

  it('sends Gemini key in x-goog-api-key header instead of URL query string', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
        { status: 200 }
      );
    };

    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      apiProvider: 'gemini',
      apiKey: 'AIzaSyFakeKeyForUnitTest123456',
      apiModel: 'gemini-2.5-flash',
    };

    await callAiProvider(settings, 'OK', false, mockFetch as typeof fetch);
    expect(seenUrl).not.toContain('AIzaSy');
    expect(seenHeaders['x-goog-api-key']).toBe('AIzaSyFakeKeyForUnitTest123456');
  });

  it('validates custom base URLs and scrubs secrets', () => {
    expect(validateBaseUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
    expect(validateBaseUrl('https://my-llm.example.com/v1')).toBe('https://my-llm.example.com/v1');
    expect(() => validateBaseUrl('http://evil.example.com/v1')).toThrow(/https/i);
    expect(() => validateBaseUrl('https://user:pass@example.com/v1')).toThrow(/credentials/i);

    expect(scrubSecret('bad key sk-or-v1-supersecretvalue123', 'sk-or-v1-supersecretvalue123')).not.toContain(
      'supersecretvalue123'
    );

    const safe = redactSecrets({
      ...DEFAULT_SETTINGS,
      apiKey: 'secret1',
      githubToken: 'ghp_secret2',
      providerKeys: { openrouter: 'sk-or-secret3' },
    });
    expect(safe.apiKey).toBe('');
    expect(safe.githubToken).toBe('');
    expect(safe.providerKeys).toEqual({});
  });

  it('routes DeepSeek requests to api.deepseek.com and omits temperature for deepseek-reasoner', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ model: 'deepseek-reasoner', choices: [{ message: { content: 'OK' } }] }),
        { status: 200 }
      );
    };

    const chatReply = await callAiProvider(
      { ...DEFAULT_SETTINGS, apiProvider: 'deepseek', apiKey: 'sk-ds-test', apiModel: '' },
      'OK',
      false,
      mockFetch as typeof fetch
    );
    const reasonerReply = await callAiProvider(
      { ...DEFAULT_SETTINGS, apiProvider: 'deepseek', apiKey: 'sk-ds-test', apiModel: 'deepseek-reasoner' },
      'OK',
      false,
      mockFetch as typeof fetch
    );

    expect(chatReply).toBe('OK');
    expect(reasonerReply).toBe('OK');
    expect(calls[0]?.url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(calls[0]?.body.model).toBe('deepseek-chat');
    expect(calls[0]?.body.temperature).toBe(0.2);
    expect(calls[1]?.body.model).toBe('deepseek-reasoner');
    expect(calls[1]?.body.temperature).toBeUndefined();
  });

  it('sends response_format json_object on OpenRouter when expectJson=true and retries without it on HTTP 400', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch = async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'response_format json_object is not supported by this provider' } }),
          { status: 400 }
        );
      }
      return new Response(
        JSON.stringify({ model: 'google/gemma-4-31b-it:free', choices: [{ message: { content: '{"tldr":"ok","chapters":[]}' } }] }),
        { status: 200 }
      );
    };

    const reply = await callAiProvider(
      { ...DEFAULT_SETTINGS, apiProvider: 'openrouter', apiKey: 'sk-or-v1-test1234567890', apiModel: 'google/gemma-4-31b-it:free' },
      'Return JSON',
      true,
      mockFetch as typeof fetch
    );
    expect(reply).toContain('"tldr"');
    expect(bodies[0]?.response_format).toEqual({ type: 'json_object' });
    expect(bodies[0]?.provider).toEqual({ require_parameters: true, allow_fallbacks: true });
    expect(bodies[1]?.response_format).toBeUndefined();
    expect(bodies[1]?.provider).toBeUndefined();
  });
});

describe('callAiProviderDetailed signal option (queue / panel job cancel)', () => {
  it('aborts the in-flight fetch and rejects with a cancel (not a timeout) error', async () => {
    let seenSignal: AbortSignal | undefined;
    const hangingFetch = (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        seenSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const controller = new AbortController();
    const call = callAiProviderDetailed(
      makeOpenAiSettings('gpt-4.1-mini'),
      'Reply OK',
      false,
      hangingFetch as typeof fetch,
      { signal: controller.signal }
    );
    await Promise.resolve();
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError', message: 'AI request cancelled.' });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('does not call fetch at all when the signal is already aborted', async () => {
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    await expect(
      callAiProviderDetailed(
        makeOpenAiSettings('gpt-4.1-mini'),
        'x',
        false,
        (async () => {
          calls += 1;
          return new Response('{}');
        }) as typeof fetch,
        { signal: controller.signal }
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(0);
  });
});
