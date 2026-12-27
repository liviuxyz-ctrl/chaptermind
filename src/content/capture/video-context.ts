import type { KnowledgeEntry, SponsorSegment } from '../../shared/types';
import { resetPlanSuggestions } from '../../shared/plan-playback';
import type { ProtectedSpan } from '../../shared/protected-spans';
import {
  IS_HEADLESS_TAB,
  currentVideoId,
  planState,
  protectedSpans,
  setActiveMutedUuid,
  setActiveWatchPlan,
  setCurrentVideoId,
  setPlanState,
  setProtectedSpans,
  settings,
  skipHistory,
  skippedChapterIds,
  skippedOrHandledUuids,
  state,
  suggestedUuids,
  undoneChapterIds,
  undonePlanSegmentIds,
  undoneUuids,
} from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel, sendRuntimeMessage } from '../runtime';
import { runPlanPlayback } from '../playback/plan';
import { resetPeakPlayback } from '../playback/peaks';
import { renderInPageStrip } from '../hud/strip';
import { renderTimelineOverlay } from '../hud/timeline';
import { armBridgeAckTimeout, mainBridge, markBridgeUnavailable, sendToMainWorld } from './bridge';
import { setHeadlessReportedVideoId } from './headless';

let theaterAppliedForVideoId: string | null = null;

export function ensureTheaterMode(attempt = 0) {
  if (IS_HEADLESS_TAB || !settings.defaultTheaterMode) return;
  if (window.location.pathname !== '/watch') return;
  if (!currentVideoId || theaterAppliedForVideoId === currentVideoId) return;

  const flexy = document.querySelector('ytd-watch-flexy');
  if (!flexy) {
    if (attempt < 8) window.setTimeout(() => ensureTheaterMode(attempt + 1), 350);
    return;
  }
  if (flexy.hasAttribute('theater')) {
    theaterAppliedForVideoId = currentVideoId;
    return;
  }
  const sizeBtn = document.querySelector<HTMLButtonElement>('.ytp-size-button');
  if (!sizeBtn) {
    if (attempt < 8) window.setTimeout(() => ensureTheaterMode(attempt + 1), 350);
    return;
  }
  theaterAppliedForVideoId = currentVideoId;
  sizeBtn.click();
}

export async function loadVideoContext(videoId: string, forceRefresh = false) {
  // Leaving a Focus span by navigating away: give the viewer their own speed back first.
  if (!IS_HEADLESS_TAB) {
    runPlanPlayback(getVideoElement(), null);
    resetPeakPlayback(getVideoElement());
  }
  setPlanState(resetPlanSuggestions(planState));
  setProtectedSpans([]);
  state.protectedSpans = [];
  if (currentVideoId !== videoId) delete state.deepScanDraft;
  setCurrentVideoId(videoId);
  setHeadlessReportedVideoId(null);
  skippedOrHandledUuids.clear();
  suggestedUuids.clear();
  undoneUuids.clear();
  skippedChapterIds.clear();
  undoneChapterIds.clear();
  undonePlanSegmentIds.clear();
  skipHistory.clear();
  setActiveWatchPlan(null);
  state.activeWatchPlan = null;
  state.lastSkipInfo = null;
  state.transcriptVerification = undefined;
  setActiveMutedUuid(null);
  ensureTheaterMode(0);

  state.meta = null;
  state.youtubeChapters = [];
  state.storyboardSpec = undefined;
  state.heatmapPeaks = [];
  state.sponsorSegments = [];
  state.aiSponsors = [];
  state.deepScanSaved = false;
  state.transcript = [];
  state.transcriptStatus = 'loading';
  state.transcriptError = undefined;
  state.kbEntry = null;

  // Ask MAIN world for metadata + chapters + trigger transcript fetch
  sendToMainWorld({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
  sendToMainWorld({ type: 'CHAPTERMIND_FETCH_TRANSCRIPT', videoId, forceRefresh });
  // Handshake timed out earlier: the requests above are queued; wait for the ACK once more.
  if (mainBridge.retry()) armBridgeAckTimeout();
  if (mainBridge.state === 'failed') markBridgeUnavailable();

  if (IS_HEADLESS_TAB) {
    return;
  }

  // Fetch SponsorBlock + saved Knowledge Base entry + pinned spans + saved Deep Scan in parallel
  const [sbRes, kbRes, pinRes, deepScanRes] = await Promise.all([
    sendRuntimeMessage<{ segments?: SponsorSegment[] }>({
      type: 'FETCH_SPONSORBLOCK',
      videoId,
    }).catch(() => ({ segments: [] })),
    sendRuntimeMessage<{ entry?: KnowledgeEntry | null }>({
      type: 'KB_GET',
      videoId,
    }).catch(() => ({ entry: null })),
    sendRuntimeMessage<{ spans?: ProtectedSpan[] }>({
      type: 'PROTECTED_SPANS_GET',
      videoId,
    }).catch(() => ({ spans: [] as ProtectedSpan[] })),
    sendRuntimeMessage<{ saved?: boolean; segments?: SponsorSegment[] }>({
      type: 'DEEP_SCAN_GET',
      videoId,
    }).catch(() => ({ saved: false, segments: [] as SponsorSegment[] })),
  ]);

  if (currentVideoId !== videoId) return;

  setProtectedSpans(Array.isArray(pinRes?.spans) ? pinRes.spans : []);
  state.protectedSpans = protectedSpans;

  state.sponsorSegments = sbRes.segments ?? [];
  state.kbEntry = kbRes.entry ?? null;
  if (deepScanRes?.saved && Array.isArray(deepScanRes.segments)) {
    state.aiSponsors = deepScanRes.segments;
    state.deepScanSaved = true;
  } else {
    state.aiSponsors = kbRes.entry?.aiSponsors ?? [];
    state.deepScanSaved = false;
  }

  renderTimelineOverlay();
  renderInPageStrip();
  broadcastStateToPanel(true);
}
