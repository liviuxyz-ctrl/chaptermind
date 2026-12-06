import type {
  ActiveVideoState,
  Chapter,
  ExtensionSettings,
  KnowledgeEntry,
  PaceMode,
  QueueJob,
  RuntimeMessage,
  SponsorSegment,
} from '../shared/types';
import { extractYouTubeVideoId } from '../shared/youtube-url';
import { DEFAULT_SETTINGS } from '../shared/types';
import {
  estimateChapterPace,
  estimateLocalPace,
  estimateSpeakerPace,
  normalizePlaybackRate,
  stepDynamicPlaybackRate,
} from '../shared/pace';
import { extractMostReplayedPeaksFromSvgPath } from '../shared/heatmap';
import { verifyTranscriptOwnership } from '../shared/transcript';
import { SkipHistory, type SkipHistoryRecord, type SkipUndoType } from '../shared/skip-history';
import { validateMainWorldMessage } from '../shared/bridge-validate';
import type { WatchPlan } from '../shared/watch-plan';
import { measureAudioRmsDb, syncCrispVoice } from './voice-enhancer';
import {
  CATEGORY_COLORS,
  CATEGORY_LABELS,
  extractSponsorBlockChapters,
} from '../shared/sponsorblock';
import {
  formatTimestamp,
  getActiveChapter,
  getAdjacentChapter,
  mergeChapters,
} from '../shared/chapters';
import {
  addUniqueTopic,
  evaluateChapterRelevance,
  removeTopic,
  toggleChapterIgnore,
} from '../shared/interests';

const state: ActiveVideoState = {
  meta: null,
  currentTimeSec: 0,
  paused: true,
  youtubeChapters: [],
  sponsorSegments: [],
  aiSponsors: [],
  transcript: [],
  transcriptStatus: 'idle',
  kbEntry: null,
};

let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let currentVideoId: string | null = null;
const skippedOrHandledUuids = new Set<string>();
const suggestedUuids = new Set<string>();
const undoneUuids = new Set<string>();
const skippedChapterIds = new Set<string>();
const undoneChapterIds = new Set<string>();
const skippedPlanSegmentIds = new Set<string>();
const undonePlanSegmentIds = new Set<string>();
const skipHistory = new SkipHistory();
// Fingerprint -> videoId of transcripts this tab has already accepted (G-4 ownership check).
const seenTranscriptFingerprints = new Map<string, string>();
let activeWatchPlan: WatchPlan | null = null;
let lastAppliedPlanSegId: string | null = null;
let activeMutedUuid: string | null = null;
let hudHost: HTMLElement | null = null;
let hudShadow: ShadowRoot | null = null;
let stripCollapsed = false;
let filtersExpanded = false;
let toastTimer: number | null = null;
let lastBroadcastTime = 0;
let lastDynamicPaceAdjustAt = 0;
let theaterAppliedForVideoId: string | null = null;
let silenceLoopTimer: number | null = null;
let silenceBaseRate = 1.0;
let silenceStartedAt: number | null = null;
let inSilenceBoost = false;

function getEffectivePaceMode(): PaceMode {
  if (settings.paceMode && settings.paceMode !== 'off') return settings.paceMode;
  return settings.dynamicPaceEnabled ? 'window' : 'off';
}

function sendRuntimeMessage<T = unknown>(message: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response as T);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function getWatchVideoId(): string | null {
  try {
    const url = new URL(window.location.href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const shorts = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{6,})/);
    if (shorts?.[1]) return shorts[1];
  } catch {
    // ignore
  }
  return null;
}

function getVideoElement(): HTMLVideoElement | null {
  return document.querySelector('video.html5-main-video') ?? document.querySelector('video');
}

function getEffectiveChapters(): Chapter[] {
  const sbChapters = extractSponsorBlockChapters(
    state.sponsorSegments,
    state.meta?.durationSec ?? 0
  );
  const aiChapters = state.kbEntry?.chapters ?? [];
  return mergeChapters(
    state.youtubeChapters,
    sbChapters,
    aiChapters,
    settings.chapterFilterMode,
    state.meta?.durationSec ?? 0
  );
}

function getAllSkipSegments(): SponsorSegment[] {
  return [...state.sponsorSegments, ...state.aiSponsors].sort(
    (a, b) => a.startTime - b.startTime
  );
}

/**
 * The single path for every programmatic forward skip: records it in skipHistory (so Alt+Z,
 * the panel's UNDO_LAST_SKIP and the toast buttons can reverse it), then seeks.
 * `fromSec` must be captured before any seek.
 */
function performSkip(
  fromSec: number,
  toSec: number,
  reason: string,
  undoType: SkipUndoType = 'manual',
  undoId = ''
) {
  if (skipHistory.push({ fromSec, toSec, reason, undoType, undoId })) {
    state.lastSkipInfo = { fromSec, toSec, reason };
  }
  seekTo(toSec);
}

function applySkipUndo(last: SkipHistoryRecord) {
  if (last.undoType === 'segment') {
    undoneUuids.add(last.undoId);
    skippedOrHandledUuids.delete(last.undoId);
  } else if (last.undoType === 'chapter') {
    undoneChapterIds.add(last.undoId);
    skippedChapterIds.delete(last.undoId);
  } else if (last.undoType === 'plan') {
    undonePlanSegmentIds.add(last.undoId);
    skippedPlanSegmentIds.delete(last.undoId);
  }
  const prev = skipHistory.peek();
  state.lastSkipInfo = prev ? { fromSec: prev.fromSec, toSec: prev.toSec, reason: prev.reason } : null;
  seekTo(last.fromSec);
  renderInPageStrip();
  broadcastStateToPanel(true);
}

function undoLastSkip(): boolean {
  const last = skipHistory.pop();
  if (!last) return false;
  applySkipUndo(last);
  return true;
}

/** Toast Undo / Watch Anyway: reverse exactly that skip from the shared stack. */
function undoSpecificSkip(undoType: SkipUndoType, undoId: string): boolean {
  const rec = skipHistory.removeLatest(undoType, undoId);
  if (!rec) return false;
  applySkipUndo(rec);
  return true;
}

function updateTranscriptVerification() {
  if (!state.meta || state.transcript.length === 0) {
    state.transcriptVerification = undefined;
    return;
  }
  state.transcriptVerification = verifyTranscriptOwnership(
    state.meta,
    state.transcript,
    seenTranscriptFingerprints
  );
}

function setPlaybackRate(rate: number) {
  const clamped = normalizePlaybackRate(rate);
  if (!inSilenceBoost) {
    silenceBaseRate = clamped;
  }
  const video = getVideoElement();
  if (video) {
    video.playbackRate = clamped;
    syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), clamped);
  }
  state.playbackRate = clamped;
  renderInPageStrip();
  broadcastStateToPanel(true);
}

function syncSilenceBoostLoop() {
  const active = getEffectivePaceMode() === 'silence';
  if (!active) {
    if (silenceLoopTimer !== null) {
      window.clearInterval(silenceLoopTimer);
      silenceLoopTimer = null;
    }
    if (inSilenceBoost) {
      inSilenceBoost = false;
      silenceStartedAt = null;
      const video = getVideoElement();
      if (video) {
        video.playbackRate = silenceBaseRate;
        syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), silenceBaseRate);
      }
      state.playbackRate = silenceBaseRate;
      broadcastStateToPanel(true);
    }
    return;
  }

  if (silenceLoopTimer !== null) return;
  const initVideo = getVideoElement();
  if (initVideo && !inSilenceBoost) {
    silenceBaseRate = normalizePlaybackRate(initVideo.playbackRate || 1);
  }

  silenceLoopTimer = window.setInterval(() => {
    const video = getVideoElement();
    if (!video || video.paused || getEffectivePaceMode() !== 'silence') {
      silenceStartedAt = null;
      return;
    }
    const db = measureAudioRmsDb(video);
    if (db === null) return;

    const thresh = settings.silenceThresholdDb ?? -38;
    const boostRate = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);

    if (db < thresh) {
      if (silenceStartedAt === null) {
        silenceStartedAt = Date.now();
      } else if (!inSilenceBoost && Date.now() - silenceStartedAt >= 280) {
        inSilenceBoost = true;
        video.playbackRate = boostRate;
        syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), boostRate);
        state.playbackRate = boostRate;
        broadcastStateToPanel(false);
      }
    } else if (db >= thresh + 3) {
      silenceStartedAt = null;
      if (inSilenceBoost) {
        inSilenceBoost = false;
        video.playbackRate = silenceBaseRate;
        syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), silenceBaseRate);
        state.playbackRate = silenceBaseRate;
        broadcastStateToPanel(false);
      }
    }
  }, 80);
}

function maybeApplyDynamicPace(video: HTMLVideoElement | null, force = false) {
  const mode = getEffectivePaceMode();
  if (!video || (mode !== 'window' && mode !== 'chapter') || state.transcript.length === 0) return;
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
  if (Math.abs(nextRate - currentRate) >= 0.025) {
    video.playbackRate = nextRate;
    syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), nextRate);
    state.playbackRate = nextRate;
    renderInPageStrip();
    broadcastStateToPanel(true);
  }
}

function seekTo(seconds: number) {
  const video = getVideoElement();
  const target = Math.max(0, seconds);
  window.postMessage(
    { source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: target },
    '*'
  );
  if (video) {
    video.currentTime = target;
  }
  state.currentTimeSec = target;
  renderTimelineOverlay();
  renderInPageStrip();
  broadcastStateToPanel(true);
}

/** One stacked container for all in-player toasts so they never overlap (U-25). */
function getToastStack(player: HTMLElement): HTMLElement {
  let stack = document.getElementById('chaptermind-toast-stack');
  if (!stack || stack.parentElement !== player) {
    stack?.remove();
    stack = document.createElement('div');
    stack.id = 'chaptermind-toast-stack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    Object.assign(stack.style, {
      position: 'absolute',
      right: '16px',
      bottom: '68px',
      zIndex: '9999',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-end',
      gap: '8px',
      maxWidth: '440px',
      pointerEvents: 'none',
    });
    player.appendChild(stack);
  }
  return stack;
}

function showSkipToast(segment: SponsorSegment, action: 'skipped' | 'muted') {
  const player = document.getElementById('movie_player');
  if (!player) return;

  let toast = document.getElementById('chaptermind-skip-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'chaptermind-skip-toast';
    Object.assign(toast.style, {
      pointerEvents: 'auto',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '8px 12px',
      borderRadius: '10px',
      background: 'rgba(15, 17, 23, 0.92)',
      border: '1px solid rgba(255, 255, 255, 0.16)',
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      backdropFilter: 'blur(8px)',
    });
  }
  getToastStack(player).appendChild(toast);

  toast.textContent = '';

  const dot = document.createElement('span');
  Object.assign(dot.style, {
    width: '8px',
    height: '8px',
    borderRadius: '999px',
    background: CATEGORY_COLORS[segment.category] || '#00d400',
    flexShrink: '0',
  });

  const label = document.createElement('span');
  const dur = Math.max(1, Math.round(segment.endTime - segment.startTime));
  const prefix = segment.source === 'ai' ? 'AI ' : '';
  const verb = action === 'skipped' ? 'Skipped' : 'Muted';
  label.textContent = `${verb} ${prefix}${CATEGORY_LABELS[segment.category] || segment.category} (${dur}s)`;

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.textContent = 'Undo';
  Object.assign(undoBtn.style, {
    background: 'rgba(255,255,255,0.12)',
    color: '#ffffff',
    border: 'none',
    borderRadius: '6px',
    padding: '3px 8px',
    cursor: 'pointer',
    fontSize: '11px',
    fontWeight: '600',
  });
  undoBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (action === 'skipped') {
      // Pop this skip from the shared stack (same one Alt+Z uses) so no stale entry remains.
      undoSpecificSkip('segment', segment.uuid);
      undoneUuids.add(segment.uuid);
    } else {
      undoneUuids.add(segment.uuid);
      const video = getVideoElement();
      if (video) {
        video.muted = false;
        activeMutedUuid = null;
        seekTo(segment.startTime);
      }
    }
    toast?.remove();
  });

  toast.append(dot, label, undoBtn);

  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    document.getElementById('chaptermind-skip-toast')?.remove();
  }, 4500);
}

function showSkipSuggestionToast(segment: SponsorSegment) {
  const player = document.getElementById('movie_player');
  if (!player) return;

  let toast = document.getElementById('chaptermind-suggest-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'chaptermind-suggest-toast';
    Object.assign(toast.style, {
      pointerEvents: 'auto',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      maxWidth: '420px',
      padding: '8px 12px',
      borderRadius: '10px',
      background: 'rgba(15, 17, 23, 0.94)',
      border: '1px solid rgba(251, 191, 36, 0.45)',
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.5)',
      backdropFilter: 'blur(8px)',
    });
  }
  getToastStack(player).appendChild(toast);

  toast.dataset.segUuid = segment.uuid;
  toast.textContent = '';

  const dot = document.createElement('span');
  Object.assign(dot.style, {
    width: '8px',
    height: '8px',
    borderRadius: '999px',
    background: CATEGORY_COLORS[segment.category] || '#fbbf24',
    flexShrink: '0',
  });

  const dur = Math.max(1, Math.round(segment.endTime - segment.startTime));
  const label = document.createElement('span');
  const transcriptPreview =
    !segment.description && state.transcript.length > 0
      ? state.transcript
          .filter((c, idx) => {
            const nextStart = state.transcript[idx + 1]?.startSec;
            const cueEnd =
              c.durationSec && c.durationSec > 0
                ? c.startSec + c.durationSec
                : nextStart !== undefined
                  ? nextStart
                  : c.startSec + 8;
            const winEnd = Math.max(segment.endTime + 1, segment.startTime + 8);
            return cueEnd > Math.max(0, segment.startTime - 1) && c.startSec < winEnd;
          })
          .map((c) => c.text.trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .slice(0, 85)
      : '';
  const reason =
    segment.description?.trim() ||
    (transcriptPreview
      ? `${CATEGORY_LABELS[segment.category] || segment.category}: “${transcriptPreview}…”`
      : CATEGORY_LABELS[segment.category] || segment.category);
  label.textContent = `Maybe skip: ${reason} (${dur}s)`;
  Object.assign(label.style, {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  });

  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.textContent = 'Skip ⏭';
  Object.assign(skipBtn.style, {
    background: 'rgba(251, 191, 36, 0.22)',
    color: '#fde68a',
    border: '1px solid rgba(251, 191, 36, 0.5)',
    borderRadius: '6px',
    padding: '3px 8px',
    cursor: 'pointer',
    fontSize: '11px',
    fontWeight: '700',
    flexShrink: '0',
  });
  skipBtn.setAttribute('aria-label', `Skip to ${formatTimestamp(segment.endTime)}`);
  skipBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    performSkip(
      getVideoElement()?.currentTime ?? state.currentTimeSec,
      segment.endTime,
      `Skipped ${CATEGORY_LABELS[segment.category] || segment.category}`,
      'segment',
      segment.uuid
    );
    toast?.remove();
  });

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.textContent = '✕';
  dismissBtn.title = 'Dismiss suggestion';
  dismissBtn.setAttribute('aria-label', 'Dismiss skip suggestion');
  Object.assign(dismissBtn.style, {
    background: 'transparent',
    color: '#9ca3af',
    border: 'none',
    cursor: 'pointer',
    fontSize: '12px',
    padding: '2px 4px',
    flexShrink: '0',
  });
  dismissBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toast?.remove();
  });

  toast.append(dot, label, skipBtn, dismissBtn);
}

function showChapterSkipToast(
  chapter: Chapter,
  reason: string,
  undoType: 'chapter' | 'plan' = 'chapter'
) {
  const player = document.getElementById('movie_player');
  if (!player) return;

  let toast = document.getElementById('chaptermind-skip-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'chaptermind-skip-toast';
    Object.assign(toast.style, {
      pointerEvents: 'auto',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '8px 12px',
      borderRadius: '10px',
      background: 'rgba(15, 17, 23, 0.92)',
      border: '1px solid rgba(249, 115, 22, 0.5)',
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      backdropFilter: 'blur(8px)',
    });
  }
  getToastStack(player).appendChild(toast);

  toast.textContent = '';

  const dot = document.createElement('span');
  Object.assign(dot.style, {
    width: '8px',
    height: '8px',
    borderRadius: '999px',
    background: '#f97316',
    flexShrink: '0',
  });

  const label = document.createElement('span');
  label.textContent = `Skipped "${chapter.title}" (${reason})`;

  const watchBtn = document.createElement('button');
  watchBtn.type = 'button';
  watchBtn.textContent = 'Watch Anyway';
  Object.assign(watchBtn.style, {
    background: 'rgba(255,255,255,0.12)',
    color: '#ffffff',
    border: 'none',
    borderRadius: '6px',
    padding: '3px 8px',
    cursor: 'pointer',
    fontSize: '11px',
    fontWeight: '600',
  });
  watchBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    // Pop this skip from the shared stack (same one Alt+Z uses) so no stale entry remains.
    if (!undoSpecificSkip(undoType, chapter.id)) {
      if (undoType === 'plan') undonePlanSegmentIds.add(chapter.id);
      else undoneChapterIds.add(chapter.id);
    }
    toast?.remove();
  });

  toast.append(dot, label, watchBtn);

  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    document.getElementById('chaptermind-skip-toast')?.remove();
  }, 4500);
}

function getNextNonSkippedTime(chapters: Chapter[], currentChapter: Chapter): number {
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

function handlePlaybackTick() {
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

  // Unmute if we left the muted segment
  if (activeMutedUuid) {
    const seg = getAllSkipSegments().find((s) => s.uuid === activeMutedUuid);
    if (!seg || video.currentTime < seg.startTime || video.currentTime >= seg.endTime) {
      video.muted = false;
      activeMutedUuid = null;
    }
  }

  // Dismiss any active Maybe Skip suggestion toast once playback leaves its segment
  const activeSuggestToast = document.getElementById('chaptermind-suggest-toast');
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

      const rule = settings.categoryRules[seg.category] ?? 'show';
      if (rule === 'ignore') continue;

      if (t >= seg.startTime && t < seg.endTime - 0.35) {
        if (rule === 'show') {
          if (!suggestedUuids.has(seg.uuid) && seg.endTime - t >= 2) {
            suggestedUuids.add(seg.uuid);
            showSkipSuggestionToast(seg);
          }
          continue;
        }
        if (rule === 'skip' || seg.actionType === 'full') {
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
            activeMutedUuid = seg.uuid;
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
        skippedChapterIds.add(active.id);
        const jumpTarget = getNextNonSkippedTime(chapters, active);
        // fromSec is captured before the seek (previously read after it, so undo went nowhere).
        performSkip(video.currentTime, jumpTarget, `Skipped "${active.title}"`, 'chapter', active.id);
        showChapterSkipToast(active, evalRes.reason || "Don't care");
      }
    }
  }

  // Active "Watch in X minutes" Cut Plan enforcement (deterministic playback controller)
  if (
    activeWatchPlan &&
    activeWatchPlan.videoId === currentVideoId &&
    state.transcriptVerification?.ok !== false
  ) {
    const t = video.currentTime;
    const seg = activeWatchPlan.segments.find((s) => t >= s.startSec && t < s.endSec - 0.35);
    if (seg) {
      if (
        seg.action === 'skip' &&
        !seg.protected &&
        !undonePlanSegmentIds.has(seg.id) &&
        !skippedPlanSegmentIds.has(seg.id)
      ) {
        skippedPlanSegmentIds.add(seg.id);
        performSkip(t, seg.endSec, `Watch Cut skipped "${seg.title}"`, 'plan', seg.id);
        showChapterSkipToast(
          { id: seg.id, title: seg.title, startTime: seg.startSec, endTime: seg.endSec, source: 'ai' },
          seg.reason || 'Watch Cut',
          'plan'
        );
      } else if (seg.action !== 'skip' && seg.playbackRate > 0 && lastAppliedPlanSegId !== seg.id) {
        lastAppliedPlanSegId = seg.id;
        setPlaybackRate(seg.playbackRate);
      }
    }
  }

  renderInPageStripActiveOnly();

  const now = Date.now();
  if (now - lastBroadcastTime > 900) {
    lastBroadcastTime = now;
    broadcastStateToPanel(false);
  }
}

function renderTimelineOverlay() {
  const progressBar = document.querySelector('.ytp-progress-bar');
  const video = getVideoElement();
  const duration = state.meta?.durationSec || (video && Number.isFinite(video.duration) ? video.duration : 0);
  if (!progressBar || duration <= 0) return;

  let overlay = document.getElementById('chaptermind-timeline-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'chaptermind-timeline-overlay';
    Object.assign(overlay.style, {
      position: 'absolute',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '35',
    });
    progressBar.appendChild(overlay);
  }
  overlay.textContent = '';

  // SponsorBlock + AI sponsor bars
  for (const seg of getAllSkipSegments()) {
    if (seg.disabled || seg.category === 'chapter') continue;
    const rule = settings.categoryRules[seg.category] ?? 'show';
    if (rule === 'ignore') continue;

    const leftPct = Math.max(0, Math.min(100, (seg.startTime / duration) * 100));
    const widthPct =
      seg.actionType === 'poi'
        ? 0.8
        : Math.max(0.4, Math.min(100 - leftPct, ((seg.endTime - seg.startTime) / duration) * 100));

    const bar = document.createElement('div');
    const color = CATEGORY_COLORS[seg.category] || '#00d400';
    Object.assign(bar.style, {
      position: 'absolute',
      left: `${leftPct}%`,
      width: `${widthPct}%`,
      top: '0',
      bottom: '0',
      background:
        seg.source === 'ai'
          ? `repeating-linear-gradient(45deg, ${color}, ${color} 3px, rgba(0,0,0,0.45) 3px, rgba(0,0,0,0.45) 6px)`
          : color,
      opacity: '0.88',
      borderRadius: '1px',
    });
    overlay.appendChild(bar);
  }

  // Chapter tick markers + ignored/interest highlights
  const chapters = getEffectiveChapters();
  for (const ch of chapters) {
    const rel = evaluateChapterRelevance(ch, settings).relevance;
    if (rel === 'skip' && ch.endTime > ch.startTime) {
      const leftPct = Math.max(0, Math.min(100, (ch.startTime / duration) * 100));
      const widthPct = Math.max(
        0.5,
        Math.min(100 - leftPct, ((ch.endTime - ch.startTime) / duration) * 100)
      );
      const skipBar = document.createElement('div');
      Object.assign(skipBar.style, {
        position: 'absolute',
        left: `${leftPct}%`,
        width: `${widthPct}%`,
        top: '0',
        bottom: '0',
        background:
          'repeating-linear-gradient(45deg, rgba(249,115,22,0.55), rgba(249,115,22,0.55) 3px, rgba(0,0,0,0.25) 3px, rgba(0,0,0,0.25) 6px)',
      });
      overlay.appendChild(skipBar);
    }
    if (ch.startTime <= 1) continue;
    const leftPct = Math.max(0, Math.min(100, (ch.startTime / duration) * 100));
    const tick = document.createElement('div');
    Object.assign(tick.style, {
      position: 'absolute',
      left: `${leftPct}%`,
      top: '-2px',
      bottom: '-2px',
      width: '2px',
      background:
        rel === 'skip'
          ? '#f97316'
          : rel === 'must_watch'
            ? '#10b981'
            : ch.source === 'ai'
              ? '#38bdf8'
              : '#ffffff',
      opacity: '0.88',
    });
    overlay.appendChild(tick);
  }
}

function ensureHudMounted(): ShadowRoot | null {
  if (!settings.inPageHudEnabled) {
    hudHost?.remove();
    hudHost = null;
    hudShadow = null;
    return null;
  }

  // Mount inside #below (above ytd-watch-metadata) so we share #below's stacking
  // context and never get covered by YouTube's #cinematics ambient-mode overlay.
  const below = document.querySelector('#below');
  const metadata =
    below?.querySelector('ytd-watch-metadata') ??
    document.querySelector('ytd-watch-metadata') ??
    document.querySelector('#primary-inner #info');

  const parent = below ?? metadata?.parentElement ?? null;
  if (!parent) return null;

  if (!hudHost || !document.contains(hudHost) || hudHost.parentElement !== parent) {
    if (!hudHost) {
      hudHost = document.createElement('div');
      hudHost.id = 'chaptermind-inpage-host';
      hudShadow = hudHost.attachShadow({ mode: 'open' });
    }
    Object.assign(hudHost.style, {
      display: 'block',
      position: 'relative',
      zIndex: '25',
      margin: '10px 0 6px 0',
      opacity: '1',
      visibility: 'visible',
      isolation: 'isolate',
    });
    if (metadata && metadata.parentElement === parent) {
      parent.insertBefore(hudHost, metadata);
    } else {
      parent.prepend(hudHost);
    }
  }
  return hudShadow;
}

function renderInPageStrip() {
  const shadow = ensureHudMounted();
  if (!shadow) return;

  const chapters = getEffectiveChapters();
  const active = getActiveChapter(chapters, state.currentTimeSec);
  const skipSegs = getAllSkipSegments().filter(
    (s) => s.category !== 'chapter' && s.category !== 'poi_highlight' && !s.disabled
  );
  const highlight = getAllSkipSegments().find((s) => s.category === 'poi_highlight');
  const totalSponsorSec = Math.round(
    skipSegs.reduce((sum, s) => sum + Math.max(0, s.endTime - s.startTime), 0)
  );

  shadow.textContent = '';

  const style = document.createElement('style');
  style.textContent = `
    :host {
      display: block !important;
      position: relative !important;
      z-index: 25 !important;
      opacity: 1 !important;
      visibility: visible !important;
    }
    .cm-bar {
      font-family: "YouTube Sans", "Roboto", system-ui, -apple-system, sans-serif;
      background: #0f0f0f;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 12px;
      padding: 8px 12px;
      color: #f1f1f1;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .cm-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .cm-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .cm-brand {
      font-size: 11px;
      font-weight: 600;
      color: #34d399;
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.25);
      padding: 2px 7px;
      border-radius: 6px;
      flex-shrink: 0;
    }
    .cm-active {
      font-size: 12.5px;
      font-weight: 500;
      color: #f1f1f1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 440px;
    }
    .cm-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .cm-btn {
      background: #272727;
      color: #f1f1f1;
      border: 1px solid transparent;
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .cm-btn:hover { background: #3f3f3f; }
    .cm-btn-highlight { color: #f472b6; }
    .cm-btn-panel { color: #7dd3fc; }
    .cm-btn-on { color: #6ee7b7; border-color: rgba(16, 185, 129, 0.35); background: rgba(16, 185, 129, 0.12); }
    .cm-btn-off { color: #a1a1aa; }
    .cm-sb-badge {
      font-size: 11px;
      font-weight: 500;
      color: #6ee7b7;
      background: rgba(16, 185, 129, 0.1);
      border-radius: 999px;
      padding: 2px 8px;
    }
    .cm-filters-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      padding: 6px 8px;
      background: #171717;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
    }
    .cm-filter-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: rgba(249, 115, 22, 0.14);
      border: 1px solid rgba(249, 115, 22, 0.38);
      color: #fdba74;
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 11px;
      cursor: pointer;
    }
    .cm-filter-chip:hover { background: rgba(249, 115, 22, 0.25); }
    .cm-filter-input {
      background: #0f0f0f;
      color: #f1f1f1;
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 11px;
      outline: none;
      width: 190px;
    }
    .cm-pills {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
      scrollbar-width: thin;
    }
    .cm-pill-wrap {
      flex-shrink: 0;
      display: inline-flex;
      align-items: stretch;
      background: #212121;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      overflow: hidden;
    }
    .cm-pill-wrap:hover { background: #2c2c2c; }
    .cm-pill-wrap.active {
      background: #f1f1f1;
      border-color: #f1f1f1;
    }
    .cm-pill-wrap.is-care {
      border-color: rgba(16, 185, 129, 0.45);
    }
    .cm-pill-wrap.is-skip {
      opacity: 0.55;
      border-color: rgba(249, 115, 22, 0.4);
    }
    .cm-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: transparent;
      border: none;
      color: #d4d4d8;
      padding: 5px 7px 5px 9px;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .cm-pill-wrap.active .cm-pill {
      color: #0f0f0f;
      font-weight: 600;
    }
    .cm-pill-wrap.is-skip .cm-pill-title {
      text-decoration: line-through;
    }
    .cm-pill-wrap.active .cm-pill-time {
      color: #52525b;
    }
    .cm-pill-act {
      background: transparent;
      border: none;
      border-left: 1px solid rgba(255, 255, 255, 0.08);
      color: #71717a;
      padding: 0 7px;
      font-size: 11px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
    }
    .cm-pill-act:hover { color: #f4f4f5; background: rgba(255, 255, 255, 0.08); }
    .cm-pill-wrap.active .cm-pill-act {
      border-left-color: rgba(0, 0, 0, 0.14);
      color: #52525b;
    }
    .cm-pill-wrap.is-skip .cm-pill-act {
      color: #fdba74;
    }
    .cm-pill-time {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: #a1a1aa;
    }
    .cm-src-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .cm-empty {
      font-size: 12px;
      color: #a1a1aa;
    }
  `;

  const bar = document.createElement('div');
  bar.className = 'cm-bar';

  const top = document.createElement('div');
  top.className = 'cm-top';

  const left = document.createElement('div');
  left.className = 'cm-left';

  const brand = document.createElement('span');
  brand.className = 'cm-brand';
  brand.textContent = 'ChapterMind';

  const activeLabel = document.createElement('span');
  activeLabel.className = 'cm-active';
  activeLabel.id = 'cm-active-title';
  if (active) {
    const idx = chapters.findIndex((c) => c.id === active.id) + 1;
    activeLabel.textContent = `${idx}/${chapters.length} · ${active.title}`;
  } else {
    activeLabel.textContent = state.meta?.title || 'Ready';
  }

  left.append(brand, activeLabel);

  const actions = document.createElement('div');
  actions.className = 'cm-actions';

  if (skipSegs.length > 0) {
    const sbBadge = document.createElement('span');
    sbBadge.className = 'cm-sb-badge';
    sbBadge.textContent = `SB: ${skipSegs.length} seg (${formatTimestamp(totalSponsorSec)})`;
    actions.appendChild(sbBadge);
  }

  if (highlight) {
    const hlBtn = document.createElement('button');
    hlBtn.type = 'button';
    hlBtn.className = 'cm-btn cm-btn-highlight';
    hlBtn.textContent = `★ Highlight ${formatTimestamp(highlight.startTime)}`;
    hlBtn.addEventListener('click', () =>
      performSkip(
        getVideoElement()?.currentTime ?? state.currentTimeSec,
        highlight.startTime,
        'Jumped to highlight'
      )
    );
    actions.appendChild(hlBtn);
  }

  const topPeak = [...(state.heatmapPeaks ?? [])].sort((a, b) => b.intensity - a.intensity)[0];
  if (topPeak) {
    const peakBtn = document.createElement('button');
    peakBtn.type = 'button';
    peakBtn.className = 'cm-btn cm-btn-highlight';
    peakBtn.textContent = `🔥 Peak ${formatTimestamp(topPeak.startSec)}`;
    peakBtn.title = `Jump to YouTube's Most Replayed moment (${Math.round(topPeak.intensity * 100)}% intensity)`;
    peakBtn.addEventListener('click', () => seekTo(topPeak.startSec));
    actions.appendChild(peakBtn);
  }

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'cm-btn';
  prevBtn.title = 'Previous Chapter ( [ )';
  prevBtn.textContent = '◀ Prev';
  prevBtn.addEventListener('click', () => {
    const target = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, 'prev');
    if (target) seekTo(target.startTime);
  });

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'cm-btn';
  nextBtn.title = 'Next Chapter ( ] )';
  nextBtn.textContent = 'Next ▶';
  nextBtn.addEventListener('click', () => {
    const target = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, 'next');
    if (target) seekTo(target.startTime);
  });

  const panelBtn = document.createElement('button');
  panelBtn.type = 'button';
  panelBtn.className = 'cm-btn cm-btn-panel';
  panelBtn.textContent = state.kbEntry ? 'KB + AI Panel' : '✨ AI Chapters / KB';
  panelBtn.addEventListener('click', () => {
    void sendRuntimeMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
  });

  const savePartialSettings = async (partial: Partial<ExtensionSettings>) => {
    const res = await sendRuntimeMessage<{ settings?: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: partial,
    }).catch(() => ({ settings: undefined }));
    if (res.settings) {
      settings = res.settings;
    } else {
      settings = { ...settings, ...partial };
    }
    renderTimelineOverlay();
    renderInPageStrip();
  };

  const autoSkipBtn = document.createElement('button');
  autoSkipBtn.type = 'button';
  autoSkipBtn.className = `cm-btn ${settings.autoSkipIgnoredChapters ? 'cm-btn-on' : 'cm-btn-off'}`;
  autoSkipBtn.title = 'Toggle automatic skipping of Don’t Care chapters';
  autoSkipBtn.textContent = settings.autoSkipIgnoredChapters ? 'Auto-Skip ON' : 'Auto-Skip OFF';
  autoSkipBtn.addEventListener('click', () => {
    void savePartialSettings({ autoSkipIgnoredChapters: !settings.autoSkipIgnoredChapters });
  });

  const filtersBtn = document.createElement('button');
  filtersBtn.type = 'button';
  filtersBtn.className = 'cm-btn';
  filtersBtn.title = 'Show / remove Don’t Care ignore filters';
  filtersBtn.textContent = `Filters (${settings.topicsIgnore.length})`;
  filtersBtn.addEventListener('click', () => {
    filtersExpanded = !filtersExpanded;
    renderInPageStrip();
  });

  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'cm-btn';
  collapseBtn.textContent = stripCollapsed ? 'Show' : 'Hide';
  collapseBtn.addEventListener('click', () => {
    stripCollapsed = !stripCollapsed;
    renderInPageStrip();
  });

  const pace = estimateSpeakerPace(
    state.transcript,
    state.sponsorSegments,
    settings.targetWpm ?? 185
  );
  const currentRate = normalizePlaybackRate(state.playbackRate ?? getVideoElement()?.playbackRate ?? 1);
  const paceBtn = document.createElement('button');
  paceBtn.type = 'button';
  if (pace) {
    const isApplied = Math.abs(currentRate - pace.recommendedRate) < 0.03 && pace.recommendedRate > 1;
    paceBtn.className = `cm-btn ${isApplied ? 'cm-btn-on' : ''}`;
    paceBtn.textContent =
      pace.recommendedRate > 1
        ? `${isApplied ? '⚡' : '🐢'} ${currentRate !== 1 ? `${currentRate}x` : `${pace.recommendedRate}x`}`
        : `⚡ ${currentRate}x`;
    paceBtn.title = `Speaker: ${pace.wpm} WPM (${pace.label}) · Target: ${pace.targetWpm} WPM → Recommended: ${pace.recommendedRate}x (click to toggle)`;
    paceBtn.addEventListener('click', () => {
      const target = isApplied ? 1.0 : pace.recommendedRate;
      if (settings.dynamicPaceEnabled) {
        settings = { ...settings, dynamicPaceEnabled: false };
        void savePartialSettings({ dynamicPaceEnabled: false });
      }
      setPlaybackRate(target);
    });
  } else {
    paceBtn.className = 'cm-btn';
    paceBtn.textContent = `${currentRate}x`;
    paceBtn.title = 'Click to toggle 1.5x / 1.0x (transcript needed for WPM estimate)';
    paceBtn.addEventListener('click', () => {
      setPlaybackRate(currentRate > 1.05 ? 1.0 : 1.5);
    });
  }

  const paceMode = getEffectivePaceMode();
  const winSec = Math.min(180, Math.max(15, settings.dynamicWindowSec ?? 60));
  const localPace = estimateLocalPace(
    state.transcript,
    state.sponsorSegments,
    state.currentTimeSec,
    settings.targetWpm ?? 185,
    2.25,
    Math.round(winSec / 3),
    Math.round((winSec * 2) / 3)
  );
  const chPace = estimateChapterPace(
    state.transcript,
    state.sponsorSegments,
    chapters,
    state.currentTimeSec,
    settings.targetWpm ?? 185
  );

  const dynBtn = document.createElement('button');
  dynBtn.type = 'button';
  dynBtn.className = `cm-btn ${paceMode === 'window' ? 'cm-btn-on' : ''}`;
  const dynDisplayRate =
    paceMode === 'window' ? currentRate : (localPace?.recommendedRate ?? currentRate);
  dynBtn.textContent = `🌊 ${winSec}s ${dynDisplayRate.toFixed(2)}x`;
  dynBtn.title = `Windowed Dynamic Pace (${winSec}s rolling window): adapts smoothly per section`;
  dynBtn.addEventListener('click', () => {
    const nextMode: PaceMode = paceMode === 'window' ? 'off' : 'window';
    settings = { ...settings, paceMode: nextMode, dynamicPaceEnabled: nextMode === 'window' };
    syncSilenceBoostLoop();
    if (nextMode === 'window') maybeApplyDynamicPace(getVideoElement(), true);
    void savePartialSettings({ paceMode: nextMode, dynamicPaceEnabled: nextMode === 'window' });
  });

  const chPaceBtn = document.createElement('button');
  chPaceBtn.type = 'button';
  chPaceBtn.className = `cm-btn ${paceMode === 'chapter' ? 'cm-btn-on' : ''}`;
  const chDisplayRate =
    paceMode === 'chapter' ? currentRate : (chPace?.recommendedRate ?? currentRate);
  chPaceBtn.textContent = `📑 Ch ${chDisplayRate.toFixed(2)}x`;
  chPaceBtn.title = 'Per-Chapter Pace: sets optimal speed for each YouTube/AI chapter';
  chPaceBtn.addEventListener('click', () => {
    const nextMode: PaceMode = paceMode === 'chapter' ? 'off' : 'chapter';
    settings = { ...settings, paceMode: nextMode, dynamicPaceEnabled: false };
    syncSilenceBoostLoop();
    if (nextMode === 'chapter') maybeApplyDynamicPace(getVideoElement(), true);
    void savePartialSettings({ paceMode: nextMode, dynamicPaceEnabled: false });
  });

  const silBtn = document.createElement('button');
  silBtn.type = 'button';
  silBtn.className = `cm-btn ${paceMode === 'silence' ? 'cm-btn-on' : ''}`;
  const boostVal = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);
  silBtn.textContent = `🔇 Sil ${boostVal.toFixed(1)}x`;
  silBtn.title = `Live Audio Silence Boost: detects silence directly from audio stream (< ${settings.silenceThresholdDb ?? -38} dB) & speeds through pauses at ${boostVal.toFixed(1)}x`;
  silBtn.addEventListener('click', () => {
    const nextMode: PaceMode = paceMode === 'silence' ? 'off' : 'silence';
    settings = { ...settings, paceMode: nextMode, dynamicPaceEnabled: false };
    syncSilenceBoostLoop();
    void savePartialSettings({ paceMode: nextMode, dynamicPaceEnabled: false });
  });

  const crispBtn = document.createElement('button');
  crispBtn.type = 'button';
  crispBtn.className = `cm-btn ${settings.crispVoiceEnabled ? 'cm-btn-on' : ''}`;
  crispBtn.textContent = settings.crispVoiceEnabled ? '🎙 Crisp ON' : '🎙 Crisp';
  crispBtn.title = 'Real-time Web Audio voice clarity (EQ + compressor) for sped-up speech';
  crispBtn.addEventListener('click', () => {
    const nextEnabled = !settings.crispVoiceEnabled;
    const video = getVideoElement();
    syncCrispVoice(video, nextEnabled, video?.playbackRate ?? state.playbackRate ?? 1);
    void savePartialSettings({ crispVoiceEnabled: nextEnabled });
  });

  const lastSkip = skipHistory.peek();
  if (lastSkip) {
    const undoSkipBtn = document.createElement('button');
    undoSkipBtn.type = 'button';
    undoSkipBtn.className = 'cm-btn cm-btn-on';
    undoSkipBtn.textContent = '↩ Undo Skip';
    undoSkipBtn.title = `Undo last skip (Alt+Z): ${lastSkip.reason}`;
    undoSkipBtn.setAttribute('aria-label', undoSkipBtn.title);
    undoSkipBtn.addEventListener('click', () => {
      undoLastSkip();
    });
    actions.appendChild(undoSkipBtn);
  }

  actions.append(prevBtn, nextBtn, paceBtn, dynBtn, chPaceBtn, silBtn, crispBtn, autoSkipBtn, filtersBtn, panelBtn, collapseBtn);
  top.append(left, actions);
  bar.appendChild(top);

  if (!stripCollapsed && filtersExpanded) {
    const filterRow = document.createElement('div');
    filterRow.className = 'cm-filters-row';

    for (const topic of settings.topicsIgnore) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cm-filter-chip';
      chip.title = `Remove "${topic}" from Don't Care list`;
      chip.setAttribute('aria-label', chip.title);
      chip.textContent = `${topic} ✕`;
      chip.addEventListener('click', () => {
        void savePartialSettings({
          topicsIgnore: removeTopic(settings.topicsIgnore, topic),
        });
      });
      filterRow.appendChild(chip);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cm-filter-input';
    input.placeholder = '+ Ignore topic & Enter...';
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const val = input.value.trim();
        if (!val) return;
        input.value = '';
        void savePartialSettings({
          topicsIgnore: addUniqueTopic(settings.topicsIgnore, val),
          topicsCare: removeTopic(settings.topicsCare, val),
          topicsAllow: removeTopic(settings.topicsAllow, val),
        });
      }
    });
    filterRow.appendChild(input);
    bar.appendChild(filterRow);
  }

  if (!stripCollapsed) {
    if (chapters.length > 0) {
      const pills = document.createElement('div');
      pills.className = 'cm-pills';
      for (const ch of chapters) {
        const rel = evaluateChapterRelevance(ch, settings);
        const wrap = document.createElement('div');
        wrap.className = `cm-pill-wrap${active?.id === ch.id ? ' active' : ''}${
          rel.relevance === 'skip' ? ' is-skip' : rel.relevance === 'must_watch' ? ' is-care' : ''
        }`;
        wrap.dataset.chapterId = ch.id;

        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'cm-pill';
        pill.title = rel.reason
          ? `${ch.title} (${rel.reason})`
          : ch.summary
            ? `${ch.title} — ${ch.summary}`
            : ch.title;

        const dot = document.createElement('span');
        dot.className = 'cm-src-dot';
        dot.style.background =
          rel.relevance === 'skip'
            ? '#f97316'
            : rel.relevance === 'must_watch'
              ? '#10b981'
              : ch.source === 'ai'
                ? '#38bdf8'
                : ch.source === 'sponsorblock'
                  ? '#4ade80'
                  : '#f59e0b';

        const time = document.createElement('span');
        time.className = 'cm-pill-time';
        time.textContent = formatTimestamp(ch.startTime);

        const title = document.createElement('span');
        title.className = 'cm-pill-title';
        const prefix = rel.relevance === 'skip' ? '⊘ ' : rel.relevance === 'must_watch' ? '★ ' : '';
        title.textContent = `${prefix}${ch.title}`;

        pill.append(dot, time, title);
        pill.addEventListener('click', () => seekTo(ch.startTime));

        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = 'cm-pill-act';
        actBtn.textContent = rel.relevance === 'skip' ? '↩' : '⊘';
        actBtn.title =
          rel.relevance === 'skip'
            ? 'Un-ignore this chapter (remove skip)'
            : "Don't care — auto-skip this topic";
        actBtn.setAttribute(
          'aria-label',
          rel.relevance === 'skip'
            ? `Un-ignore chapter "${ch.title}" (remove skip)`
            : `Don't care about chapter "${ch.title}" — auto-skip this topic`
        );
        actBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const res = toggleChapterIgnore(ch, settings);
          if (res.action === 'unignored') {
            undoneChapterIds.add(ch.id);
            skippedChapterIds.delete(ch.id);
          }
          void savePartialSettings({
            topicsIgnore: res.topicsIgnore,
            topicsCare: res.topicsCare,
            topicsAllow: res.topicsAllow,
          });
        });

        wrap.append(pill, actBtn);
        pills.appendChild(wrap);
      }
      bar.appendChild(pills);
    } else {
      const empty = document.createElement('div');
      empty.className = 'cm-empty';
      empty.textContent =
        state.transcriptStatus === 'ready'
          ? `No native chapters yet — click "✨ AI Chapters / KB" to generate instant skip chapters from ${state.transcript.length} transcript cues.`
          : 'Waiting for chapters or transcript...';
      bar.appendChild(empty);
    }
  }

  shadow.append(style, bar);
}

function renderInPageStripActiveOnly() {
  if (!hudShadow) return;
  const chapters = getEffectiveChapters();
  const active = getActiveChapter(chapters, state.currentTimeSec);
  const activeTitle = hudShadow.getElementById('cm-active-title');
  if (activeTitle && active) {
    const idx = chapters.findIndex((c) => c.id === active.id) + 1;
    activeTitle.textContent = `${idx}/${chapters.length} · ${active.title}`;
  }
  const pills = hudShadow.querySelectorAll('.cm-pill-wrap');
  pills.forEach((pill) => {
    const id = (pill as HTMLElement).dataset.chapterId;
    pill.classList.toggle('active', Boolean(active && id === active.id));
  });
}

function broadcastStateToPanel(force = false) {
  if (IS_HEADLESS_TAB) return;
  if (!force && !state.meta) return;
  if (state.meta && state.meta.videoId !== currentVideoId) return;
  void sendRuntimeMessage({
    type: 'VIDEO_STATE_CHANGED',
    state: { ...state },
  }).catch(() => {
    // Side panel might be closed; safe to ignore
  });
}

function ensureTheaterMode(attempt = 0) {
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

async function loadVideoContext(videoId: string, forceRefresh = false) {
  currentVideoId = videoId;
  headlessReportedVideoId = null;
  skippedOrHandledUuids.clear();
  suggestedUuids.clear();
  undoneUuids.clear();
  skippedChapterIds.clear();
  undoneChapterIds.clear();
  skippedPlanSegmentIds.clear();
  undonePlanSegmentIds.clear();
  skipHistory.clear();
  activeWatchPlan = null;
  lastAppliedPlanSegId = null;
  state.activeWatchPlan = null;
  state.lastSkipInfo = null;
  state.transcriptVerification = undefined;
  activeMutedUuid = null;
  ensureTheaterMode(0);

  state.meta = null;
  state.youtubeChapters = [];
  state.heatmapPeaks = [];
  state.sponsorSegments = [];
  state.aiSponsors = [];
  state.transcript = [];
  state.transcriptStatus = 'loading';
  state.transcriptError = undefined;
  state.kbEntry = null;

  // Ask MAIN world for metadata + chapters + trigger transcript fetch
  window.postMessage(
    { source: 'chaptermind-isolated', type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' },
    '*'
  );
  window.postMessage(
    {
      source: 'chaptermind-isolated',
      type: 'CHAPTERMIND_FETCH_TRANSCRIPT',
      videoId,
      forceRefresh,
    },
    '*'
  );

  if (IS_HEADLESS_TAB) {
    return;
  }

  // Fetch SponsorBlock + saved Knowledge Base entry in parallel from background
  const [sbRes, kbRes] = await Promise.all([
    sendRuntimeMessage<{ segments?: SponsorSegment[] }>({
      type: 'FETCH_SPONSORBLOCK',
      videoId,
    }).catch(() => ({ segments: [] })),
    sendRuntimeMessage<{ entry?: KnowledgeEntry | null }>({
      type: 'KB_GET',
      videoId,
    }).catch(() => ({ entry: null })),
  ]);

  if (currentVideoId !== videoId) return;

  state.sponsorSegments = sbRes.segments ?? [];
  state.kbEntry = kbRes.entry ?? null;
  state.aiSponsors = kbRes.entry?.aiSponsors ?? [];

  renderTimelineOverlay();
  renderInPageStrip();
  broadcastStateToPanel(true);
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
  if (IS_HEADLESS_TAB) {
    video.addEventListener('play', () => {
      video.muted = true;
      video.pause();
    });
    return;
  }
  video.addEventListener('timeupdate', handlePlaybackTick);
  video.addEventListener('seeked', () => {
    handlePlaybackTick();
    renderTimelineOverlay();
  });
}

function checkNavigation() {
  attachVideoListeners();
  const vid = getWatchVideoId();
  if (vid && vid !== currentVideoId) {
    void loadVideoContext(vid);
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  // S-2 stopgap: shape/size-validate before anything reaches state (not sender authentication).
  const data = validateMainWorldMessage(event.data);
  if (!data) return;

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
        if (pace && pace.recommendedRate > 1) {
          setPlaybackRate(pace.recommendedRate);
          return;
        }
      }
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
  }
});

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, _sender, sendResponse) => {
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
    activeWatchPlan = msg.plan;
    state.activeWatchPlan = msg.plan;
    skippedPlanSegmentIds.clear();
    undonePlanSegmentIds.clear();
    lastAppliedPlanSegId = null;
    if (!msg.plan) {
      setPlaybackRate(1.0);
    }
    renderInPageStrip();
    broadcastStateToPanel(true);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'UNDO_LAST_SKIP') {
    const undone = undoLastSkip();
    sendResponse({ ok: undone });
    return false;
  }

  if (msg.type === 'SET_PLAYBACK_RATE') {
    setPlaybackRate(msg.rate);
    sendResponse({ ok: true, playbackRate: state.playbackRate });
    return false;
  }

  if (msg.type === 'SEEK_TO') {
    if (typeof msg.skipReason === 'string' && msg.skipReason) {
      // Panel "Jump past" and other skips: record in the shared undo stack.
      performSkip(
        getVideoElement()?.currentTime ?? state.currentTimeSec,
        msg.seconds,
        msg.skipReason.slice(0, 200),
        msg.skipSegmentUuid ? 'segment' : 'manual',
        msg.skipSegmentUuid ?? ''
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
      state.kbEntry = msg.entry;
      state.aiSponsors = msg.entry.aiSponsors ?? [];
      renderTimelineOverlay();
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'APPLY_AI_SPONSORS') {
    if (msg.videoId === currentVideoId) {
      state.aiSponsors = msg.segments ?? [];
      renderTimelineOverlay();
      renderInPageStrip();
      broadcastStateToPanel(true);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TOGGLE_SEGMENT_DISABLED') {
    for (const seg of state.sponsorSegments) {
      if (seg.uuid === msg.uuid) seg.disabled = msg.disabled;
    }
    for (const seg of state.aiSponsors) {
      if (seg.uuid === msg.uuid) seg.disabled = msg.disabled;
    }
    renderTimelineOverlay();
    renderInPageStrip();
    broadcastStateToPanel(true);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'SETTINGS_UPDATED') {
    const prevMode = getEffectivePaceMode();
    settings = msg.settings;
    const nextMode = getEffectivePaceMode();
    if (!IS_HEADLESS_TAB) {
      const video = getVideoElement();
      syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), video?.playbackRate ?? state.playbackRate ?? 1);
      syncSilenceBoostLoop();
      if ((nextMode === 'window' || nextMode === 'chapter') && nextMode !== prevMode) {
        maybeApplyDynamicPace(video, true);
      }
      if (settings.defaultTheaterMode) {
        ensureTheaterMode(0);
      }
      renderTimelineOverlay();
      renderInPageStrip();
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
      kbVideoIds = new Set(msg.kbVideoIds);
    }
    if (!IS_HEADLESS_TAB) {
      refreshAllThumbnailQueueButtons();
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

document.addEventListener('keydown', (e) => {
  if (!settings.shortcutsEnabled) return;
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable)
  ) {
    return;
  }

  if (e.key === '[' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const prev = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, 'prev');
    if (prev) {
      e.preventDefault();
      seekTo(prev.startTime);
    }
  } else if (e.key === ']' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const next = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, 'next');
    if (next) {
      e.preventDefault();
      seekTo(next.startTime);
    }
  } else if (e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    const t = state.currentTimeSec;
    const currentSeg = getAllSkipSegments().find(
      (s) => !s.disabled && s.actionType !== 'chapter' && t >= s.startTime && t < s.endTime
    );
    if (currentSeg) {
      performSkip(
        t,
        currentSeg.endTime,
        `Skipped ${CATEGORY_LABELS[currentSeg.category] || currentSeg.category} (Alt+S)`,
        'segment',
        currentSeg.uuid
      );
    } else {
      const highlight = getAllSkipSegments().find((s) => s.category === 'poi_highlight');
      // Forward jumps to the highlight are recorded; backward ones are ignored by the history.
      if (highlight) performSkip(t, highlight.startTime, 'Jumped to highlight (Alt+S)');
    }
  } else if (e.altKey && e.key.toLowerCase() === 'z') {
    if (undoLastSkip()) {
      e.preventDefault();
    }
  } else if (e.altKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    stripCollapsed = !stripCollapsed;
    renderInPageStrip();
  }
});

const IS_HEADLESS_TAB = new URLSearchParams(window.location.search).get('cm_headless') === '1';
const queueJobsById = new Map<string, QueueJob>();
let kbVideoIds = new Set<string>();
let headlessReportedVideoId: string | null = null;
let thumbScanTimer: number | null = null;

function maybeReportHeadlessCapture() {
  if (!IS_HEADLESS_TAB || !currentVideoId) return;
  if (headlessReportedVideoId === currentVideoId) return;
  if (state.transcriptStatus === 'loading') return;
  headlessReportedVideoId = currentVideoId;
  void sendRuntimeMessage({
    type: 'HEADLESS_TRANSCRIPT_CAPTURED',
    videoId: currentVideoId,
    meta: state.meta,
    transcript: state.transcript,
    youtubeChapters: state.youtubeChapters,
    error: state.transcriptError,
  }).catch(() => {});
}

function ensureThumbQueueStyles() {
  if (document.getElementById('cm-thumb-btn-style')) return;
  const style = document.createElement('style');
  style.id = 'cm-thumb-btn-style';
  style.textContent = `
    .cm-menu-host {
      display: inline-flex !important;
      flex-direction: row !important;
      align-items: center !important;
      justify-content: flex-end !important;
      gap: 4px !important;
      width: auto !important;
      min-width: max-content !important;
      overflow: visible !important;
      opacity: 1 !important;
      visibility: visible !important;
      pointer-events: auto !important;
      z-index: 30 !important;
    }
    .cm-thumb-queue-btn {
      position: relative;
      z-index: 30;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      padding: 2px 6px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(24, 24, 27, 0.92);
      color: #e4e4e7;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.25;
      white-space: nowrap;
      flex-shrink: 0;
      pointer-events: auto;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .cm-thumb-queue-btn:hover {
      background: rgba(39, 39, 42, 0.98);
      border-color: rgba(56, 189, 248, 0.65);
      color: #ffffff;
    }
    .cm-thumb-queue-btn.is-queued {
      border-color: rgba(245, 158, 11, 0.55);
      color: #fbbf24;
    }
    .cm-thumb-queue-btn.is-done {
      border-color: rgba(16, 185, 129, 0.55);
      color: #34d399;
    }
    .cm-thumb-queue-btn.is-error {
      border-color: rgba(244, 63, 94, 0.55);
      color: #fda4af;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function applyThumbButtonState(btn: HTMLButtonElement, videoId: string) {
  const job = queueJobsById.get(videoId);
  btn.classList.remove('is-queued', 'is-done', 'is-error');
  if (job) {
    if (job.status === 'queued' || job.status === 'fetching_transcript' || job.status === 'analyzing') {
      btn.classList.add('is-queued');
      btn.textContent = job.status === 'analyzing' ? '⏳ AI' : '⏳ Queue';
      btn.title = `ChapterMind: ${job.status.replace('_', ' ')}...`;
      return;
    }
    if (job.status === 'done') {
      btn.classList.add('is-done');
      btn.textContent = '✓ KB';
      btn.title = 'ChapterMind: Saved in Knowledge Base (click to re-run headlessly)';
      return;
    }
    if (job.status === 'error') {
      btn.classList.add('is-error');
      btn.textContent = '! Retry';
      btn.title = `ChapterMind failed: ${job.error || 'Unknown error'} (click to retry)`;
      return;
    }
  }
  if (kbVideoIds.has(videoId)) {
    btn.classList.add('is-done');
    btn.textContent = '✓ KB';
    btn.title = 'ChapterMind: Saved in Knowledge Base (click to re-run headlessly)';
    return;
  }
  btn.textContent = '+ CM';
  btn.title = 'ChapterMind: Queue & analyze headlessly in background';
}

function refreshAllThumbnailQueueButtons() {
  document.querySelectorAll<HTMLButtonElement>('.cm-thumb-queue-btn[data-cm-vid]').forEach((btn) => {
    const vid = btn.dataset.cmVid;
    if (vid) applyThumbButtonState(btn, vid);
  });
}

function scanThumbnailQueueButtons() {
  if (IS_HEADLESS_TAB) return;
  ensureThumbQueueStyles();

  const cardSelector =
    'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, yt-lockup-view-model';
  const cards = document.querySelectorAll<HTMLElement>(cardSelector);

  for (const card of cards) {
    if (card.querySelector('.cm-thumb-queue-btn')) continue;
    const parentCard = card.parentElement?.closest(cardSelector);
    if (parentCard?.querySelector('.cm-thumb-queue-btn')) continue;

    const link = card.querySelector<HTMLAnchorElement>('a[href*="/watch"], a[href*="/shorts/"]');
    if (!link) continue;
    const vid = extractYouTubeVideoId(link.href);
    if (!vid) continue;

    const menuHost =
      card.querySelector<HTMLElement>(
        '.ytLockupMetadataViewModelMenuButton, .yt-lockup-metadata-view-model__menu-button, .yt-lockup-metadata-view-model-wiz__menu-button, #menu'
      ) ??
      card.querySelector<HTMLElement>('ytd-menu-renderer')?.parentElement ??
      null;

    if (!menuHost || menuHost.closest('a')) continue;
    if (menuHost.querySelector('.cm-thumb-queue-btn')) continue;

    const titleEl = card.querySelector(
      '#video-title, h3 a, .ytLockupMetadataViewModelTitle, .yt-lockup-metadata-view-model__title, .yt-lockup-metadata-view-model-wiz__title'
    );
    const channelEl = card.querySelector(
      'ytd-channel-name #text, #channel-name a, .ytContentMetadataViewModelMetadataRow span, .yt-content-metadata-view-model__metadata-row span'
    );
    const title = titleEl?.textContent?.trim() || `YouTube Video (${vid})`;
    const channelName = channelEl?.textContent?.trim() || undefined;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-thumb-queue-btn';
    btn.dataset.cmVid = vid;
    applyThumbButtonState(btn, vid);

    const stopBubble = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    btn.addEventListener('pointerdown', stopBubble);
    btn.addEventListener('mousedown', stopBubble);
    btn.addEventListener('click', (e) => {
      stopBubble(e);
      queueJobsById.set(vid, {
        videoId: vid,
        url: `https://www.youtube.com/watch?v=${vid}`,
        title,
        channelName,
        status: 'queued',
        addedAt: Date.now(),
        updatedAt: Date.now(),
      });
      applyThumbButtonState(btn, vid);
      void sendRuntimeMessage<{ jobs?: QueueJob[] }>({
        type: 'QUEUE_ADD',
        urlOrId: vid,
        title,
        channelName,
      }).catch(() => {});
    });

    menuHost.classList.add('cm-menu-host');
    menuHost.insertBefore(btn, menuHost.firstChild);
  }
}

function scheduleScanThumbnailButtons() {
  if (IS_HEADLESS_TAB || thumbScanTimer !== null) return;
  thumbScanTimer = window.setTimeout(() => {
    thumbScanTimer = null;
    scanThumbnailQueueButtons();
  }, 350);
}

// Initialize
void sendRuntimeMessage<{ settings?: ExtensionSettings }>({ type: 'SETTINGS_GET' })
  .then((res) => {
    if (res.settings) settings = res.settings;
  })
  .catch(() => {})
  .finally(() => {
    checkNavigation();
    if (!IS_HEADLESS_TAB) {
      void Promise.all([
        sendRuntimeMessage<{ jobs?: QueueJob[] }>({ type: 'QUEUE_LIST' }).catch(() => ({ jobs: [] })),
        sendRuntimeMessage<{ ids?: string[] }>({ type: 'KB_IDS_GET' }).catch(() => ({ ids: [] })),
      ]).then(([qRes, kbRes]) => {
        for (const job of qRes.jobs ?? []) {
          queueJobsById.set(job.videoId, job);
        }
        kbVideoIds = new Set(kbRes.ids ?? []);
        scanThumbnailQueueButtons();
        refreshAllThumbnailQueueButtons();
      });
    }
  });

window.addEventListener('yt-navigate-finish', () =>
  setTimeout(() => {
    checkNavigation();
    scheduleScanThumbnailButtons();
  }, 250)
);
window.addEventListener('yt-page-data-updated', () =>
  setTimeout(() => {
    checkNavigation();
    scheduleScanThumbnailButtons();
  }, 250)
);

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
  scheduleScanThumbnailButtons();
});
observer.observe(document.documentElement, { childList: true, subtree: true });

window.setInterval(checkNavigation, 1500);
