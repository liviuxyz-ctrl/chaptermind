import { describe, expect, it } from 'vitest';
import {
  FOCUS_SCORE_THRESHOLD,
  applyProtectedSpansToPlan,
  buildCandidateSegments,
  cutActionLabel,
  effectiveFocusRate,
  enforceTimeBudget,
  formatPlanMinutes,
  formatWatchPlanSummary,
  migrateWatchPlan,
  nextCutAction,
  rankSegmentsLocally,
  recalculateWatchPlanTotals,
  summarizeWatchPlan,
  unpinPlanSegments,
  type WatchPlanSegment,
} from '../src/shared/watch-plan';
import type { Chapter, TranscriptCue } from '../src/shared/types';

function makeVideo(): { chapters: Chapter[]; transcript: TranscriptCue[] } {
  const chapters: Chapter[] = [
    { id: 'c1', title: 'Intro & Basic Setup', startTime: 0, endTime: 360, source: 'ai' },
    { id: 'c2', title: 'Odoo Debugging Live Demo', startTime: 360, endTime: 780, source: 'ai', relevance: 'must_watch' },
    { id: 'c3', title: 'Architecture Overview', startTime: 780, endTime: 1140, source: 'ai' },
    { id: 'c4', title: 'Live Demo: Fixing ORM Query', startTime: 1140, endTime: 1500, source: 'ai' },
    { id: 'c5', title: 'Q&A and Outro', startTime: 1500, endTime: 1800, source: 'ai' },
  ];
  const transcript: TranscriptCue[] = chapters.map((ch) => ({
    startSec: ch.startTime + 5,
    durationSec: 10,
    text: `Detailed walkthrough of ${ch.title}`,
  }));
  return { chapters, transcript };
}

const GOAL = 'Show the Odoo debugging and live demos. I know the setup.';

function seg(id: string, startSec: number, endSec: number, extra: Partial<WatchPlanSegment> = {}): WatchPlanSegment {
  return {
    id,
    title: id,
    startSec,
    endSec,
    relevanceScore: 50,
    reason: '',
    protected: false,
    action: 'normal',
    ...extra,
  };
}

describe('watch plan: focus / normal / Skip? (v0.4 Phase 2)', () => {
  it('fits the 12-minute target at the viewer speed: pinned debugging is Focus, the demo Normal, setup Skip?', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const ranks = rankSegmentsLocally(candidates, GOAL, transcript);
    const plan = enforceTimeBudget('vid-1', GOAL, 12 * 60, candidates, ranks, { baseRate: 1.5 });

    expect(plan.estimatedWatchSec).toBeLessThanOrEqual(720);
    expect(plan.savedSec).toBeGreaterThanOrEqual(1080);
    expect(plan.baseRate).toBe(1.5);
    expect(plan.focusRate).toBe(1);

    const byId = (id: string) => plan.segments.find((s) => s.id === id)!;
    expect(byId('c2').protected).toBe(true);
    expect(byId('c2').action).toBe('focus');
    expect(byId('c4').action).toBe('normal');
    expect(byId('c1').action).toBe('suggest_skip');
  });

  it('never produces the old keep / fast / skip actions and never stores a forced 1.75x rate', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const plan = enforceTimeBudget('vid-1', GOAL, 720, candidates, rankSegmentsLocally(candidates, GOAL, transcript));
    for (const s of plan.segments) {
      expect(['focus', 'normal', 'suggest_skip']).toContain(s.action);
      expect(s).not.toHaveProperty('playbackRate');
      expect(s).not.toHaveProperty('fastRate');
    }
    expect(JSON.stringify(plan)).not.toContain('1.75');
  });

  it('at 1.0x the budget is filled greedily by score and the rest become suggestions, not skips', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const plan = enforceTimeBudget('vid-1', GOAL, 720, candidates, rankSegmentsLocally(candidates, GOAL, transcript));
    // c2 (420s, focus) + 300s left: c4 (360s) does not fit, c5 (300s) does.
    expect(plan.segments.map((s) => s.action)).toEqual(['suggest_skip', 'focus', 'suggest_skip', 'suggest_skip', 'normal']);
    expect(plan.estimatedWatchSec).toBe(720);
  });

  it('spans scoring >= 85 are Focus even when not pinned; < 30 are always Skip?', () => {
    const candidates = [seg('a', 0, 100), seg('b', 100, 200), seg('c', 200, 300)];
    const plan = enforceTimeBudget('v', '', 3600, candidates, [
      { id: 'a', score: FOCUS_SCORE_THRESHOLD },
      { id: 'b', score: 29 },
      { id: 'c', score: 60 },
    ]);
    expect(plan.segments.map((s) => s.action)).toEqual(['focus', 'suggest_skip', 'normal']);
  });

  it('never suggests skipping pinned spans even if the budget is smaller than the pinned spans', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800, new Set(['c2', 'c4']));
    // c2 (420s) + c4 (360s) = 780s pinned, budget is only 300s
    const plan = enforceTimeBudget('vid-1', 'quick', 300, candidates, [{ id: 'c4', score: 5 }]);

    expect(plan.focusExceedsBudget).toBe(true);
    expect(plan.segments.find((s) => s.id === 'c2')!.action).toBe('focus');
    expect(plan.segments.find((s) => s.id === 'c4')!.action).toBe('focus');
    expect(plan.segments.find((s) => s.id === 'c4')!.relevanceScore).toBeGreaterThanOrEqual(FOCUS_SCORE_THRESHOLD);
    expect(plan.segments.find((s) => s.id === 'c1')!.action).toBe('suggest_skip');
  });

  it('pinned time spans protect the chapters they cover (not just matching ids)', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800, new Set(), 185, [
      { id: 'other-id', startSec: 790, endSec: 1130 },
    ]);
    expect(candidates.find((c) => c.id === 'c3')!.protected).toBe(true);
    expect(candidates.find((c) => c.id === 'c1')!.protected).toBe(false);
  });

  it('recalculates watch time cleanly when the viewer overrides a segment action', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const plan = enforceTimeBudget('vid-1', 'test', 720, candidates, []);
    const before = plan.estimatedWatchSec;
    const suggested = plan.segments.find((s) => s.action === 'suggest_skip');
    expect(suggested).toBeDefined();
    suggested!.action = 'normal';
    const updated = recalculateWatchPlanTotals(plan);
    expect(updated.estimatedWatchSec).toBe(before + (suggested!.endSec - suggested!.startSec));
    expect(updated.savedSec).toBe(plan.originalDurationSec - updated.estimatedWatchSec);
  });

  it('summary: Focus / Normal / Skip? minutes and the estimate at the viewer speed', () => {
    const plan = recalculateWatchPlanTotals({
      videoId: 'v',
      goalPrompt: '',
      budgetSec: 540,
      originalDurationSec: 720,
      baseRate: 1,
      focusRate: 1,
      estimatedWatchSec: 0,
      savedSec: 0,
      focusExceedsBudget: false,
      segments: [
        seg('f', 0, 360, { action: 'focus' }),
        seg('n', 360, 540, { action: 'normal' }),
        seg('s', 540, 720, { action: 'suggest_skip' }),
      ],
    });
    const at1 = summarizeWatchPlan(plan, 1);
    expect(at1).toMatchObject({ focusSec: 360, normalSec: 180, suggestSkipSec: 180, estimatedWatchSec: 540, fullWatchSec: 720 });
    expect(formatWatchPlanSummary(at1, 1)).toBe('Focus 6m · Normal 3m · Skip? 3m — about 9m at your speed');

    // At 1.5x: focus stays 1.0x (360s), normal 180/1.5 = 120s.
    const at15 = summarizeWatchPlan(plan, 1.5);
    expect(at15.estimatedWatchSec).toBe(480);
    expect(formatWatchPlanSummary(at15, 1.5)).toBe('Focus 6m · Normal 3m · Skip? 3m — about 8m at your speed (1.5x)');
  });

  it('focus never speeds a slow viewer up', () => {
    expect(effectiveFocusRate(1, 1.5)).toBe(1);
    expect(effectiveFocusRate(1, 0.75)).toBe(0.75);
    // Review fix: the viewer's own rate is never clamped up to 0.5x (or rounded).
    expect(effectiveFocusRate(1, 0.25)).toBe(0.25);
    expect(effectiveFocusRate(1, 0.33)).toBe(0.33);
    const plan = recalculateWatchPlanTotals({
      videoId: 'v', goalPrompt: '', budgetSec: 60, originalDurationSec: 60, baseRate: 0.75, focusRate: 1,
      estimatedWatchSec: 0, savedSec: 0, focusExceedsBudget: false,
      segments: [seg('f', 0, 60, { action: 'focus' })],
    });
    expect(plan.estimatedWatchSec).toBe(80);
  });

  it('labels and formatting', () => {
    expect(cutActionLabel('focus')).toBe('🎯 Focus 1.0x');
    expect(cutActionLabel('normal')).toBe('Normal');
    expect(cutActionLabel('suggest_skip')).toBe('Skip?');
    expect(formatPlanMinutes(0)).toBe('0m');
    expect(formatPlanMinutes(20)).toBe('<1m');
    expect(formatPlanMinutes(539)).toBe('9m');
  });

  it('cycling a row goes Focus -> Normal -> Skip? -> Focus; pinned rows stay Focus', () => {
    expect(nextCutAction({ action: 'focus', protected: false })).toBe('normal');
    expect(nextCutAction({ action: 'normal', protected: false })).toBe('suggest_skip');
    expect(nextCutAction({ action: 'suggest_skip', protected: false })).toBe('focus');
    expect(nextCutAction({ action: 'normal', protected: true })).toBe('focus');
  });

  it('pinning after planning turns covered rows into Focus; unpinning keeps the action but drops the pin', () => {
    const base = recalculateWatchPlanTotals({
      videoId: 'v', goalPrompt: '', budgetSec: 300, originalDurationSec: 300, baseRate: 1, focusRate: 1,
      estimatedWatchSec: 0, savedSec: 0, focusExceedsBudget: false,
      segments: [seg('a', 0, 100, { action: 'suggest_skip' }), seg('b', 100, 300, { action: 'normal' })],
    });
    expect(applyProtectedSpansToPlan(base, [])).toBe(base);
    const pinned = applyProtectedSpansToPlan(base, [{ id: 'a', startSec: 0, endSec: 100 }]);
    expect(pinned.segments[0]).toMatchObject({ protected: true, action: 'focus' });
    expect(pinned.estimatedWatchSec).toBe(300);
    const unpinned = unpinPlanSegments(pinned, { id: 'a', startSec: 0, endSec: 100 });
    expect(unpinned.segments[0]).toMatchObject({ protected: false, action: 'focus' });
  });
});

describe('migrating persisted v0.3 plans', () => {
  it('maps keep -> focus, fast -> normal, skip -> suggest_skip and drops per-segment rates', () => {
    const legacy = {
      videoId: 'old',
      goalPrompt: 'g',
      budgetSec: 600,
      originalDurationSec: 900,
      estimatedWatchSec: 500,
      savedSec: 400,
      protectedExceedsBudget: true,
      segments: [
        { id: 'k', title: 'K', startSec: 0, endSec: 300, relevanceScore: 90, reason: 'r', protected: false, action: 'keep', playbackRate: 1.1, keepRate: 1.1, fastRate: 1.75 },
        { id: 'f', title: 'F', startSec: 300, endSec: 600, relevanceScore: 50, reason: '', protected: false, action: 'fast', playbackRate: 1.75, keepRate: 1, fastRate: 1.75 },
        { id: 's', title: 'S', startSec: 600, endSec: 900, relevanceScore: 10, reason: '', protected: false, action: 'skip', playbackRate: 0, keepRate: 1, fastRate: 1.75 },
      ],
    };
    const plan = migrateWatchPlan(legacy)!;
    expect(plan.segments.map((s) => s.action)).toEqual(['focus', 'normal', 'suggest_skip']);
    expect(plan.focusExceedsBudget).toBe(true);
    expect(plan.baseRate).toBe(1);
    expect(plan.focusRate).toBe(1);
    expect(plan.estimatedWatchSec).toBe(600);
    expect(JSON.stringify(plan)).not.toContain('fastRate');
  });

  it('pinned legacy segments become Focus; junk is dropped instead of crashing', () => {
    expect(migrateWatchPlan(null)).toBeNull();
    expect(migrateWatchPlan('plan')).toBeNull();
    expect(migrateWatchPlan({ videoId: 'x' })).toBeNull();
    const plan = migrateWatchPlan({
      videoId: 'x',
      segments: [
        { id: 'p', startSec: 0, endSec: 10, protected: true, action: 'skip' },
        { id: 'bad', startSec: 10, endSec: 5 },
        null,
        { id: 'weird', startSec: 10, endSec: 20, action: 'teleport' },
      ],
    })!;
    expect(plan.segments.map((s) => [s.id, s.action])).toEqual([
      ['p', 'focus'],
      ['weird', 'normal'],
    ]);
  });

  it('a current plan survives migration unchanged in substance', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const plan = enforceTimeBudget('vid-1', GOAL, 720, candidates, rankSegmentsLocally(candidates, GOAL, transcript), { baseRate: 1.25 });
    const again = migrateWatchPlan(JSON.parse(JSON.stringify(plan)))!;
    expect(again.segments.map((s) => s.action)).toEqual(plan.segments.map((s) => s.action));
    expect(again.estimatedWatchSec).toBe(plan.estimatedWatchSec);
    expect(again.baseRate).toBe(1.25);
  });
});
