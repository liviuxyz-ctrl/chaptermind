import { effectiveFocusRate, type WatchPlan, type WatchPlanSegment } from './watch-plan';
import { rangeOverlapsProtected, type ProtectedSpan } from './protected-spans';

/**
 * Pure playback state machine for an active watch plan (spec Phase 2, review G-7 / #20).
 *
 * Rules:
 * - `userBaseRate` is the speed the viewer last chose themselves. Every rate change the extension
 *   did not make (YouTube speed menu, keyboard, the strip / panel speed controls) updates it.
 * - Entering a `focus` span lowers the speed to the focus rate (never raises it); leaving it
 *   restores `userBaseRate`. A viewer change inside a focus span is respected: the machine does
 *   not touch the speed again until the span ends, and then leaves the viewer's choice alone.
 * - `normal` spans are never touched.
 * - Entering a `suggest_skip` span asks for a "Skip?" suggestion once; it is asked again only
 *   after playback leaves the span and comes back. It never seeks by itself.
 * - Pinned (protected) spans and segments the viewer kept or un-did are never suggested.
 * - No plan (cleared, other video, untrusted transcript) restores the speed if focus lowered it.
 */

export const RATE_EPSILON = 0.01;
/** A suggestion is not worth showing with less than this left in the span. */
export const MIN_SUGGEST_REMAINING_SEC = 2;
/** Treat the last fraction of a second of a span as already past it (matches the skip loops). */
export const SEGMENT_END_GUARD_SEC = 0.35;

export interface PlanPlaybackState {
  /** The viewer's own speed. */
  userBaseRate: number;
  /** The last speed this extension wrote, so its own `ratechange` is not mistaken for the viewer's. */
  lastExtensionRate: number | null;
  /** Focus span playback is currently inside (null outside focus). */
  focusSegId: string | null;
  /** The viewer changed the speed inside the current focus span. */
  viewerOverrideInFocus: boolean;
  /** Suggest-skip spans already suggested and not left since. */
  suggestedIds: readonly string[];
  /** The suggestion currently on screen, if it came from the plan. */
  activeSuggestionId: string | null;
}

export interface PlanTickInput {
  timeSec: number;
  /** `video.playbackRate` right now. */
  currentRate: number;
  /** The active plan, or null when there is none / it must not drive playback. */
  plan: WatchPlan | null;
  /** Configured focus speed (`settings.focusPlaybackRate`, default 1.0). */
  focusRate: number;
  protectedSpans: readonly ProtectedSpan[];
  /** Plan segment ids the viewer kept or whose skip they undid in this session. */
  suppressedIds: ReadonlySet<string>;
}

export interface PlanTickOutput {
  state: PlanPlaybackState;
  /** Speed to write to the video, or null to leave it alone. */
  setRate: number | null;
  /** Suggestion to show, or null. */
  showSuggestion: WatchPlanSegment | null;
  /** The plan suggestion on screen should be removed. */
  hideSuggestion: boolean;
}

const sameRate = (a: number, b: number) => Math.abs(a - b) < RATE_EPSILON;

function validRate(rate: number, fallback: number): number {
  return Number.isFinite(rate) && rate > 0 ? rate : fallback;
}

/**
 * The viewer's own speed as read from `video.playbackRate`: kept exactly (no 0.5–3x clamp, no
 * rounding), so restoring after Focus writes back precisely what the viewer had.
 */
export function viewerRateFromVideo(rate: number): number {
  return validRate(rate, 1);
}

export function createPlanPlaybackState(initialRate = 1): PlanPlaybackState {
  return {
    userBaseRate: validRate(initialRate, 1),
    lastExtensionRate: null,
    focusSegId: null,
    viewerOverrideInFocus: false,
    suggestedIds: [],
    activeSuggestionId: null,
  };
}

/** Call before the extension writes `video.playbackRate` for automation (not for viewer choices). */
export function noteExtensionRate(state: PlanPlaybackState, rate: number): PlanPlaybackState {
  return { ...state, lastExtensionRate: rate };
}

/** Feed every `ratechange` here. Changes the extension did not make are the viewer's. */
export function onPlaybackRateChange(state: PlanPlaybackState, observedRate: number): PlanPlaybackState {
  if (!Number.isFinite(observedRate) || observedRate <= 0) return state;
  if (state.lastExtensionRate !== null && sameRate(observedRate, state.lastExtensionRate)) return state;
  return {
    ...state,
    userBaseRate: observedRate,
    // Our own write no longer describes the video; forget it so it cannot mask a later viewer change.
    lastExtensionRate: null,
    viewerOverrideInFocus: state.focusSegId !== null ? true : state.viewerOverrideInFocus,
  };
}

/** Silence Boost bookkeeping kept by the content script. */
export interface SilenceBoostState {
  /** A boost is currently speeding through silence. */
  active: boolean;
  /** The speed a boost returns to. */
  baseRate: number;
}

export interface RateChangeResult {
  state: PlanPlaybackState;
  boost: SilenceBoostState;
  /** The change was the viewer's (not a write this extension made). */
  viewerChange: boolean;
  /** A running Silence Boost was ended because the viewer picked a speed. */
  boostEnded: boolean;
}

/**
 * Every `ratechange`. A change the extension did not make is the viewer's: it becomes
 * `userBaseRate` (via onPlaybackRateChange) and the Silence Boost base rate, and a running boost
 * ends so the boost never writes its old base rate over the viewer's choice.
 */
export function handleRateChange(
  state: PlanPlaybackState,
  boost: SilenceBoostState,
  observedRate: number
): RateChangeResult {
  const ours =
    !Number.isFinite(observedRate) ||
    observedRate <= 0 ||
    (state.lastExtensionRate !== null && sameRate(observedRate, state.lastExtensionRate));
  if (ours) return { state, boost, viewerChange: false, boostEnded: false };
  return {
    state: onPlaybackRateChange(state, observedRate),
    boost: { active: false, baseRate: observedRate },
    viewerChange: true,
    boostEnded: boost.active,
  };
}

/** A new plan replaces the old one: every span may be suggested again. */
export function resetPlanSuggestions(state: PlanPlaybackState): PlanPlaybackState {
  return { ...state, suggestedIds: [], activeSuggestionId: null };
}

export function findPlanSegmentAt(plan: WatchPlan | null, timeSec: number): WatchPlanSegment | undefined {
  if (!plan) return undefined;
  return plan.segments.find((s) => timeSec >= s.startSec && timeSec < s.endSec - SEGMENT_END_GUARD_SEC);
}

export function isPlanSuggestionSuppressed(
  seg: WatchPlanSegment,
  protectedSpans: readonly ProtectedSpan[],
  suppressedIds: ReadonlySet<string>
): boolean {
  return seg.protected || suppressedIds.has(seg.id) || rangeOverlapsProtected(protectedSpans, seg.startSec, seg.endSec);
}

export function stepPlanPlayback(state: PlanPlaybackState, input: PlanTickInput): PlanTickOutput {
  const next: PlanPlaybackState = { ...state };
  let setRate: number | null = null;
  let showSuggestion: WatchPlanSegment | null = null;
  let hideSuggestion = false;
  const currentRate = validRate(input.currentRate, next.userBaseRate);
  const seg = findPlanSegmentAt(input.plan, input.timeSec);

  // --- speed: focus spans only
  if (seg?.action === 'focus') {
    if (next.focusSegId === null) {
      next.viewerOverrideInFocus = false;
      const target = effectiveFocusRate(input.focusRate, next.userBaseRate);
      if (!sameRate(currentRate, target)) setRate = target;
    }
    next.focusSegId = seg.id;
  } else if (next.focusSegId !== null) {
    if (!next.viewerOverrideInFocus && !sameRate(currentRate, next.userBaseRate)) {
      setRate = next.userBaseRate;
    }
    next.focusSegId = null;
    next.viewerOverrideInFocus = false;
  }
  if (setRate !== null) next.lastExtensionRate = setRate;

  // --- suggestions: forget spans playback has left, so re-entering suggests again
  const currentId = seg?.id ?? null;
  next.suggestedIds = next.suggestedIds.filter((id) => id === currentId);
  const suppressed =
    seg?.action === 'suggest_skip' && isPlanSuggestionSuppressed(seg, input.protectedSpans, input.suppressedIds);
  if (next.activeSuggestionId !== null && (next.activeSuggestionId !== currentId || suppressed)) {
    hideSuggestion = true;
    next.activeSuggestionId = null;
  }
  if (
    seg?.action === 'suggest_skip' &&
    !suppressed &&
    !next.suggestedIds.includes(seg.id) &&
    seg.endSec - input.timeSec >= MIN_SUGGEST_REMAINING_SEC
  ) {
    next.suggestedIds = [...next.suggestedIds, seg.id];
    next.activeSuggestionId = seg.id;
    showSuggestion = seg;
  }

  return { state: next, setRate, showSuggestion, hideSuggestion };
}
