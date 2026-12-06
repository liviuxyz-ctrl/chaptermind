import type { Chapter } from '../../shared/types';
import { extractMostReplayedPeaksFromSvgPath } from '../../shared/heatmap';
import { clipSkipTargetToProtected, rangeOverlapsProtected } from '../../shared/protected-spans';
import { CATEGORY_LABELS } from '../../shared/sponsorblock';
import { getActiveChapter } from '../../shared/chapters';
import { evaluateChapterRelevance } from '../../shared/interests';
import { resolveSmartJunkAction } from '../../shared/focus-filter';
import { syncCrispVoice } from '../voice-enhancer';
import { suggestToastId } from '../strip-ui';
import {
  activeMutedUuid,
  getAllSkipSegments,
  getEffectiveChapters,
  getEffectivePaceMode,
  protectedSpans,
  setActiveMutedUuid,
  settings,
  skippedChapterIds,
  skippedOrHandledUuids,
  state,
  suggestedUuids,
  undoneChapterIds,
  undoneUuids,
} from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel, sendRuntimeMessage } from '../runtime';
import { performSkip } from './skip';
import { maybeApplyDynamicPace } from './pace';
import { runPlanPlayback } from './plan';
import { refreshHeatmapSponsorHints, runPeakFocus, tickPeakReel } from './peaks';
import { renderInPageStrip, renderInPageStripActiveOnly } from '../hud/strip';
import { showChapterSkipToast, showSkipSuggestionToast, showSkipToast } from '../hud/toasts';
import { buildPlaybackTick, nonTickStateSignature, shouldSendPeriodicFullBroadcast } from '../../shared/playback-tick';
import { offerPlaybackTick } from './tick-port';

let lastBroadcastTime = 0;
let lastBroadcastSig: string | null = null;
let lastWatchProgressPingAt = 0;
let lastWatchProgressVideoId = '';

/** Auto-Fluff toggle (categoryRules.filler = skip) is the explicit opt-in for auto-skipping AI-detected segments. */
export function aiAutoSkipOptIn(): boolean {
  return settings.categoryRules?.filler === 'skip';
}

export function getNextNonSkippedTime(chapters: Chapter[], currentChapter: Chapter): number {
  const sorted = [...chapters].sort((a, b) => a.startTime - b.startTime);
  const idx = sorted.findIndex((c) => c.id === currentChapter.id);
  for (let i = idx + 1; i < sorted.length; i++) {
    const candidate = sorted[i];
    if (!candidate) continue;
    if (evaluateChapterRelevance(candidate, settings).relevance !== 'skip') {
      return candidate.startTime;
    }
  }
  return Math.max(currentChapter.endTime, currentChapter.startTime + 1);
}

export function handlePlaybackTick() {
  const video = getVideoElement();
  if (!video) return;
  const playerEl = document.getElementById('movie_player');
  if (playerEl?.classList.contains('ad-showing')) return;

  state.currentTimeSec = video.currentTime;
  state.paused = video.paused;
  if (Number.isFinite(video.playbackRate) && Math.abs((state.playbackRate ?? 1) - video.playbackRate) > 0.005) {
    state.playbackRate = video.playbackRate;
    syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), video.playbackRate);
    renderInPageStrip();
    broadcastStateToPanel(true);
  } else if (settings.crispVoiceEnabled) {
    syncCrispVoice(video, true, video.playbackRate);
  }

  const activePaceMode = getEffectivePaceMode();
  if ((activePaceMode === 'window' || activePaceMode === 'chapter') && !video.paused) {
    maybeApplyDynamicPace(video, false);
  }

  if (state.meta && (!state.meta.durationSec || state.meta.durationSec < video.duration)) {
    if (Number.isFinite(video.duration) && video.duration > 0) {
      state.meta.durationSec = Math.round(video.duration);
    }
  }

  // Fallback: if YouTube rendered .ytp-heat-map-path lazily after video load, read it once
  if ((!state.heatmapPeaks || state.heatmapPeaks.length === 0) && state.meta?.durationSec) {
    const svgPath = document.querySelector('.ytp-heat-map-path')?.getAttribute('d');
    if (svgPath) {
      const svgPeaks = extractMostReplayedPeaksFromSvgPath(svgPath, state.meta.durationSec);
      if (svgPeaks.length > 0) {
        state.heatmapPeaks = svgPeaks;
        renderInPageStrip();
        broadcastStateToPanel(true);
      }
    }
  }

  // #4: derive suggestion-only sponsor hints before sharp Most Replayed peaks when ready
  refreshHeatmapSponsorHints();

  // #3: advance the Play Peaks highlight reel if active
  tickPeakReel(video);

  // Unmute if we left the muted segment
  if (activeMutedUuid) {
    const seg = getAllSkipSegments().find((s) => s.uuid === activeMutedUuid);
    if (!seg || video.currentTime < seg.startTime || video.currentTime >= seg.endTime) {
      video.muted = false;
      setActiveMutedUuid(null);
    }
  }

  // Dismiss any active segment Skip? suggestion once playback leaves its segment
  // (plan suggestions are dismissed by the plan state machine below).
  const activeSuggestToast = document.getElementById(suggestToastId('segment'));
  if (activeSuggestToast?.dataset.segUuid) {
    const sugSeg = getAllSkipSegments().find((s) => s.uuid === activeSuggestToast.dataset.segUuid);
    if (!sugSeg || video.currentTime < sugSeg.startTime - 0.5 || video.currentTime >= sugSeg.endTime) {
      activeSuggestToast.remove();
    }
  }

  if (settings.sponsorBlockEnabled) {
    const t = video.currentTime;
    for (const seg of getAllSkipSegments()) {
      if (seg.disabled || undoneUuids.has(seg.uuid)) continue;
      if (seg.actionType === 'chapter' || seg.actionType === 'poi') continue;

      let rule = settings.categoryRules[seg.category] ?? 'show';
      if (rule === 'ignore') continue;
      if (seg.source === 'heatmap') {
        // #4: Heatmap-derived sponsor hints are STRICTLY suggestion-only and never touch pinned spans.
        if (rangeOverlapsProtected(protectedSpans, seg.startTime, seg.endTime)) continue;
        rule = 'show';
      } else if (seg.source === 'ai') {
        // D11 / #21: AI-detected segments (Deep Scan, fluff, repeats) never touch a pinned span,
        // respect Smart Junk vs Personality rules (jokes default to 'keep'),
        // and are only auto-skipped when the viewer opted in with the Auto-Fluff toggle.
        if (rangeOverlapsProtected(protectedSpans, seg.startTime, seg.endTime)) continue;
        const junkAction = resolveSmartJunkAction(seg, settings.smartJunkRules);
        if (junkAction === 'keep') continue;
        if (junkAction === 'suggest') {
          rule = 'show';
        } else if (junkAction === 'skip') {
          rule = aiAutoSkipOptIn() ? 'skip' : 'show';
        } else if (rule === 'skip' && !aiAutoSkipOptIn()) {
          rule = 'show';
        }
      }

      if (t >= seg.startTime && t < seg.endTime - 0.35) {
        if (rule === 'show') {
          if (!suggestedUuids.has(seg.uuid) && seg.endTime - t >= 2) {
            suggestedUuids.add(seg.uuid);
            showSkipSuggestionToast(seg);
          }
          continue;
        }
        if (rule === 'skip' || (seg.actionType === 'full' && seg.source !== 'ai')) {
          if (!skippedOrHandledUuids.has(seg.uuid)) {
            skippedOrHandledUuids.add(seg.uuid);
            const targetTime =
              seg.actionType === 'full' && state.meta?.durationSec
                ? Math.max(seg.endTime, state.meta.durationSec - 0.5)
                : seg.endTime;
            performSkip(
              t,
              targetTime,
              `Skipped ${CATEGORY_LABELS[seg.category] || seg.category}`,
              'segment',
              seg.uuid
            );
            showSkipToast(seg, 'skipped');
            break;
          }
        } else if (rule === 'mute') {
          if (!video.muted) {
            video.muted = true;
            setActiveMutedUuid(seg.uuid);
            if (!skippedOrHandledUuids.has(seg.uuid)) {
              skippedOrHandledUuids.add(seg.uuid);
              showSkipToast(seg, 'muted');
            }
          }
        }
      }
    }
  }

  // Auto-skip chapters matching user's "Don't Care" interest filter
  if (settings.autoSkipIgnoredChapters) {
    const chapters = getEffectiveChapters();
    const active = getActiveChapter(chapters, video.currentTime);
    if (
      active &&
      !undoneChapterIds.has(active.id) &&
      !skippedChapterIds.has(active.id) &&
      active.endTime > active.startTime + 2 &&
      video.currentTime >= active.startTime &&
      video.currentTime < active.endTime - 0.5
    ) {
      const evalRes = evaluateChapterRelevance(active, settings);
      if (evalRes.relevance === 'skip') {
        // #21: never jump into or over a pinned span; stop at its start instead.
        const jumpTarget = clipSkipTargetToProtected(
          protectedSpans,
          video.currentTime,
          getNextNonSkippedTime(chapters, active)
        );
        if (jumpTarget - video.currentTime >= 1) {
          skippedChapterIds.add(active.id);
          // fromSec is captured before the seek (previously read after it, so undo went nowhere).
          performSkip(video.currentTime, jumpTarget, `Skipped "${active.title}"`, 'chapter', active.id);
          showChapterSkipToast(active, evalRes.reason || "Don't care");
        }
      }
    }
  }

  // #20: plan playback — Focus lowers the speed, Normal leaves it, Skip? only suggests.
  runPlanPlayback(video);

  // #2: optional crowd-driven Focus 1.0x slow-down during high-intensity Most Replayed peaks.
  runPeakFocus(video);

  renderInPageStripActiveOnly();

  const now = Date.now();
  // Silently track watch progress for saved Library videos (throttled to once per 15s)
  if (
    settings.autoTrackWatchProgress !== false &&
    state.kbEntry &&
    state.meta?.videoId &&
    state.kbEntry.videoId === state.meta.videoId &&
    !video.paused &&
    video.currentTime >= 10 &&
    (lastWatchProgressVideoId !== state.meta.videoId || now - lastWatchProgressPingAt >= 15_000)
  ) {
    const vid = state.meta.videoId;
    lastWatchProgressVideoId = vid;
    lastWatchProgressPingAt = now;
    void sendRuntimeMessage<{ changed?: boolean; entry?: typeof state.kbEntry }>({
      type: 'KB_UPDATE_WATCH_PROGRESS',
      videoId: vid,
      currentTimeSec: video.currentTime,
      durationSec: state.meta.durationSec || Math.round(video.duration || 0),
    })
      .then((res) => {
        if (res?.changed && res.entry && state.meta?.videoId === vid) {
          state.kbEntry = res.entry;
          broadcastStateToPanel(true);
        }
      })
      .catch(() => {});
  }
  // #26: ticks go over every open cm-playback port; only while one of them is the side panel page
  // do pure time advances skip the full broadcast (non-tick changes and the safety net still send).
  // With no side-panel port this is exactly the legacy 900 ms broadcast.
  const portConnected = offerPlaybackTick(buildPlaybackTick(state), now);
  const signature = portConnected ? nonTickStateSignature(state) : undefined;
  if (
    shouldSendPeriodicFullBroadcast({
      portConnected,
      now,
      lastBroadcastAt: lastBroadcastTime,
      signature,
      lastSignature: lastBroadcastSig,
    })
  ) {
    lastBroadcastTime = now;
    lastBroadcastSig = signature ?? null;
    broadcastStateToPanel(false);
  }
}
