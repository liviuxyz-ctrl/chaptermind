import type { ExtensionSettings } from './types';
import { DEFAULT_CLAUDE_MODEL, replaceRetiredModel } from './claude-models';
import {
  OPENROUTER_APP_TITLE,
  OPENROUTER_APP_URL,
  OPENROUTER_BASE_URL,
  OPENROUTER_FREE_ROUTER,
  isFreeModelId,
  parseRateLimitHeaders,
  retryDelayMs,
  type RateLimitSnapshot,
} from './openrouter';
import { parseUsage, type TokenUsage } from './ai-cost';
import { parseProviderRateLimitHeaders, type ProviderRateLimit } from './limits';

export interface AiCallOptions {
  /** OpenRouter: ordered fallback chain (first = primary). Overrides settings.apiModel. */
  openrouterModels?: string[];
  /** Max ms to transparently wait on a 429 before giving up (default 20s). */
  maxRateLimitWaitMs?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Aborts the request (user cancel). Rejects with an Error named 'AbortError'. */
  signal?: AbortSignal;
}

export interface AiCallResult {
  text: string;
  /** model that actually answered (as reported by the API when available) */
  model: string;
  rateLimit: RateLimitSnapshot | null;
  /** Provider rate-limit headers of this reply (OpenAI-style or Anthropic), for the Limits tab. */
  headerLimits?: ProviderRateLimit | null;
  /** Billed tokens, when the provider reports them. */
  usage?: TokenUsage | null;
}

/** Error carrying HTTP status & rate-limit info so callers can react (cooldowns, UI). */
export class AiProviderError extends Error {
  status: number;
  resetAt?: number;
  constructor(message: string, status: number, resetAt?: number) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
    this.resetAt = resetAt;
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * True for loopback, Tailscale MagicDNS (*.ts.net), Tailscale CGNAT (100.64.0.0/10),
 * or RFC1918 private LAN hosts where plain http:// to a self-hosted Ollama / LM Studio / vLLM
 * server is legitimate. Public internet hosts still strictly require https://.
 */
export function isLocalOrTailscaleHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (LOCAL_HOSTS.has(h)) return true;
  if (h.endsWith('.ts.net') || h.endsWith('.local')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  return false;
}

/**
 * Only allow https endpoints (http is permitted for localhost, Tailscale, and private LAN model servers only)
 * and refuse credentials embedded in the URL. Returns the normalized base URL without trailing slash.
 */
export function validateBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Custom Base URL is not a valid URL.');
  }
  if (url.username || url.password) {
    throw new Error('Custom Base URL must not contain credentials \u2014 put the key in the API Key field.');
  }
  const isPrivate = isLocalOrTailscaleHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivate)) {
    throw new Error(
      'Custom Base URL must use https:// (plain http is only allowed for localhost, Tailscale, or LAN hosts).'
    );
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

/** Remove any occurrence of the secret from text we surface to the UI. */
export function scrubSecret(text: string, secret: string): string {
  let out = text;
  if (secret && secret.length >= 6) out = out.split(secret).join('[redacted]');
  return out
    .replace(/sk-or-[A-Za-z0-9_-]{8,}/g, 'sk-or-[redacted]')
    .replace(/sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza[redacted]');
}

function modelDisallowsCustomTemperature(model: string): boolean {
  return /^(?:.+\/)?(o[1-9]|gpt-5|deepseek-reasoner)/i.test(model.trim());
}

/** Claude 4.7 and later reject a custom temperature and count thinking against max_tokens. */
function isCurrentClaude(model: string): boolean {
  return /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[5-9]|opus-4-[78])(?:-|$)/i.test(model);
}

function extractApiErrorMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      error?: { message?: string; metadata?: { raw?: string; provider_name?: string } } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string') return parsed.error;
    const base = parsed.error?.message || parsed.message;
    const upstream = parsed.error?.metadata?.raw;
    if (base && upstream && typeof upstream === 'string') return `${base} \u2014 ${upstream.slice(0, 160)}`;
    if (base) return base;
  } catch {
    /* not JSON */
  }
  return raw;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function callAiProvider(
  settings: ExtensionSettings,
  prompt: string,
  expectJson = false,
  fetchFn: typeof fetch = fetch,
  options: AiCallOptions = {}
): Promise<string> {
  const res = await callAiProviderDetailed(settings, prompt, expectJson, fetchFn, options);
  return res.text;
}

export async function callAiProviderDetailed(
  settings: ExtensionSettings,
  prompt: string,
  expectJson = false,
  fetchFn: typeof fetch = fetch,
  options: AiCallOptions = {}
): Promise<AiCallResult> {
  const provider = settings.apiProvider;
  const apiKey = (settings.apiKey ?? '').trim();
  const savedModel = (settings.apiModel ?? '').trim();
  // A custom server may use any name, so its model is never replaced.
  const model = provider === 'custom' ? savedModel : replaceRetiredModel(savedModel);

  if (provider !== 'custom' && !apiKey) {
    throw new Error(`No API key configured for ${provider}. Add one in Settings → AI engine.`);
  }

  const cancelled = () => {
    const err = new Error('AI request cancelled.');
    err.name = 'AbortError';
    return err;
  };
  if (options.signal?.aborted) throw cancelled();
  const controller = new AbortController();
  const timeoutMs = 240_000; // Stronger models think before they answer; the panel waits five minutes.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onCallerAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    if (provider === 'gemini') {
      const targetModel = model || 'gemini-2.5-flash';
      // Key goes in a header (not the query string) so it never lands in URLs / logs.
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        targetModel
      )}:generateContent`;

      const body: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          ...(expectJson ? { responseMimeType: 'application/json' } : {}),
        },
      };

      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
        signal: controller.signal,
        credentials: 'omit',
      });

      if (!res.ok) {
        const errText = scrubSecret(extractApiErrorMessage(await res.text()), apiKey);
        throw new AiProviderError(`Gemini API HTTP ${res.status}: ${errText.slice(0, 300)}`, res.status);
      }

      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (!text) throw new Error('Gemini returned an empty response.');
      // Gemini replies carry no rate-limit headers.
      return { text, model: targetModel, rateLimit: null, headerLimits: null, usage: parseUsage(provider, data) };
    }

    if (provider === 'anthropic') {
      const targetModel = model || DEFAULT_CLAUDE_MODEL;
      const res = await fetchFn('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: targetModel,
          ...(isCurrentClaude(targetModel) ? { max_tokens: 16_000 } : { max_tokens: 4096, temperature: 0.2 }),
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: controller.signal,
        credentials: 'omit',
      });

      if (!res.ok) {
        const errText = scrubSecret(extractApiErrorMessage(await res.text()), apiKey);
        throw new AiProviderError(`Anthropic API HTTP ${res.status}: ${errText.slice(0, 300)}`, res.status);
      }

      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const text =
        data.content?.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('') ?? '';
      if (!text) throw new Error('Anthropic returned an empty response.');
      return {
        text,
        model: targetModel,
        rateLimit: null,
        headerLimits: parseProviderRateLimitHeaders('anthropic', res.headers),
        usage: parseUsage(provider, data),
      };
    }

    // OpenAI-compatible: OpenAI, OpenRouter, DeepSeek, Custom (Ollama, LM Studio, vLLM, ...)
    const isOpenRouter = provider === 'openrouter';
    const isDeepSeek = provider === 'deepseek';
    const baseUrl =
      provider === 'openai'
        ? 'https://api.openai.com/v1'
        : isOpenRouter
          ? OPENROUTER_BASE_URL
          : isDeepSeek
            ? 'https://api.deepseek.com/v1'
            : validateBaseUrl(settings.customBaseUrl || 'http://localhost:11434/v1');

    let modelChain: string[];
    if (isOpenRouter) {
      modelChain = (options.openrouterModels?.length ? options.openrouterModels : [model || OPENROUTER_FREE_ROUTER])
        .map((m) => m.trim())
        .filter(Boolean)
        .slice(0, 3);
      if (settings.openrouterFreeOnly !== false) {
        const paid = modelChain.filter((m) => !isFreeModelId(m));
        if (paid.length) {
          throw new Error(
            `"${paid[0]}" is not a free model. Pick a ":free" model, enable Auto free, or turn off "Free models only" to allow paid models.`
          );
        }
      }
    } else {
      modelChain = [
        model || (provider === 'openai' ? 'gpt-4.1-mini' : isDeepSeek ? 'deepseek-chat' : 'llama3.2'),
      ];
    }
    const primaryModel = modelChain[0]!;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (isOpenRouter) {
      headers['HTTP-Referer'] = OPENROUTER_APP_URL;
      headers['X-Title'] = OPENROUTER_APP_TITLE;
    }

    const sendChatCompletion = (includeTemperature: boolean, includeJsonFormat: boolean) => {
      const payload: Record<string, unknown> = {
        messages: [{ role: 'user', content: prompt }],
      };
      if (isOpenRouter && modelChain.length > 1) {
        payload.models = modelChain; // native OpenRouter fallback routing
      } else {
        payload.model = primaryModel;
      }
      if (includeTemperature) payload.temperature = 0.2;
      if (includeJsonFormat && (isOpenRouter || provider === 'openai' || isDeepSeek)) {
        payload.response_format = { type: 'json_object' };
        if (isOpenRouter) {
          payload.provider = { require_parameters: true, allow_fallbacks: true };
        }
      }
      return fetchFn(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
        credentials: 'omit',
      });
    };

    const sleep = options.sleep ?? defaultSleep;
    const maxWait = options.maxRateLimitWaitMs ?? 20_000;
    // Terra supports JSON responses, but rejects a custom temperature on the default route.
    // Send the requested format on the first attempt without a known HTTP 400 round trip.
    const omitSampling = modelDisallowsCustomTemperature(primaryModel);
    const terra = /^(?:openai\/)?gpt-6\.1-terra(?:-\d{4}-\d{2}-\d{2})?$/i.test(primaryModel);
    let allowTemp = !omitSampling && !terra;
    let useJsonFormat = Boolean(expectJson) && !omitSampling;
    let res: Response | null = null;
    let lastErrText = '';

    for (let attempt = 0; attempt < 4; attempt++) {
      res = await sendChatCompletion(allowTemp, useJsonFormat);
      if (res.ok) break;

      lastErrText = scrubSecret(extractApiErrorMessage(await res.text()), apiKey);

      // Model rejects custom temperature \u2192 retry once without it.
      if (res.status === 400 && allowTemp && /temperature/i.test(lastErrText)) {
        allowTemp = false;
        continue;
      }
      // Model rejects response_format json_object (400) or no endpoint supports it (404) -> retry once without it.
      if (
        useJsonFormat &&
        ((res.status === 400 && /response_format|json_object|json mode/i.test(lastErrText)) ||
          (isOpenRouter && res.status === 404 && /parameter/i.test(lastErrText)))
      ) {
        useJsonFormat = false;
        continue;
      }
      // Rate limited: wait briefly if the reset is near, otherwise surface a clear error.
      if (res.status === 429) {
        const wait = retryDelayMs(res.headers);
        const resetAt = wait !== null ? Date.now() + wait : Date.now() + 60_000;
        if (attempt < 2 && wait !== null && wait <= maxWait) {
          await sleep(wait + 250);
          continue;
        }
        if (attempt < 1 && wait === null) {
          await sleep(3_000); // upstream free provider hiccup \u2014 one quick retry
          continue;
        }
        throw new AiProviderError(
          `${isOpenRouter ? 'OpenRouter' : 'API'} rate limit reached (HTTP 429). ${lastErrText.slice(0, 220)}`,
          429,
          resetAt
        );
      }
      // Transient upstream failures: one retry with backoff.
      if ([408, 500, 502, 503, 504].includes(res.status) && attempt < 2) {
        await sleep(1_500 * (attempt + 1));
        continue;
      }
      if (isOpenRouter && res.status === 402) {
        throw new AiProviderError(
          'OpenRouter says the account has insufficient credits or a negative balance (HTTP 402). Free models still need a non-negative balance.',
          402
        );
      }
      if (isOpenRouter && res.status === 401) {
        throw new AiProviderError('OpenRouter rejected the API key (HTTP 401). Check it at openrouter.ai/keys.', 401);
      }
      if (isDeepSeek && res.status === 402) {
        throw new AiProviderError(
          'DeepSeek returned HTTP 402 (Insufficient Balance). Top up credits at platform.deepseek.com.',
          402
        );
      }
      if (isDeepSeek && res.status === 401) {
        throw new AiProviderError('DeepSeek rejected the API key (HTTP 401). Check it at platform.deepseek.com/api_keys.', 401);
      }
      throw new AiProviderError(
        `API HTTP ${res.status} (${isOpenRouter ? 'OpenRouter' : isDeepSeek ? 'DeepSeek' : baseUrl}): ${lastErrText.slice(0, 300)}`,
        res.status
      );
    }

    if (!res || !res.ok) {
      throw new AiProviderError(`API request failed: ${lastErrText.slice(0, 300)}`, res?.status ?? 0);
    }

    const data = (await res.json()) as {
      model?: string;
      error?: { message?: string; code?: number };
      choices?: Array<{
        message?: { content?: string | Array<{ type?: string; text?: string }> | null };
        finish_reason?: string;
        error?: { message?: string };
      }>;
    };
    if (data.error) {
      throw new AiProviderError(
        `API error: ${scrubSecret(String(data.error.message ?? 'unknown'), apiKey).slice(0, 300)}`,
        Number(data.error.code) || 500
      );
    }
    const choice = data.choices?.[0];
    if (choice?.error?.message) {
      throw new AiProviderError(`Model error: ${choice.error.message.slice(0, 300)}`, 502);
    }
    const usedModel = typeof data.model === 'string' && data.model ? data.model : primaryModel;
    const rawContent = choice?.message?.content;
    const text =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
          : '';
    if (!text.trim()) {
      throw new AiProviderError(`API returned an empty completion (${usedModel}).`, 502);
    }
    return {
      text,
      model: usedModel,
      rateLimit: parseRateLimitHeaders(res.headers),
      headerLimits: parseProviderRateLimitHeaders(provider, res.headers),
      usage: parseUsage(provider, data),
    };
  } catch (err) {
    if (options.signal?.aborted) throw cancelled();
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`AI API request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
