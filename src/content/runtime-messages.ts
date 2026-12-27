import type { RuntimeMessage } from '../shared/types';
import { analysisState } from '../shared/deep-scan';
import { isEphemeralEntry } from '../shared/ephemeral-analysis';
import { normalizePlaybackRate } from '../shared/pace';
import { migrateWatchPlan } from '../shared/watch-plan';
import { resetPlanSuggestions } from '../shared/plan-playback';
import { syncCrispVoice } from './voice-enhancer';
import { suggestToastId } from './strip-ui';
import {
  IS_HEADLESS_TAB,
  currentVideoId,
  getAllSkipSegments,
  setPreviewRange,
  getEffectivePaceMode,
  planState,
  protectedSpans,
  setActiveWatchPlan,
  setPlanState,
  setProtectedSpans,
  setSettings,
  settings,
  state,
  undonePlanSegmentIds,
} from './state';
import { getVideoElement, getWatchVideoId } from './page';
import { broadcastStateToPanel } from './runtime';
import { updateDeepScanDraft } from './deep-scan-draft';
import { performSkip, seekTo, undoLastSkip } from './playback/skip';
import { setPlaybackRate } from './playback/rates';
import { syncSilenceBoostLoop } from './playback/silence-boost';
import { maybeApplyDynamicPace } from './playback/pace';
import { runPlanPlayback } from './playback/plan';
import { nextPeakReel, refreshHeatmapSponsorHints, runPeakFocus, startPeakReel, stopPeakReel } from './playback/peaks';
import { renderInPageStrip } from './hud/strip';
import { renderTimelineOverlay } from './hud/timeline';
import { queueJobsById, reattachWatchlistBadges, refreshAllThumbnailQueueButtons, setKbVideoIds } from './hud/thumbnails';
import {
  applyWatchlistSettingsChange,
  clearWatchlistBadges,
  invalidateWatchlistScores,
  libraryIdsChanged,
  snapshotWatchlistSettings,
} from './hud/watchlist-badge';
import { ensureTheaterMode, loadVideoContext } from './capture/video-context';
import { captureCurrentVideoFrame, readVideoGeometry } from './capture/frame';
import { applyFocusModeToPage, refreshActiveSpaceForFocus } from './focus-mode';

/** Library video ids from the last QUEUE_UPDATED (null until the first one arrives). */
let lastLibraryIds: Set<string> | null = null;

/** Reset suggestions and give back the viewer's speed immediately, including while paused. */
function applyWatchPlan(plan: ReturnType<typeof migrateWatchPlan>) {
  setActiveWatchPlan(plan);
  state.activeWatchPlan = plan;
  undonePlanSegmentIds.clear();
  setPlanState(resetPlanSuggestions(planState));
  document.getElementById(suggestToastId('plan'))?.remove();
  runPlanPlayback(getVideoElement());
  renderInPageStrip();
  broadcastStateToPanel(true);
}

/** chrome.runtime.onMessage listener (registered by youtube-content.ts). */

export function handleRuntimeMessage(
  msg: RuntimeMessage,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
): boolean {
  if (msg.type === 'GET_ACTIVE_VIDEO_STATE') {
    const vid = getWatchVideoId();
    if (vid && vid !== currentVideoId) {
      void loadVideoContext(vid);
      sendResponse({
        state: {
          ...state,
          meta: null,
          youtubeChapters: [],
          sponsorSegments: [],
          aiSponsors: [],
          deepScanDraft: undefined,
          deepScanSaved: false,
          transcript: [],
          transcriptStatus: 'loading',
          kbEntry: null,
        },
      });
      return false;
    }
    const video = getVideoElement();
    if (video) {
      state.currentTimeSec = video.currentTime;
      state.paused = video.paused;
      state.playbackRate = normalizePlaybackRate(video.playbackRate || 1);
    }
    sendResponse({ state });
    return false;
  }

  if (msg.type === 'SET_WATCH_PLAN') {
    if (msg.plan && (settings.watchPlanEnabled !== true || msg.plan.videoId !== currentVideoId)) {
      sendResponse({ ok: false });
      return false;
    }
    // Older panels may still send keep / fast / skip plans: read them into the current model.
    applyWatchPlan(msg.plan ? migrateWatchPlan(msg.plan) : null);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'PROTECTED_SPANS_UPDATED') {
    if (msg.videoId === currentVideoId && Array.isArray(msg.spans)) {
      setProtectedSpans(msg.spans);
      state.protectedSpans = protectedSpans;
      runPlanPlayback(getVideoElement());
      broadcastStateToPanel(true);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'UNDO_LAST_SKIP') {
    const undone = undoLastSkip();
    sendResponse({ ok: undone });
    return false;
  }

  if (msg.type === 'START_PEAK_REEL') {
    const ok = startPeakReel(msg.startIndex ?? 0);
    sendResponse({ ok, peakReel: state.peakReel ?? null });
    return false;
  }

  if (msg.type === 'NEXT_PEAK_REEL') {
    const ok = nextPeakReel();
    sendResponse({ ok, peakReel: state.peakReel ?? null });
    return false;
  }

  if (msg.type === 'STOP_PEAK_REEL') {
    stopPeakReel();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'CAPTURE_FRAME') {
    // Preview (v0.4 Phase 5): the side panel asks for the current frame; never throws.
    sendResponse(captureCurrentVideoFrame(getVideoElement(), getWatchVideoId()));
    return false;
  }

  if (msg.type === 'FRAME_VIDEO_GEOMETRY') {
    // Snap frame screenshot path: where the video is on screen (layout only, no pixels).
    const geo = readVideoGeometry(getVideoElement(), getWatchVideoId());
    const meta = geo.ok && state.meta?.videoId === geo.geometry.videoId ? state.meta : undefined;
    sendResponse(geo.ok && meta ? { ...geo, meta } : geo);
    return false;
  }

  if (msg.type === 'SET_PLAYBACK_RATE') {
    setPlaybackRate(msg.rate);
    sendResponse({ ok: true, playbackRate: state.playbackRate });
    return false;
  }

  if (msg.type === 'SEEK_TO') {
    // A user can change videos while the side panel resolves its target tab.
    if (!Number.isFinite(msg.seconds) ||
        (msg.videoId && (msg.videoId !== currentVideoId || msg.videoId !== getWatchVideoId()))) {
      sendResponse({ ok: false });
      return false;
    }
    const preview = msg.previewSegmentUuid
      ? getAllSkipSegments().find((s) => s.uuid === msg.previewSegmentUuid && s.startTime === msg.seconds)
      : null;
    if (msg.previewSegmentUuid && !preview) {
      sendResponse({ ok: false });
      return false;
    }
    setPreviewRange(preview ?? null);
    if (typeof msg.skipReason === 'string' && msg.skipReason) {
      // Panel "Jump past" and other skips: record in the shared undo stack.
      performSkip(
        getVideoElement()?.currentTime ?? state.currentTimeSec,
        msg.seconds,
        msg.skipReason.slice(0, 200),
        msg.skipSegmentUuid ? 'segment' : msg.skipChapterId ? 'chapter' : 'manual',
        msg.skipSegmentUuid ?? msg.skipChapterId ?? ''
      );
    } else {
      seekTo(msg.seconds);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'REFRESH_VIDEO') {
    const vid = getWatchVideoId();
    if (vid) {
      void loadVideoContext(vid, true).then(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (msg.type === 'APPLY_ANALYSIS') {
    if (msg.entry.videoId === currentVideoId) {
      Object.assign(state, analysisState(state, msg.entry));
      renderTimelineOverlay();
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'DEEP_SCAN_READY') {
    sendResponse({ ok: msg.videoId === currentVideoId && msg.videoId === getWatchVideoId() && !state.deepScanDraft });
    return false;
  }

  if (msg.type === 'REVIEW_DEEP_SCAN' || msg.type === 'EDIT_DEEP_SCAN') {
    // Keep suggestions in this tab while the panel is closed. A new review must never
    // change the player's active ranges, even if AI auto-skip is already on.
    const sameVideo = msg.videoId === currentVideoId && msg.videoId === getWatchVideoId();
    const ok = sameVideo && updateDeepScanDraft(state, msg);
    if (ok) broadcastStateToPanel(true);
    sendResponse({ ok });
    return false;
  }

  if (msg.type === 'APPLY_AI_SPONSORS') {
    if (msg.videoId === currentVideoId) {
      state.aiSponsors = msg.segments ?? [];
      if (typeof msg.saved === 'boolean') state.deepScanSaved = msg.saved;
      if (msg.saved === false && state.kbEntry && !isEphemeralEntry(state.kbEntry)) {
        state.kbEntry = { ...state.kbEntry, aiSponsors: state.aiSponsors };
      }
      if (msg.saved && msg.draftId && state.deepScanDraft?.id === msg.draftId) delete state.deepScanDraft;
      renderTimelineOverlay();
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TOGGLE_SEGMENT_DISABLED') {
    const seg = getAllSkipSegments().find((s) => s.uuid === msg.uuid);
    if (!seg || (msg.videoId && (msg.videoId !== currentVideoId || msg.videoId !== getWatchVideoId()))) {
      sendResponse({ ok: false });
      return false;
    }
    seg.disabled = msg.disabled;
    renderTimelineOverlay();
    renderInPageStrip();
    broadcastStateToPanel(true);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'SETTINGS_UPDATED') {
    const prevMode = getEffectivePaceMode();
    const prevWatchlist = snapshotWatchlistSettings(settings);
    setSettings(msg.settings);
    if (settings.watchPlanEnabled !== true && state.activeWatchPlan) applyWatchPlan(null);
    const nextMode = getEffectivePaceMode();
    if (!IS_HEADLESS_TAB) {
      applyWatchlistSettingsChange(prevWatchlist, settings, {
        clear: clearWatchlistBadges,
        reattach: reattachWatchlistBadges,
        invalidate: invalidateWatchlistScores,
      });
      const video = getVideoElement();
      syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), video?.playbackRate ?? state.playbackRate ?? 1);
      syncSilenceBoostLoop();
      if ((nextMode === 'window' || nextMode === 'chapter') && nextMode !== prevMode) {
        maybeApplyDynamicPace(video, true);
      }
      if (settings.defaultTheaterMode) {
        ensureTheaterMode(0);
      }
      refreshHeatmapSponsorHints();
      runPeakFocus(video);
      renderTimelineOverlay();
      renderInPageStrip();
      void refreshActiveSpaceForFocus(true).then(() => applyFocusModeToPage());
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'QUEUE_UPDATED') {
    queueJobsById.clear();
    for (const job of msg.jobs) {
      queueJobsById.set(job.videoId, job);
    }
    if (msg.kbVideoIds) {
      const libraryChanged = libraryIdsChanged(lastLibraryIds, msg.kbVideoIds);
      lastLibraryIds = new Set(msg.kbVideoIds);
      setKbVideoIds(new Set(msg.kbVideoIds));
      // "May update what you saved" depends on the Library: a save / delete invalidates the scores.
      if (libraryChanged && !IS_HEADLESS_TAB) invalidateWatchlistScores();
    }
    if (!IS_HEADLESS_TAB) {
      refreshAllThumbnailQueueButtons();
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
}
