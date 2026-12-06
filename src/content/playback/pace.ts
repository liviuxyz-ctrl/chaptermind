import {
  estimateChapterPace,
  estimateLocalPace,
  normalizePlaybackRate,
  stepDynamicPlaybackRate,
} from '../../shared/pace';
import { getEffectiveChapters, getEffectivePaceMode, planState, settings, state } from '../state';
import { writePaceRate } from './rates';

let lastDynamicPaceAdjustAt = 0;

export function maybeApplyDynamicPace(video: HTMLVideoElement | null, force = false) {
  const mode = getEffectivePaceMode();
  if (!video || (mode !== 'window' && mode !== 'chapter') || state.transcript.length === 0) return;
  // Inside a Focus span the plan holds the speed; pace resumes at the viewer's speed afterwards.
  if (planState.focusSegId !== null) return;
  const now = Date.now();
  if (!force && now - lastDynamicPaceAdjustAt < 2000) return;

  const winSec = Math.min(180, Math.max(15, settings.dynamicWindowSec ?? 60));
  const targetPace =
    mode === 'chapter'
      ? estimateChapterPace(
          state.transcript,
          state.sponsorSegments,
          getEffectiveChapters(),
          video.currentTime,
          settings.targetWpm ?? 185
        )
      : estimateLocalPace(
          state.transcript,
          state.sponsorSegments,
          video.currentTime,
          settings.targetWpm ?? 185,
          2.25,
          Math.round(winSec / 3),
          Math.round((winSec * 2) / 3)
        );
  if (!targetPace) return;

  const currentRate = normalizePlaybackRate(video.playbackRate || 1);
  const nextRate = force
    ? targetPace.recommendedRate
    : stepDynamicPlaybackRate(currentRate, targetPace.recommendedRate);

  lastDynamicPaceAdjustAt = now;
  if (Math.abs(nextRate - currentRate) >= 0.025) writePaceRate(video, nextRate);
}
