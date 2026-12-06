import { describe, expect, it } from 'vitest';
import {
  buildCandidateSegments,
  enforceTimeBudget,
  rankSegmentsLocally,
  recalculateWatchPlanTotals,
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

describe('Watch-in-X-min deterministic cut planner', () => {
  it('enforces the 12-minute budget, keeps Odoo debugging & live demos, and skips setup', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const localRanks = rankSegmentsLocally(
      candidates,
      'Show the Odoo debugging and live demos. I know the setup.',
      transcript
    );

    const plan = enforceTimeBudget(
      'vid-1',
      'Show the Odoo debugging and live demos. I know the setup.',
      12 * 60, // 720s budget for a 30-min (1800s) video
      candidates,
      localRanks
    );

    expect(plan.estimatedWatchSec).toBeLessThanOrEqual(720);
    expect(plan.savedSec).toBeGreaterThanOrEqual(1080);

    const setupSeg = plan.segments.find((s) => s.id === 'c1')!;
    const debugSeg = plan.segments.find((s) => s.id === 'c2')!;
    const demoSeg = plan.segments.find((s) => s.id === 'c4')!;

    expect(debugSeg.protected).toBe(true);
    expect(debugSeg.action).toBe('keep');
    expect(demoSeg.action).not.toBe('skip');
    expect(setupSeg.action).toBe('skip');
  });

  it('never skips protected must-watch spans even if budget is smaller than protected spans', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800, new Set(['c2', 'c4']));
    // c2 (420s) + c4 (360s) = 780s protected, budget is only 300s
    const plan = enforceTimeBudget('vid-1', 'quick', 300, candidates, []);

    expect(plan.protectedExceedsBudget).toBe(true);
    expect(plan.segments.find((s) => s.id === 'c2')!.action).toBe('keep');
    expect(plan.segments.find((s) => s.id === 'c4')!.action).toBe('keep');
    expect(plan.segments.find((s) => s.id === 'c1')!.action).toBe('skip');
  });

  it('recalculates watch time cleanly when user overrides a segment action', () => {
    const { chapters, transcript } = makeVideo();
    const candidates = buildCandidateSegments(chapters, transcript, [], 1800);
    const plan = enforceTimeBudget('vid-1', 'test', 720, candidates, []);
    const before = plan.estimatedWatchSec;
    const skipped = plan.segments.find((s) => s.action === 'skip');
    expect(skipped).toBeDefined();
    skipped!.action = 'fast';
    skipped!.playbackRate = skipped!.fastRate;
    const updated = recalculateWatchPlanTotals(plan);
    expect(updated.estimatedWatchSec).toBeGreaterThan(before);
  });
});
