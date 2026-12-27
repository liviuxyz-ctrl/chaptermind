import type { WatchPlan } from '../../shared/watch-plan';
import { stepPlanPlayback } from '../../shared/plan-playback';
import { suggestToastId } from '../strip-ui';
import {
  activeWatchPlan,
  currentVideoId,
  planState,
  protectedSpans,
  setPlanState,
  settings,
  state,
  undonePlanSegmentIds,
} from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel } from '../runtime';
import { writeAutomationRate } from './rates';
import { renderInPageStrip } from '../hud/strip';
import { showPlanSuggestionToast } from '../hud/toasts';

export function planDrivesPlayback(): WatchPlan | null {
  return settings.watchPlanEnabled === true &&
    activeWatchPlan &&
    activeWatchPlan.videoId === currentVideoId &&
    state.transcriptVerification?.ok !== false
    ? activeWatchPlan
    : null;
}

/** One step of the plan state machine: applies its speed change and shows / hides its suggestion. */
export function runPlanPlayback(video: HTMLVideoElement | null = getVideoElement(), planOverride?: WatchPlan | null) {
  if (!video) return;
  const out = stepPlanPlayback(planState, {
    timeSec: video.currentTime,
    currentRate: video.playbackRate,
    plan: planOverride === undefined ? planDrivesPlayback() : planOverride,
    focusRate: settings.focusPlaybackRate ?? 1,
    protectedSpans,
    suppressedIds: undonePlanSegmentIds,
  });
  setPlanState(out.state);
  state.userBaseRate = planState.userBaseRate;
  if (out.hideSuggestion) {
    document.getElementById(suggestToastId('plan'))?.remove();
  }
  if (out.setRate !== null) {
    writeAutomationRate(video, out.setRate);
    renderInPageStrip();
    broadcastStateToPanel(true);
  }
  if (out.showSuggestion) showPlanSuggestionToast(out.showSuggestion);
}
