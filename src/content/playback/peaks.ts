import { formatTimestamp } from '../../shared/chapters';
import {
  advancePeakReelState,
  createPeakFocusState,
  createPeakReelState,
  detectHeatmapSponsorHints,
  startPeakReelState,
  stepPeakFocus,
  stepPeakReel,
  type PeakFocusState,
  type PeakReelState,
} from '../../shared/heatmap';
import { planState, settings, state } from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel } from '../runtime';
import { renderInPageStrip } from '../hud/strip';
import { getToastStack } from '../hud/toasts';
import { writeAutomationRate } from './rates';
import { seekTo } from './skip';

const PEAK_REEL_PILL_ID = 'chaptermind-peak-reel-pill';

let peakFocusState: PeakFocusState = createPeakFocusState();
let peakReelState: PeakReelState = createPeakReelState();
let lastSponsorHintSig = '';

function syncPeakReelToState() {
  if (!peakReelState.active || peakReelState.peaks.length === 0) {
    state.peakReel = null;
    document.getElementById(PEAK_REEL_PILL_ID)?.remove();
    return;
  }
  const cur = peakReelState.peaks[peakReelState.index];
  if (!cur) {
    peakReelState = createPeakReelState();
    state.peakReel = null;
    document.getElementById(PEAK_REEL_PILL_ID)?.remove();
    return;
  }
  state.peakReel = {
    active: true,
    index: peakReelState.index,
    total: peakReelState.peaks.length,
    startSec: cur.startSec,
    endSec: cur.endSec,
    intensity: cur.intensity,
  };
  renderPeakReelPill();
}

function renderPeakReelPill() {
  const player = document.getElementById('movie_player');
  if (!player || !peakReelState.active) {
    document.getElementById(PEAK_REEL_PILL_ID)?.remove();
    return;
  }
  const cur = peakReelState.peaks[peakReelState.index];
  if (!cur) return;

  let pill = document.getElementById(PEAK_REEL_PILL_ID);
  if (!pill) {
    pill = document.createElement('div');
    pill.id = PEAK_REEL_PILL_ID;
    Object.assign(pill.style, {
      pointerEvents: 'auto',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      maxWidth: '440px',
      padding: '8px 12px',
      borderRadius: '10px',
      background: 'rgba(15, 17, 23, 0.94)',
      border: '1px solid rgba(249, 115, 22, 0.55)',
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.5)',
      backdropFilter: 'blur(8px)',
    });
  }
  getToastStack(player).appendChild(pill);
  pill.textContent = '';

  const dot = document.createElement('span');
  Object.assign(dot.style, {
    width: '8px',
    height: '8px',
    borderRadius: '999px',
    background: '#f97316',
    flexShrink: '0',
  });

  const pct = Math.round(cur.intensity * 100);
  const label = document.createElement('span');
  label.textContent = `Peak ${peakReelState.index + 1}/${peakReelState.peaks.length} · ${formatTimestamp(cur.startSec)} (${pct}%)`;

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.textContent = peakReelState.index + 1 < peakReelState.peaks.length ? 'Next ⏭' : 'Finish';
  Object.assign(nextBtn.style, {
    background: 'rgba(249, 115, 22, 0.24)',
    color: '#fed7aa',
    border: '1px solid rgba(249, 115, 22, 0.55)',
    borderRadius: '6px',
    padding: '3px 8px',
    cursor: 'pointer',
    fontSize: '11px',
    fontWeight: '700',
  });
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    nextPeakReel();
  });

  const keepBtn = document.createElement('button');
  keepBtn.type = 'button';
  keepBtn.textContent = 'Keep watching';
  Object.assign(keepBtn.style, {
    background: 'rgba(255,255,255,0.12)',
    color: '#ffffff',
    border: 'none',
    borderRadius: '6px',
    padding: '3px 8px',
    cursor: 'pointer',
    fontSize: '11px',
    fontWeight: '600',
  });
  keepBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    stopPeakReel();
  });

  pill.append(dot, label, nextBtn, keepBtn);
}

/** #2: Record a manual speed change while inside a Peak Focus span so we respect it. */
export function markViewerOverrideInPeakFocus() {
  if (peakFocusState.activePeakStartSec !== null) {
    peakFocusState = { ...peakFocusState, viewerOverrideInPeak: true };
  }
}

/** #2: Crowd-driven Focus 1.0x slow-down during high-intensity Most Replayed peaks. */
export function runPeakFocus(video: HTMLVideoElement | null = getVideoElement()) {
  if (!video) return;
  const out = stepPeakFocus(peakFocusState, {
    enabled: Boolean(settings.focusSlowOnPeaks),
    timeSec: video.currentTime,
    currentRate: video.playbackRate,
    userBaseRate: planState.userBaseRate,
    focusRate: settings.focusPlaybackRate ?? 1.0,
    peaks: state.heatmapPeaks ?? [],
    planFocusActive: planState.focusSegId !== null,
  });
  peakFocusState = out.state;
  if (out.setRate !== null) {
    writeAutomationRate(video, out.setRate);
    renderInPageStrip();
    broadcastStateToPanel(true);
  }
}

/** #3: Start the "Play Peaks" highlight reel from startIndex. */
export function startPeakReel(startIndex = 0): boolean {
  const peaks = state.heatmapPeaks ?? [];
  if (peaks.length === 0) return false;
  const res = startPeakReelState(peaks, startIndex);
  peakReelState = res.state;
  syncPeakReelToState();
  if (res.seekSec !== null) {
    seekTo(res.seekSec);
    const video = getVideoElement();
    if (video?.paused) {
      void video.play().catch(() => {});
    }
  }
  broadcastStateToPanel(true);
  return true;
}

/** #3: Jump immediately to the next peak in the reel (or finish cleanly). */
export function nextPeakReel(): boolean {
  if (!peakReelState.active) return false;
  const res = advancePeakReelState(peakReelState);
  peakReelState = res.state;
  syncPeakReelToState();
  if (res.seekSec !== null) {
    seekTo(res.seekSec);
  }
  broadcastStateToPanel(true);
  return !res.finished;
}

/** #3: Stop the reel and keep watching from the current timestamp. */
export function stopPeakReel() {
  if (!peakReelState.active && !state.peakReel) return;
  peakReelState = createPeakReelState();
  syncPeakReelToState();
  broadcastStateToPanel(true);
}

/** #3: Advance the reel automatically when playback crosses the current peak end. */
export function tickPeakReel(video: HTMLVideoElement | null = getVideoElement()) {
  if (!video || !peakReelState.active || video.paused) return;
  const res = stepPeakReel(peakReelState, video.currentTime);
  if (res.state !== peakReelState) {
    peakReelState = res.state;
    syncPeakReelToState();
    if (res.seekSec !== null) {
      seekTo(res.seekSec);
    }
    broadcastStateToPanel(true);
  }
}

/** #4: Recompute suggestion-only unreported sponsor hints when peaks/transcript/sponsors change. */
export function refreshHeatmapSponsorHints() {
  if (settings.heatmapSponsorHintsEnabled === false) {
    if ((state.heatmapSponsorHints?.length ?? 0) > 0) {
      state.heatmapSponsorHints = [];
      lastSponsorHintSig = '';
    }
    return;
  }
  const peaks = state.heatmapPeaks ?? [];
  const transcript = state.transcript ?? [];
  const existing = [...state.sponsorSegments, ...state.aiSponsors];
  const sig = `${state.meta?.videoId ?? ''}|${peaks.length}|${transcript.length}|${existing.length}|${state.meta?.durationSec ?? 0}`;
  if (sig === lastSponsorHintSig) return;
  lastSponsorHintSig = sig;
  const hints = detectHeatmapSponsorHints(peaks, transcript, existing, state.meta?.durationSec ?? 0);
  const prevLen = state.heatmapSponsorHints?.length ?? 0;
  state.heatmapSponsorHints = hints;
  if (hints.length !== prevLen) {
    broadcastStateToPanel(true);
  }
}

/** Reset peak focus, reel, and sponsor hints on video navigation. */
export function resetPeakPlayback(video: HTMLVideoElement | null = getVideoElement()) {
  if (peakFocusState.activePeakStartSec !== null && video) {
    const out = stepPeakFocus(peakFocusState, {
      enabled: false,
      timeSec: 0,
      currentRate: video.playbackRate,
      userBaseRate: planState.userBaseRate,
      focusRate: settings.focusPlaybackRate ?? 1.0,
      peaks: [],
      planFocusActive: planState.focusSegId !== null,
    });
    peakFocusState = out.state;
    if (out.setRate !== null) {
      writeAutomationRate(video, out.setRate);
    }
  } else {
    peakFocusState = createPeakFocusState();
  }
  peakReelState = createPeakReelState();
  state.peakReel = null;
  state.heatmapSponsorHints = [];
  lastSponsorHintSig = '';
  document.getElementById(PEAK_REEL_PILL_ID)?.remove();
}
