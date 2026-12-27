import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings, type SponsorSegment } from '../src/shared/types';
import { segmentCoverage, segmentPolicy } from '../src/shared/segment-policy';

const part: SponsorSegment = {
  source: 'sponsorblock', uuid: 'first', category: 'sponsor', actionType: 'skip', startTime: 10, endTime: 30,
};
const ai = { ...part, source: 'ai' } as const;
function preferences(rules: Partial<ExtensionSettings['categoryRules']>): ExtensionSettings {
  return { ...DEFAULT_SETTINGS, categoryRules: { ...DEFAULT_SETTINGS.categoryRules, ...rules } };
}

describe('Now and player segment policy', () => {
  it('starts in review mode for every category and topic', () => {
    expect(DEFAULT_SETTINGS.autoSkipIgnoredChapters).toBe(false);
    expect(DEFAULT_SETTINGS.autoSkipAiSegments).toBe(false);
    expect(Object.values(DEFAULT_SETTINGS.categoryRules)).not.toContain('skip');
    expect(segmentPolicy(part, DEFAULT_SETTINGS, [])).toBe('show');
    expect(segmentPolicy(ai, DEFAULT_SETTINGS, [])).toBe('show');
  });

  it('keeps community and AI opt-ins separate and respects category exclusions', () => {
    const community = preferences({ sponsor: 'skip' });
    const filler = { ...preferences({}), autoSkipAiSegments: true };
    expect(segmentPolicy(part, community, [])).toBe('skip');
    expect(segmentPolicy(ai, community, [])).toBe('show');
    expect(segmentPolicy(part, filler, [])).toBe('show');
    expect(segmentPolicy(ai, filler, [])).toBe('skip');
    expect(segmentPolicy(ai, { ...preferences({ sponsor: 'ignore' }), autoSkipAiSegments:true }, [])).toBe('ignore');
    expect(segmentPolicy(part, preferences({ sponsor: 'mute' }), [])).toBe('mute');
    expect(segmentPolicy(ai, { ...filler, sponsorBlockEnabled: false }, [])).toBe('ignore');
  });

  it.each(['show', 'skip', 'mute', 'ignore'] as const)('leaves community filler on %s with either AI setting', rule => {
    const community = { ...part, category: 'filler' as const };
    const prefs = preferences({ filler:rule });
    for (const autoSkipAiSegments of [true, false]) {
      const current = { ...prefs, autoSkipAiSegments };
      expect(segmentPolicy(community, current, [])).toBe(rule);
      expect(segmentPolicy(ai, current, [])).toBe(autoSkipAiSegments ? 'skip' : 'show');
    }
  });

  it('only skips eligible AI ranges with explicit permission and a positive smart rule', () => {
    const enabled = { ...DEFAULT_SETTINGS, autoSkipAiSegments: true };
    for (const category of ['sponsor', 'interaction', 'selfpromo', 'hook'] as const) {
      expect(segmentPolicy({ ...ai, category }, enabled, [])).toBe('skip');
    }
    for (const category of ['filler', 'intro', 'outro'] as const) {
      expect(segmentPolicy({ ...ai, category }, enabled, [])).toBe('show');
    }
    expect(segmentPolicy({ ...ai, category: 'filler', description: 'Boilerplate setup steps' }, enabled, [])).toBe('skip');
    expect(segmentPolicy(ai, { ...enabled, smartJunkRules: {} as never }, [])).toBe('show');
    expect(segmentPolicy(ai, { ...enabled, autoSkipAiSegments: 'true' as never }, [])).toBe('show');
    expect(segmentPolicy(ai, { ...enabled, sponsorBlockEnabled: false }, [])).toBe('ignore');
    expect(segmentPolicy({ ...part, actionType: 'full' }, preferences({ sponsor: 'mute' }), [])).toBe('show');
    expect(segmentPolicy({ ...part, actionType: 'full' }, preferences({ sponsor: 'skip' }), [])).toBe('skip');
  });

  it('respects disabled ranges, pins, personality choices and suggestion-only replay hints', () => {
    const prefs = { ...preferences({ sponsor: 'skip', filler: 'skip' }), autoSkipAiSegments: true };
    const pins = [{ id: 'keep', startSec: 8, endSec: 12 }];
    expect(segmentPolicy({ ...ai, disabled: true }, prefs, [])).toBe('excluded');
    expect(segmentPolicy(ai, prefs, pins)).toBe('protected');
    expect(segmentPolicy({ ...ai, description: 'This is a joke' }, prefs, [])).toBe('keep');
    expect(segmentPolicy({ ...ai, category: 'filler' }, prefs, [])).toBe('show');
    expect(segmentPolicy({ ...part, source: 'heatmap' }, prefs, [])).toBe('show');
    expect(segmentPolicy({ ...part, source: 'heatmap' }, prefs, pins)).toBe('protected');
    expect(segmentPolicy({ ...part, actionType: 'poi' }, prefs, [])).toBe('marker');
  });

  it('counts included time only once with overlapping, disabled and out-of-bounds detections', () => {
    const segments = [
      { ...ai, startTime: 19, endTime: 42 }, part, { ...part, startTime: -5, endTime: 3 },
      { ...part, startTime: 3, endTime: 10, disabled: true }, { ...ai, startTime: 0, endTime: 50, actionType: 'poi' as const },
    ];
    expect(segmentCoverage(segments, 40)).toBe(33);
    expect(segments[0]?.startTime).toBe(19);
    expect(segmentCoverage([], 0)).toBe(0);
  });
});
