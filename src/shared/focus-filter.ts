/**
 * Work / Learning Focus Mode (YouTube recommendation cleaner) and Smart Junk vs Personality Filter.
 * Pure functions only so every matching and skip rule is unit-testable without DOM/chrome.
 */

import type { SponsorSegment } from './types';
import type { Space } from './spaces';

export type WorkFocusMode = 'off' | 'soft' | 'strict';
export type JunkAction = 'skip' | 'suggest' | 'keep';

export interface SmartJunkRules {
  retentionHooks: JunkAction;
  sponsorPromo: JunkAction;
  boilerplateSetup: JunkAction;
  jokesHumor: JunkAction;
  tangents: JunkAction;
}

export const DEFAULT_SMART_JUNK_RULES: SmartJunkRules = {
  retentionHooks: 'skip',
  sponsorPromo: 'skip',
  boilerplateSetup: 'skip',
  jokesHumor: 'keep',
  tangents: 'suggest',
};

export interface FeedCardLike {
  title: string;
  channel?: string;
  isShort?: boolean;
}

export interface FocusDecision {
  action: 'show' | 'dim' | 'hide';
  reason: string;
}

function findMatchingTopic(haystackLower: string, topics: readonly string[]): string | null {
  for (const raw of topics) {
    const clean = raw.trim().toLowerCase();
    if (clean.length < 2) continue;
    if (haystackLower.includes(clean)) return raw.trim();
  }
  return null;
}

/**
 * Decides whether a YouTube homepage / sidebar recommendation card should be shown, dimmed, or hidden
 * under the active Space's Work / Learning Focus Mode.
 */
export function evaluateFeedCardForFocus(
  card: FeedCardLike,
  space: Pick<Space, 'allowTopics' | 'blockTopics'>,
  mode: WorkFocusMode,
  hideShorts = true
): FocusDecision {
  if (mode === 'off') return { action: 'show', reason: '' };
  if (card.isShort && hideShorts) {
    return { action: mode === 'strict' ? 'hide' : 'dim', reason: 'YouTube Shorts' };
  }
  const haystack = `${card.title ?? ''} ${card.channel ?? ''}`.toLowerCase();
  const blocked = findMatchingTopic(haystack, space.blockTopics ?? []);
  if (blocked) {
    return { action: mode === 'strict' ? 'hide' : 'dim', reason: blocked };
  }
  const allowed = findMatchingTopic(haystack, space.allowTopics ?? []);
  if (allowed) {
    return { action: 'show', reason: allowed };
  }
  return { action: 'show', reason: '' };
}

const JOKE_RE = /\b(joke|jokes|humor|humour|funny|banter|laugh|laughs|sarcasm|personality|wit|comedic)\b/i;
const HOOK_RE = /\b(retention hook|hook|stay till|stay until|watch until|wait until the end|before we get into|number \d will)\b/i;
const BOILERPLATE_RE = /\b(boilerplate|install node|npm init|setup steps|version \d|changelog intro|prerequisites|click next)\b/i;

/**
 * Maps a segment (SponsorBlock or AI Deep Scan) to the viewer's Smart Junk rule.
 * Critically, jokes/humor default to `'keep'` so ChapterMind never blindly strips speaker personality.
 */
export function resolveSmartJunkAction(
  segment: Pick<SponsorSegment, 'category' | 'description' | 'source'>,
  rules: SmartJunkRules = DEFAULT_SMART_JUNK_RULES
): JunkAction {
  const desc = segment.description ?? '';
  if (JOKE_RE.test(desc)) return rules.jokesHumor;
  if (segment.category === 'hook' || HOOK_RE.test(desc)) return rules.retentionHooks;
  if (
    segment.category === 'sponsor' ||
    segment.category === 'selfpromo' ||
    segment.category === 'interaction'
  ) {
    return rules.sponsorPromo;
  }
  if (BOILERPLATE_RE.test(desc)) return rules.boilerplateSetup;
  if (segment.category === 'filler' || segment.category === 'intro' || segment.category === 'outro') {
    return rules.tangents;
  }
  return 'suggest';
}

/** Builds clean Deep Scan prompt instructions reflecting Smart Junk rules + active Space ignores. */
export function buildSmartJunkPromptRules(
  rules: SmartJunkRules = DEFAULT_SMART_JUNK_RULES,
  customIgnores: readonly string[] = []
): string {
  const lines: string[] = [];
  if (rules.jokesHumor === 'keep') {
    lines.push('- KEEP good jokes, humor, witty remarks, and brief speaker personality moments — NEVER flag them as filler.');
  }
  if (rules.retentionHooks !== 'keep') {
    lines.push('- Flag fake retention hooks ("stay till the end", "you won\'t believe #4", teased cliffhangers).');
  }
  if (rules.boilerplateSetup !== 'keep') {
    lines.push('- Flag repetitive boilerplate setup or version-install filler the viewer does not care about.');
  }
  if (rules.tangents === 'keep') {
    lines.push('- Do NOT flag brief personal war stories or tangents.');
  }
  const cleanIgnores = customIgnores.map((s) => s.trim()).filter(Boolean).slice(0, 15);
  if (cleanIgnores.length > 0) {
    lines.push(`- Flag segments specifically about these viewer-ignored topics: ${cleanIgnores.join(', ')}.`);
  }
  return lines.join('\n');
}
