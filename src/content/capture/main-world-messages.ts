import type { MainWorldMessage } from '../../shared/bridge-validate';
import { estimateSpeakerPace } from '../../shared/pace';
import { IS_HEADLESS_TAB, currentVideoId, planState, settings, state } from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel } from '../runtime';
import { writePaceRate } from '../playback/rates';
import { renderInPageStrip } from '../hud/strip';
import { renderTimelineOverlay } from '../hud/timeline';
import { updateTranscriptVerification } from './transcript';
import { maybeReportHeadlessCapture } from './headless';

// S-2: everything from the MAIN-world script arrives over the private port (bridge-channel.ts),
// already shape/size-validated by IsolatedBridgeEndpoint. Plain window messages are ignored.
export function handleMainWorldMessage(data: MainWorldMessage) {
  if (data.type === 'CHAPTERMIND_VIDEO_DATA') {
    const payload = data.payload;
    if (payload.meta && payload.meta.videoId === currentVideoId) {
      state.meta = payload.meta;
      state.youtubeChapters = payload.youtubeChapters ?? [];
      state.heatmapPeaks = payload.heatmapPeaks ?? [];
      updateTranscriptVerification();
      if (IS_HEADLESS_TAB) {
        maybeReportHeadlessCapture();
        return;
      }
      renderTimelineOverlay();
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
  } else if (data.type === 'CHAPTERMIND_TRANSCRIPT_RESULT') {
    const payload = data.payload;
    if (payload.videoId === currentVideoId) {
      state.transcript = payload.cues ?? [];
      state.transcriptStatus =
        state.transcript.length > 0 ? 'ready' : payload.error ? 'unavailable' : 'unavailable';
      state.transcriptError = payload.error;
      updateTranscriptVerification();
      if (IS_HEADLESS_TAB) {
        maybeReportHeadlessCapture();
        return;
      }
      if (settings.autoPaceEnabled && state.transcript.length >= 3) {
        const pace = estimateSpeakerPace(
          state.transcript,
          state.sponsorSegments,
          settings.targetWpm ?? 185
        );
        const video = getVideoElement();
        // Pace is automation (see writePaceRate); inside a Focus span the plan holds the speed.
        if (pace && pace.recommendedRate > 1 && video && planState.focusSegId === null) {
          writePaceRate(video, pace.recommendedRate);
          return;
        }
      }
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
  }
}
