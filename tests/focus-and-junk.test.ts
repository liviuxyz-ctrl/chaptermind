import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SMART_JUNK_RULES,
  buildSmartJunkPromptRules,
  evaluateFeedCardForFocus,
  resolveSmartJunkAction,
} from '../src/shared/focus-filter';
import { buildDeepSkipScanPrompt } from '../src/shared/prompts';
import { DEFAULT_SPACES } from '../src/shared/spaces';
import type { VideoMetadata } from '../src/shared/types';

describe('Work / Learning Focus Mode feed card evaluation', () => {
  const devSpace = DEFAULT_SPACES.find((s) => s.id === 'dev')!;

  it('leaves every card visible when mode is off', () => {
    const res = evaluateFeedCardForFocus(
      { title: 'Minecraft 100 Days Hardcore Survival', channel: 'GamerX', isShort: true },
      devSpace,
      'off',
      true
    );
    expect(res.action).toBe('show');
  });

  it('dims blocked gaming / clickbait cards in soft mode and hides them in strict mode', () => {
    const soft = evaluateFeedCardForFocus(
      { title: 'GTA 6 Trailer Breakdown & Gameplay Leaks', channel: 'GameDaily' },
      devSpace,
      'soft'
    );
    expect(soft.action).toBe('dim');
    expect(soft.reason.toLowerCase()).toContain('gta');

    const strict = evaluateFeedCardForFocus(
      { title: 'Minecraft Hardcore Episode 12', channel: 'BlockCraft' },
      devSpace,
      'strict'
    );
    expect(strict.action).toBe('hide');
    expect(strict.reason.toLowerCase()).toContain('minecraft');
  });

  it('keeps on-topic Space videos crisp in strict mode', () => {
    const res = evaluateFeedCardForFocus(
      { title: 'Production Cloudflare Workers + AI Coding Agents Architecture', channel: 'Cloudflare Dev' },
      devSpace,
      'strict'
    );
    expect(res.action).toBe('show');
  });

  it('respects hideShorts flag in soft and strict modes', () => {
    const hidden = evaluateFeedCardForFocus(
      { title: 'Quick TypeScript trick', isShort: true },
      devSpace,
      'strict',
      true
    );
    expect(hidden.action).toBe('hide');
    expect(hidden.reason).toBe('YouTube Shorts');

    const kept = evaluateFeedCardForFocus(
      { title: 'Quick TypeScript trick', isShort: true },
      devSpace,
      'strict',
      false
    );
    expect(kept.action).toBe('show');
  });
});

describe('Smart Junk vs Personality filter', () => {
  it('defaults jokesHumor to keep so good jokes are NEVER blindly skipped', () => {
    expect(DEFAULT_SMART_JUNK_RULES.jokesHumor).toBe('keep');
    const action = resolveSmartJunkAction(
      { category: 'filler', description: 'Funny joke and brief banter with audience', source: 'ai' },
      DEFAULT_SMART_JUNK_RULES
    );
    expect(action).toBe('keep');
  });

  it('skips fake retention hooks and boilerplate setup by default, while tangents default to suggest', () => {
    expect(
      resolveSmartJunkAction(
        { category: 'hook', description: 'Wait until the end for #4', source: 'ai' },
        DEFAULT_SMART_JUNK_RULES
      )
    ).toBe('skip');

    expect(
      resolveSmartJunkAction(
        { category: 'filler', description: 'Repetitive npm init boilerplate setup steps', source: 'ai' },
        DEFAULT_SMART_JUNK_RULES
      )
    ).toBe('skip');

    expect(
      resolveSmartJunkAction(
        { category: 'filler', description: 'Side story about deploying in 2019', source: 'ai' },
        DEFAULT_SMART_JUNK_RULES
      )
    ).toBe('suggest');
  });

  it('injects joke preservation and per-Space custom ignore phrases into Deep Scan prompts', () => {
    const rulesText = buildSmartJunkPromptRules(DEFAULT_SMART_JUNK_RULES, [
      'version 0.4 changelog',
      'crypto sponsors',
    ]);
    expect(rulesText).toContain('KEEP good jokes');
    expect(rulesText).toContain('version 0.4 changelog');
    expect(rulesText).toContain('crypto sponsors');

    const meta: VideoMetadata = {
      videoId: 'abc12345678',
      url: 'https://www.youtube.com/watch?v=abc12345678',
      title: 'Building Reliable Agents',
      channelName: 'DevTalks',
      channelUrl: 'https://www.youtube.com/@devtalks',
      durationSec: 600,
      description: '',
    };
    const prompt = buildDeepSkipScanPrompt(
      meta,
      '[00:00] Intro and funny joke',
      ['install node boilerplate'],
      DEFAULT_SMART_JUNK_RULES
    );
    expect(prompt).toContain('KEEP good jokes');
    expect(prompt).toContain('install node boilerplate');
  });
});
