import { normalizePlaybackRate } from '../../shared/pace';
import { viewerRateFromVideo } from '../../shared/plan-playback';
import { measureAudioRmsDb } from '../voice-enhancer';
import {
  getEffectivePaceMode,
  inSilenceBoost,
  planState,
  setInSilenceBoost,
  setSilenceBaseRate,
  setSilenceHoldUntilSound,
  setSilenceStartedAt,
  settings,
  silenceBaseRate,
  silenceHoldUntilSound,
  silenceStartedAt,
} from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel } from '../runtime';
import { writeAutomationRate } from './rates';

let silenceLoopTimer: number | null = null;

/** Stops the 80 ms loop without touching the speed (the extension was reloaded; see lifecycle.ts). */
export function stopSilenceBoostLoop() {
  if (silenceLoopTimer === null) return;
  window.clearInterval(silenceLoopTimer);
  silenceLoopTimer = null;
}

export function syncSilenceBoostLoop() {
  const active = getEffectivePaceMode() === 'silence';
  if (!active) {
    if (silenceLoopTimer !== null) {
      window.clearInterval(silenceLoopTimer);
      silenceLoopTimer = null;
    }
    setSilenceHoldUntilSound(false);
    if (inSilenceBoost) {
      setInSilenceBoost(false);
      setSilenceStartedAt(null);
      const video = getVideoElement();
      if (video && planState.focusSegId === null) writeAutomationRate(video, silenceBaseRate);
      broadcastStateToPanel(true);
    }
    return;
  }

  if (silenceLoopTimer !== null) return;
  const initVideo = getVideoElement();
  if (initVideo && !inSilenceBoost) {
    setSilenceBaseRate(viewerRateFromVideo(initVideo.playbackRate));
  }

  silenceLoopTimer = window.setInterval(() => {
    const video = getVideoElement();
    if (!video || video.paused || getEffectivePaceMode() !== 'silence') {
      setSilenceStartedAt(null);
      return;
    }
    // A Focus span owns the speed; the boost waits until it ends (and never restores over it).
    if (planState.focusSegId !== null) {
      setInSilenceBoost(false);
      setSilenceStartedAt(null);
      return;
    }
    const db = measureAudioRmsDb(video);
    if (db === null) return;

    const thresh = settings.silenceThresholdDb ?? -38;
    const boostRate = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);

    if (db < thresh) {
      if (silenceHoldUntilSound) return;
      if (silenceStartedAt === null) {
        setSilenceStartedAt(Date.now());
      } else if (!inSilenceBoost && Date.now() - silenceStartedAt >= 280) {
        setInSilenceBoost(true);
        writeAutomationRate(video, boostRate);
        broadcastStateToPanel(false);
      }
    } else if (db >= thresh + 3) {
      setSilenceStartedAt(null);
      setSilenceHoldUntilSound(false);
      if (inSilenceBoost) {
        setInSilenceBoost(false);
        writeAutomationRate(video, silenceBaseRate);
        broadcastStateToPanel(false);
      }
    }
  }, 80);
}
