import { describe, expect, it } from 'vitest';
import {
  FREE_MODEL_RPM,
  FREE_TIER_DAILY_LIMIT,
  OPENROUTER_FREE_ROUTER,
  PAID_TIER_DAILY_LIMIT,
  buildAutoFreeCandidates,
  checkBudget,
  effectiveDailyLimit,
  emptyUsage,
  estimateParamsB,
  isFreeModelId,
  looksLikeOpenRouterKey,
  normalizeModels,
  parseRateLimitHeaders,
  rankFreeModels,
  recordRequest,
  retryDelayMs,
  rollUsage,
} from '../src/shared/openrouter';

describe('OpenRouter free model discovery & ranking', () => {
  it('recognizes free model IDs and the free router', () => {
    expect(isFreeModelId('openrouter/free')).toBe(true);
    expect(isFreeModelId('google/gemma-4-31b-it:free')).toBe(true);
    expect(isFreeModelId('openai/gpt-4.1-mini')).toBe(false);
    expect(isFreeModelId('anthropic/claude-sonnet-4')).toBe(false);
  });

  it('estimates parameter count from model IDs', () => {
    expect(estimateParamsB('google/gemma-4-31b-it:free')).toBe(31);
    expect(estimateParamsB('nvidia/nemotron-3-ultra-550b-a55b:free')).toBe(550);
    expect(estimateParamsB('liquid/lfm-3-1.7b:free')).toBe(1.7);
    expect(estimateParamsB('openrouter/free')).toBeNull();
  });

  it('filters out non-text, excluded, paid, and short-context models and ranks stronger models higher', () => {
    const raw = {
      data: [
        {
          id: 'openrouter/free',
          name: 'Free Router',
          context_length: 200000,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['response_format'],
        },
        {
          id: 'scaledown/toolcall:free',
          name: 'Toolcall Only',
          context_length: 1000000,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        },
        {
          id: 'google/lyria-3-pro-preview',
          name: 'Music Model',
          context_length: 1048576,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['audio'] },
        },
        {
          id: 'openai/gpt-4.1',
          name: 'Paid Model',
          context_length: 1000000,
          pricing: { prompt: '0.000002', completion: '0.000008' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        },
        {
          id: 'liquid/lfm-3-1.7b:free',
          name: 'Tiny 1.7B',
          context_length: 262144,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['response_format'],
        },
        {
          id: 'nvidia/nemotron-3-ultra-550b-a55b:free',
          name: 'Nemotron Ultra 550B',
          context_length: 1000000,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['temperature'],
        },
        {
          id: 'google/gemma-4-31b-it:free',
          name: 'Gemma 4 31B',
          context_length: 262144,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['response_format'],
        },
      ],
    };

    const ranked = rankFreeModels(normalizeModels(raw));
    const ids = ranked.map((m) => m.id);

    expect(ids).not.toContain('openrouter/free');
    expect(ids).not.toContain('scaledown/toolcall:free');
    expect(ids).not.toContain('google/lyria-3-pro-preview');
    expect(ids).not.toContain('openai/gpt-4.1');
    expect(ids).toEqual([
      'google/gemma-4-31b-it:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'liquid/lfm-3-1.7b:free',
    ]);

    const chain = buildAutoFreeCandidates(ranked);
    expect(chain).toEqual([
      'google/gemma-4-31b-it:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      OPENROUTER_FREE_ROUTER,
    ]);
    expect(chain.every(isFreeModelId)).toBe(true);
  });
});

describe('OpenRouter rate limits & daily budget', () => {
  it('parses X-RateLimit-* headers and Retry-After', () => {
    const h = new Headers({
      'x-ratelimit-limit': '50',
      'x-ratelimit-remaining': '12',
      'x-ratelimit-reset': '1796400000000',
    });
    expect(parseRateLimitHeaders(h)).toEqual({
      limit: 50,
      remaining: 12,
      resetAt: 1796400000000,
    });

    const retryH = new Headers({ 'retry-after': '15' });
    expect(retryDelayMs(retryH, 1000)).toBe(15_000);
  });

  it('computes effective daily limit from tier and personal cap', () => {
    expect(effectiveDailyLimit(0, null)).toBe(FREE_TIER_DAILY_LIMIT);
    expect(effectiveDailyLimit(0, { isFreeTier: true })).toBe(FREE_TIER_DAILY_LIMIT);
    expect(effectiveDailyLimit(0, { isFreeTier: false })).toBe(PAID_TIER_DAILY_LIMIT);
    expect(effectiveDailyLimit(20, { isFreeTier: true })).toBe(20);
    expect(effectiveDailyLimit(200, { isFreeTier: true })).toBe(FREE_TIER_DAILY_LIMIT);
    expect(effectiveDailyLimit(200, { isFreeTier: false })).toBe(200);
  });

  it('blocks when daily limit or cooldown is reached, and paces RPM', () => {
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    let usage = emptyUsage(now);

    // Cooldown active
    const cooling = { ...usage, cooldownUntil: now + 30_000 };
    expect(checkBudget(cooling, 50, now).ok).toBe(false);

    // Daily limit hit
    const maxed = { ...usage, requests: 50 };
    expect(checkBudget(maxed, 50, now).ok).toBe(false);

    // RPM pacing
    for (let i = 0; i < FREE_MODEL_RPM; i++) {
      usage = recordRequest(usage, { ok: true, model: 'google/gemma-4-31b-it:free' }, now + i * 100);
    }
    const paced = checkBudget(usage, 50, now + 10_000);
    expect(paced.ok).toBe(true);
    if (paced.ok) {
      expect(paced.waitMs).toBeGreaterThan(40_000);
    }

    // Rolls over at next UTC day
    const nextDay = now + 24 * 60 * 60 * 1000;
    const rolled = rollUsage(maxed, nextDay);
    expect(rolled.requests).toBe(0);
    expect(checkBudget(rolled, 50, nextDay).ok).toBe(true);
  });

  it('validates OpenRouter key prefix format', () => {
    expect(looksLikeOpenRouterKey('sk-or-v1-1234567890abcdef1234')).toBe(true);
    expect(looksLikeOpenRouterKey('sk-proj-1234567890abcdef')).toBe(false);
    expect(looksLikeOpenRouterKey('')).toBe(false);
  });
});
