// Isolated-world content script entry (bundled as an IIFE). Bootstrap only: starts the bridge
// handshake, registers the listeners and wires the modules together.
//   state.ts     shared mutable state            playback/  skips, plan driver, pace, rates
//   hud/         strip, toasts, timeline, "+ CM"  capture/   MAIN-world bridge, transcript, video context
import type { ExtensionSettings, QueueJob } from '../shared/types';
import { handleRateChange, viewerRateFromVideo } from '../shared/plan-playback';
import { isOutsideClick } from './strip-ui';
import {
  IS_HEADLESS_TAB,
  currentVideoId,
  inSilenceBoost,
  planState,
  setInSilenceBoost,
  setPlanState,
  setSettings,
  setSilenceBaseRate,
  setSilenceHoldUntilSound,
  setSilenceStartedAt,
  settings,
  silenceBaseRate,
  state,
} from './state';
import { getVideoElement, getWatchVideoId } from './page';
import { broadcastStateToPanel, sendRuntimeMessage } from './runtime';
import { startPlaybackResume } from './playback/resume';
import { handlePlaybackTick } from './playback/tick';
import { initPlaybackTickPort } from './playback/tick-port';
import { syncStripTheme } from './hud/mount';
import { renderInPageStrip } from './hud/strip';
import {
  disposeFullscreenPlayerRail,
  handleFullscreenRailNavigation,
  initFullscreenPlayerRail,
  syncFullscreenPlayerRail,
} from './hud/player-rail';
import { getStripMenuParts, openStripMenu, setStripMenuOpen } from './hud/strip-menu';
import { renderTimelineOverlay } from './hud/timeline';
import {
  queueJobsById,
  refreshAllThumbnailQueueButtons,
  scanThumbnailQueueButtons,
  scheduleScanThumbnailButtons,
  setKbVideoIds,
} from './hud/thumbnails';
import { startBridgeHandshake } from './capture/bridge';
import { loadVideoContext } from './capture/video-context';
import { handleRuntimeMessage } from './runtime-messages';
import { handleShortcutKeydown } from './shortcuts';
import { contentLifecycle } from './lifecycle';
import { stopSilenceBoostLoop } from './playback/silence-boost';
import { markViewerOverrideInPeakFocus } from './playback/peaks';
import {
  applyFocusModeToPage,
  clearFocusModeFromPage,
  refreshActiveSpaceForFocus,
  scheduleFocusModeScan,
} from './focus-mode';

/** Removes the listeners attachVideoListeners added (one entry per bound <video>). */
const videoUnbinders: Array<() => void> = [];

function bindVideo(video: HTMLVideoElement, type: string, listener: () => void) {
  video.addEventListener(type, listener);
  videoUnbinders.push(() => video.removeEventListener(type, listener));
}

function attachVideoListeners() {
  const video = getVideoElement();
  if (!video) return;
  if (IS_HEADLESS_TAB) {
    video.muted = true;
    if (!video.paused) video.pause();
  }
  if (video.dataset.chaptermindBound === '1') return;
  video.dataset.chaptermindBound = '1';
  videoUnbinders.push(() => {
    delete video.dataset.chaptermindBound;
  });
  if (IS_HEADLESS_TAB) {
    bindVideo(video, 'play', () => {
      video.muted = true;
      video.pause();
    });
    return;
  }
  // #20 / G-7: the viewer's own speed. Changes the extension did not make are the viewer's.
  // Stored exactly as the video reports it (no 0.5–3x clamp): restoring after Focus writes it back.
  setPlanState({ ...planState, userBaseRate: viewerRateFromVideo(video.playbackRate) });
  state.userBaseRate = planState.userBaseRate;
  bindVideo(video, 'ratechange', () => {
    const res = handleRateChange(
      planState,
      { active: inSilenceBoost, baseRate: silenceBaseRate },
      video.playbackRate
    );
    setPlanState(res.state);
    if (!res.viewerChange) return;
    markViewerOverrideInPeakFocus();
    // #3: a speed the viewer picks during a Silence Boost wins; the boost ends without restoring.
    setSilenceBaseRate(res.boost.baseRate);
    setInSilenceBoost(res.boost.active);
    if (res.boostEnded) {
      setSilenceStartedAt(null);
      setSilenceHoldUntilSound(true);
    }
    state.userBaseRate = planState.userBaseRate;
    broadcastStateToPanel(true);
  });
  bindVideo(video, 'timeupdate', handlePlaybackTick);
  bindVideo(video, 'seeked', () => {
    handlePlaybackTick();
    renderTimelineOverlay();
  });
}

function checkNavigation() {
  if (!contentLifecycle.check()) return;
  attachVideoListeners();
  const vid = getWatchVideoId();
  if (vid && vid !== currentVideoId) {
    void loadVideoContext(vid);
  }
}

// S-2 handshake with the MAIN-world script (see capture/bridge.ts and bridge-channel.ts).
startBridgeHandshake();

chrome.runtime.onMessage.addListener(handleRuntimeMessage);
// #26: playback ticks over a port while the side panel holds one open; each new port gets one
// full state broadcast at once (broadcasts are thinned out while a panel port is open).
const tickHub = IS_HEADLESS_TAB ? null : initPlaybackTickPort(chrome.runtime, () => broadcastStateToPanel(true));

document.addEventListener('keydown', handleShortcutKeydown);

// Initialize
void sendRuntimeMessage<{ settings?: ExtensionSettings }>({ type: 'SETTINGS_GET' })
  .then((res) => {
    if (res.settings) setSettings(res.settings);
  })
  .catch(() => {})
  .finally(() => {
    checkNavigation();
    if (!IS_HEADLESS_TAB) {
      contentLifecycle.onStop(startPlaybackResume({
        player: getVideoElement,
        videoId: () => location.pathname === '/watch' && getWatchVideoId() === currentVideoId ? currentVideoId : null,
        enabled: () => settings.autoTrackWatchProgress !== false,
        reload: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload',
        checkpoint: async (videoId, seconds) => (await sendRuntimeMessage<{ seconds?: number | null }>({
          type: 'PLAYBACK_CHECKPOINT', videoId, seconds,
        }))?.seconds,
      }));
      initFullscreenPlayerRail();
      void Promise.all([
        sendRuntimeMessage<{ jobs?: QueueJob[] }>({ type: 'QUEUE_LIST' }).catch(() => ({ jobs: [] })),
        sendRuntimeMessage<{ ids?: string[] }>({ type: 'KB_IDS_GET' }).catch(() => ({ ids: [] })),
      ]).then(([qRes, kbRes]) => {
        for (const job of qRes.jobs ?? []) {
          queueJobsById.set(job.videoId, job);
        }
        setKbVideoIds(new Set(kbRes.ids ?? []));
        scanThumbnailQueueButtons();
        refreshAllThumbnailQueueButtons();
      });
      void refreshActiveSpaceForFocus(true).then(() => applyFocusModeToPage());
    }
  });

const onYouTubeNavigation = () =>
  setTimeout(() => {
    if (!contentLifecycle.check()) return;
    checkNavigation();
    if (!IS_HEADLESS_TAB) handleFullscreenRailNavigation();
    scheduleScanThumbnailButtons();
    void refreshActiveSpaceForFocus().then(() => applyFocusModeToPage());
  }, 250);
window.addEventListener('yt-navigate-finish', onYouTubeNavigation);
window.addEventListener('yt-page-data-updated', onYouTubeNavigation);

const observer = new MutationObserver(() => {
  attachVideoListeners();
  if (IS_HEADLESS_TAB) return;
  const progressBar = document.querySelector('.ytp-progress-bar');
  if (progressBar && !document.getElementById('chaptermind-timeline-overlay')) {
    renderTimelineOverlay();
  }
  if (settings.inPageHudEnabled && !document.getElementById('chaptermind-inpage-host')) {
    renderInPageStrip();
  }
  syncFullscreenPlayerRail();
  scheduleScanThumbnailButtons();
  scheduleFocusModeScan();
});
observer.observe(document.documentElement, { childList: true, subtree: true });

// Follow YouTube's light / dark theme switch without re-rendering the strip (U-25).
const themeObserver = new MutationObserver(syncStripTheme);
themeObserver.observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['dark'],
});

// Strip menus close on a click anywhere outside the open menu and its button.
const onOutsidePointerDown = (e: PointerEvent) => {
  if (!openStripMenu) return;
  const parts = getStripMenuParts(openStripMenu);
  if (!parts || isOutsideClick(e.composedPath(), parts.menu, parts.trigger)) setStripMenuOpen(null);
};
document.addEventListener('pointerdown', onOutsidePointerDown, true);

const navigationPoll = window.setInterval(checkNavigation, 1500);

// The extension was reloaded, updated or removed (lifecycle.ts): stop all work in this orphaned
// script and take its UI off the page. The speed and the audio graph are left as they are.
contentLifecycle.onStop(() => {
  window.clearInterval(navigationPoll);
  observer.disconnect();
  themeObserver.disconnect();
  stopSilenceBoostLoop();
  for (const unbind of videoUnbinders.splice(0)) unbind();
  tickHub?.closeAll();
  window.removeEventListener('yt-navigate-finish', onYouTubeNavigation);
  window.removeEventListener('yt-page-data-updated', onYouTubeNavigation);
  document.removeEventListener('keydown', handleShortcutKeydown);
  document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  disposeFullscreenPlayerRail();
  document.getElementById('chaptermind-inpage-host')?.remove();
  document.getElementById('chaptermind-timeline-overlay')?.remove();
  document.querySelectorAll('.cm-thumb-slot').forEach((el) => el.remove());
  clearFocusModeFromPage();
});
contentLifecycle.onStop(() => chrome.runtime.onMessage.removeListener(handleRuntimeMessage));
