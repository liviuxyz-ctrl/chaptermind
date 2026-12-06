import { describe, expect, it } from 'vitest';
import {
  createPlanPlaybackState,
  findPlanSegmentAt,
  noteExtensionRate,
  onPlaybackRateChange,
  resetPlanSuggestions,
  stepPlanPlayback,
  type PlanPlaybackState,
  type PlanTickInput,
} from '../src/shared/plan-playback';
import type { WatchPlan, WatchPlanSegment } from '../src/shared/watch-plan';
import type { ProtectedSpan } from '../src/shared/protected-spans';

function seg(id: string, startSec: number, endSec: number, action: WatchPlanSegment['action'], extra: Partial<WatchPlanSegment> = {}): WatchPlanSegment {
  return { id, title: id, startSec, endSec, relevanceScore: 50, reason: '', protected: false, action, ...extra };
}

// 0-100 normal · 100-200 focus · 200-300 Skip? · 300-400 focus · 400-500 focus (adjacent)
const PLAN: WatchPlan = {
  videoId: 'v',
  goalPrompt: '',
  budgetSec: 300,
  originalDurationSec: 500,
  baseRate: 1.5,
  focusRate: 1,
  estimatedWatchSec: 0,
  savedSec: 0,
  focusExceedsBudget: false,
  segments: [
    seg('n1', 0, 100, 'normal'),
    seg('f1', 100, 200, 'focus'),
    seg('s1', 200, 300, 'suggest_skip'),
    seg('f2', 300, 400, 'focus'),
    seg('f3', 400, 500, 'focus'),
  ],
};

/**
 * A tiny simulated <video>: applies the machine's rate writes (as the content script does, noting
 * them first) and lets the test act as the viewer.
 */
class Sim {
  state: PlanPlaybackState;
  rate: number;
  time = 0;
  plan: WatchPlan | null = PLAN;
  spans: ProtectedSpan[] = [];
  suppressed = new Set<string>();
  suggestions: string[] = [];
  hides = 0;
  rateWrites: number[] = [];

  constructor(initialRate: number) {
    this.rate = initialRate;
    this.state = createPlanPlaybackState(initialRate);
  }

  input(): PlanTickInput {
    return {
      timeSec: this.time,
      currentRate: this.rate,
      plan: this.plan,
      focusRate: 1,
      protectedSpans: this.spans,
      suppressedIds: this.suppressed,
    };
  }

  tick(time = this.time) {
    this.time = time;
    const out = stepPlanPlayback(this.state, this.input());
    this.state = out.state;
    if (out.hideSuggestion) this.hides += 1;
    if (out.showSuggestion) this.suggestions.push(out.showSuggestion.id);
    if (out.setRate !== null) {
      this.rateWrites.push(out.setRate);
      this.rate = out.setRate;
      // The browser fires ratechange for our own write; it must not count as the viewer's.
      this.state = onPlaybackRateChange(this.state, this.rate);
    }
    return out;
  }

  viewerSetsRate(rate: number) {
    this.rate = rate;
    this.state = onPlaybackRateChange(this.state, rate);
  }
}

describe('plan playback state machine (#20)', () => {
  it('entering Focus lowers to 1.0x, leaving restores the viewer base rate', () => {
    const sim = new Sim(1.5);
    sim.tick(50);
    expect(sim.rate).toBe(1.5);
    expect(sim.rateWrites).toEqual([]);
    sim.tick(120);
    expect(sim.rate).toBe(1);
    expect(sim.state.focusSegId).toBe('f1');
    expect(sim.state.userBaseRate).toBe(1.5);
    sim.tick(150);
    expect(sim.rateWrites).toEqual([1]); // no re-writes inside the span
    sim.tick(210);
    expect(sim.rate).toBe(1.5);
    expect(sim.state.focusSegId).toBeNull();
    expect(sim.rateWrites).toEqual([1, 1.5]);
  });

  it('normal spans never touch the speed, whatever the viewer picks', () => {
    const sim = new Sim(1.25);
    sim.tick(10);
    sim.viewerSetsRate(2);
    sim.tick(20);
    sim.tick(90);
    expect(sim.rateWrites).toEqual([]);
    expect(sim.state.userBaseRate).toBe(2);
  });

  it('a viewer speed change inside Focus is respected: no fight, and it becomes the new base', () => {
    const sim = new Sim(1.5);
    sim.tick(110);
    expect(sim.rate).toBe(1);
    sim.viewerSetsRate(1.25);
    expect(sim.state.viewerOverrideInFocus).toBe(true);
    expect(sim.state.userBaseRate).toBe(1.25);
    sim.tick(150);
    sim.tick(190);
    expect(sim.rate).toBe(1.25);
    // Leaving: the viewer's choice already is the base; nothing to restore.
    sim.tick(250);
    expect(sim.rate).toBe(1.25);
    expect(sim.rateWrites).toEqual([1]);
    // The next Focus span applies again (the override was for that span only).
    sim.tick(310);
    expect(sim.rate).toBe(1);
    sim.tick(10);
    expect(sim.rate).toBe(1.25);
  });

  it('the extension\'s own ratechange events never change userBaseRate', () => {
    let st = createPlanPlaybackState(1.5);
    st = noteExtensionRate(st, 2.5); // e.g. Silence Boost
    st = onPlaybackRateChange(st, 2.5);
    expect(st.userBaseRate).toBe(1.5);
    st = onPlaybackRateChange(st, 1.75); // the viewer
    expect(st.userBaseRate).toBe(1.75);
    expect(st.lastExtensionRate).toBeNull();
    expect(onPlaybackRateChange(st, Number.NaN)).toBe(st);
    expect(onPlaybackRateChange(st, 0)).toBe(st);
  });

  it('adjacent Focus spans do not bounce the speed, and a viewer override carries across them', () => {
    const sim = new Sim(1.5);
    sim.tick(350);
    sim.tick(420);
    expect(sim.rateWrites).toEqual([1]);
    sim.viewerSetsRate(1.1);
    sim.tick(430);
    expect(sim.rate).toBe(1.1);
  });

  it('a viewer already at or below 1.0x is never sped up by Focus', () => {
    const sim = new Sim(0.75);
    sim.tick(150);
    sim.tick(250);
    expect(sim.rateWrites).toEqual([]);
    const at1 = new Sim(1);
    at1.tick(150);
    at1.tick(250);
    expect(at1.rateWrites).toEqual([]);
  });

  it('Skip? spans are suggested once, never sought; re-entering after leaving suggests again', () => {
    const sim = new Sim(1);
    const out = sim.tick(205);
    expect(out.showSuggestion?.id).toBe('s1');
    expect(sim.time).toBe(205); // the machine has no way to seek
    sim.tick(230);
    sim.tick(260);
    expect(sim.suggestions).toEqual(['s1']);
    // Seeking around inside the span: still once.
    sim.tick(210);
    expect(sim.suggestions).toEqual(['s1']);
    // Leave (hide) and come back.
    sim.tick(150);
    expect(sim.hides).toBe(1);
    sim.tick(220);
    expect(sim.suggestions).toEqual(['s1', 's1']);
  });

  it('no suggestion with under 2 s left in the span', () => {
    const sim = new Sim(1);
    sim.tick(298.5);
    expect(sim.suggestions).toEqual([]);
  });

  it('pinned spans and kept / undone segments are never suggested', () => {
    const pinned = new Sim(1);
    pinned.spans = [{ id: 'chapter-x', startSec: 250, endSec: 280 }];
    pinned.tick(205);
    expect(pinned.suggestions).toEqual([]);

    const kept = new Sim(1);
    kept.suppressed.add('s1');
    kept.tick(205);
    expect(kept.suggestions).toEqual([]);

    const planPinned = new Sim(1);
    planPinned.plan = { ...PLAN, segments: PLAN.segments.map((s) => (s.id === 's1' ? { ...s, protected: true } : s)) };
    planPinned.tick(205);
    expect(planPinned.suggestions).toEqual([]);
  });

  it('pinning while the suggestion is showing hides it', () => {
    const sim = new Sim(1);
    sim.tick(205);
    expect(sim.state.activeSuggestionId).toBe('s1');
    sim.spans = [{ id: 's1', startSec: 200, endSec: 300 }];
    const out = sim.tick(206);
    expect(out.hideSuggestion).toBe(true);
    expect(sim.state.activeSuggestionId).toBeNull();
  });

  it('seeking straight from Focus into Skip? restores the speed and suggests', () => {
    const sim = new Sim(1.5);
    sim.tick(150);
    const out = sim.tick(220);
    expect(out.setRate).toBe(1.5);
    expect(out.showSuggestion?.id).toBe('s1');
  });

  it('clearing the plan restores the viewer speed and hides the suggestion', () => {
    const sim = new Sim(1.5);
    sim.tick(150);
    expect(sim.rate).toBe(1);
    sim.plan = null;
    sim.tick(150);
    expect(sim.rate).toBe(1.5);
    expect(sim.state.focusSegId).toBeNull();

    const sug = new Sim(1);
    sug.tick(205);
    sug.plan = null;
    expect(sug.tick(205).hideSuggestion).toBe(true);
  });

  it('clearing the plan after the viewer overrode inside Focus leaves their speed alone', () => {
    const sim = new Sim(1.5);
    sim.tick(150);
    sim.viewerSetsRate(1.3);
    sim.plan = null;
    sim.tick(150);
    expect(sim.rate).toBe(1.3);
    expect(sim.rateWrites).toEqual([1]);
  });

  it('a new plan may suggest the same span again', () => {
    const sim = new Sim(1);
    sim.tick(205);
    sim.state = resetPlanSuggestions(sim.state);
    sim.tick(206);
    expect(sim.suggestions).toEqual(['s1', 's1']);
  });

  it('the end guard treats the last 0.35 s of a span as past it', () => {
    expect(findPlanSegmentAt(PLAN, 199.8)?.id).toBeUndefined();
    expect(findPlanSegmentAt(PLAN, 199.5)?.id).toBe('f1');
    expect(findPlanSegmentAt(null, 10)).toBeUndefined();
  });
});
