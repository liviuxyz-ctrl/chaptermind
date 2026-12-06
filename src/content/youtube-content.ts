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
import type { IsolatedWorldMessage, MainWorldMessage } from '../shared/bridge-validate';
import { IsolatedBridgeEndpoint, buildHandshakeOffer } from './bridge-channel';
import {
  buildSpeedMenu,
  buildStripModel,
  formatStripTitle,
  isSpeakerPaceApplied,
  isOutsideClick,
  menuKeyAction,
  menuTriggerKeyAction,
  resolveYouTubeTheme,
  speedButtonLabel,
  stripEmptyText,
  suggestToastId,
  SUGGEST_TOAST_CLASS,
  type SpeedItemId,
} from './strip-ui';
import { migrateWatchPlan, type WatchPlan, type WatchPlanSegment } from '../shared/watch-plan';
import {
  createPlanPlaybackState,
  handleRateChange,
  noteExtensionRate,
  resetPlanSuggestions,
  stepPlanPlayback,
  viewerRateFromVideo,
  type PlanPlaybackState,
} from '../shared/plan-playback';
import {
  clipSkipTargetToProtected,
  rangeOverlapsProtected,
  type ProtectedSpan,
} from '../shared/protected-spans';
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
// Plan segments whose suggested skip the viewer undid (or kept) this session: never suggested again.
const undonePlanSegmentIds = new Set<string>();
const skipHistory = new SkipHistory();
// Fingerprint -> videoId of transcripts this tab has already accepted (G-4 ownership check).
const seenTranscriptFingerprints = new Map<string, string>();
let activeWatchPlan: WatchPlan | null = null;
// #20: focus / normal / Skip? playback state machine (src/shared/plan-playback.ts).
let planState: PlanPlaybackState = createPlanPlaybackState(1);
// #21: spans the viewer pinned for the current video (from the service worker's store).
let protectedSpans: ProtectedSpan[] = [];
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
// #3: the viewer picked a speed during a boost; do not boost again until sound returns.
let silenceHoldUntilSound = false;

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

/**
 * The viewer's explicit speed choice (panel / strip speed controls). Not noted as an extension
 * write, so the `ratechange` listener records it as the viewer's own speed.
 */
function setPlaybackRate(rate: number) {
  const clamped = normalizePlaybackRate(rate);
  planState = { ...planState, lastExtensionRate: null };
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

/**
 * Automation speed writes (Focus spans, Silence Boost, pace modes) go through here so the
 * `ratechange` listener does not mistake them for the viewer's own choice (#20 / G-7).
 */
function writeAutomationRate(video: HTMLVideoElement, rate: number) {
  planState = noteExtensionRate(planState, rate);
  video.playbackRate = rate;
  syncCrispVoice(video, Boolean(settings.crispVoiceEnabled), rate);
  state.playbackRate = rate;
}

/**
 * Pace writes (speaker auto-pace on load, window / chapter pace). Decision: a pace mode the viewer
 * turned on is the extension's automation, not a speed the viewer picked, so its writes go through
 * writeAutomationRate. `userBaseRate` (what Focus restores) therefore stays the viewer's own speed,
 * and a pace write during a Focus span is never read as a viewer override. The viewer's base rate
 * changes only on a change the extension did not make: YouTube's own speed menu / keys, or the
 * panel / strip explicit speed controls (setPlaybackRate), which are viewer choices.
 */
function writePaceRate(video: HTMLVideoElement, rate: number) {
  writeAutomationRate(video, rate);
  if (!inSilenceBoost) silenceBaseRate = rate;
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
    silenceHoldUntilSound = false;
    if (inSilenceBoost) {
      inSilenceBoost = false;
      silenceStartedAt = null;
      const video = getVideoElement();
      if (video && planState.focusSegId === null) writeAutomationRate(video, silenceBaseRate);
      broadcastStateToPanel(true);
    }
    return;
  }

  if (silenceLoopTimer !== null) return;
  const initVideo = getVideoElement();
  if (initVideo && !inSilenceBoost) {
    silenceBaseRate = viewerRateFromVideo(initVideo.playbackRate);
  }

  silenceLoopTimer = window.setInterval(() => {
    const video = getVideoElement();
    if (!video || video.paused || getEffectivePaceMode() !== 'silence') {
      silenceStartedAt = null;
      return;
    }
    // A Focus span owns the speed; the boost waits until it ends (and never restores over it).
    if (planState.focusSegId !== null) {
      inSilenceBoost = false;
      silenceStartedAt = null;
      return;
    }
    const db = measureAudioRmsDb(video);
    if (db === null) return;

    const thresh = settings.silenceThresholdDb ?? -38;
    const boostRate = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);

    if (db < thresh) {
      if (silenceHoldUntilSound) return;
      if (silenceStartedAt === null) {
        silenceStartedAt = Date.now();
      } else if (!inSilenceBoost && Date.now() - silenceStartedAt >= 280) {
        inSilenceBoost = true;
        writeAutomationRate(video, boostRate);
        broadcastStateToPanel(false);
      }
    } else if (db >= thresh + 3) {
      silenceStartedAt = null;
      silenceHoldUntilSound = false;
      if (inSilenceBoost) {
        inSilenceBoost = false;
        writeAutomationRate(video, silenceBaseRate);
        broadcastStateToPanel(false);
      }
    }
  }, 80);
}

function maybeApplyDynamicPace(video: HTMLVideoElement | null, force = false) {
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

function seekTo(seconds: number) {
  const video = getVideoElement();
  const target = Math.max(0, seconds);
  sendToMainWorld({ type: 'CHAPTERMIND_SEEK_TO', seconds: target });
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

/** #21: pin a span for this video (optimistically here, persisted by the service worker). */
function pinSpan(span: ProtectedSpan) {
  const videoId = currentVideoId;
  if (!videoId) return;
  protectedSpans = [...protectedSpans.filter((s) => s.id !== span.id), span];
  state.protectedSpans = protectedSpans;
  void sendRuntimeMessage<{ spans?: ProtectedSpan[] }>({
    type: 'PROTECTED_SPAN_SET',
    videoId,
    span,
    protected: true,
  })
    .then((res) => {
      if (currentVideoId !== videoId || !Array.isArray(res?.spans)) return;
      protectedSpans = res.spans;
      state.protectedSpans = protectedSpans;
      broadcastStateToPanel(true);
    })
    .catch(() => {});
  broadcastStateToPanel(true);
}

interface SuggestionToastOptions {
  kind: 'segment' | 'plan';
  /** SponsorBlock / AI segment uuid, or plan segment id. */
  key: string;
  dotColor: string;
  label: string;
  endSec: number;
  onSkip: () => void;
  onKeep: () => void;
}

/**
 * The one "Skip?" suggestion toast (SponsorBlock "show" segments, AI-detected segments and plan
 * Skip? spans). It never seeks by itself: Skip goes through performSkip (so Alt+Z undoes it),
 * Keep watching keeps the span, and ignoring it does nothing — it goes away when playback leaves.
 */
function showSuggestionToast(opts: SuggestionToastOptions) {
  const player = document.getElementById('movie_player');
  if (!player) return;

  // One element per kind (segment / plan), so one suggestion never overwrites the other.
  let toast = document.getElementById(suggestToastId(opts.kind));
  if (!toast) {
    toast = document.createElement('div');
    toast.id = suggestToastId(opts.kind);
    toast.className = SUGGEST_TOAST_CLASS;
    Object.assign(toast.style, {
      pointerEvents: 'auto',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      maxWidth: '440px',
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

  toast.dataset.kind = opts.kind;
  if (opts.kind === 'segment') toast.dataset.segUuid = opts.key;
  else toast.dataset.planSegId = opts.key;
  toast.textContent = '';

  const dot = document.createElement('span');
  Object.assign(dot.style, {
    width: '8px',
    height: '8px',
    borderRadius: '999px',
    background: opts.dotColor,
    flexShrink: '0',
  });

  const label = document.createElement('span');
  label.className = 'cm-suggest-label';
  label.textContent = opts.label;
  label.title = opts.label;
  Object.assign(label.style, {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  });

  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'cm-suggest-skip';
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
  skipBtn.setAttribute('aria-label', `Skip to ${formatTimestamp(opts.endSec)} (Alt+Z undoes)`);
  skipBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toast?.remove();
    opts.onSkip();
  });

  const keepBtn = document.createElement('button');
  keepBtn.type = 'button';
  keepBtn.className = 'cm-suggest-keep';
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
    flexShrink: '0',
  });
  keepBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toast?.remove();
    opts.onKeep();
  });

  toast.append(dot, label, skipBtn, keepBtn);
}

function showSkipSuggestionToast(segment: SponsorSegment) {
  const dur = Math.max(1, Math.round(segment.endTime - segment.startTime));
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
  const categoryLabel = CATEGORY_LABELS[segment.category] || segment.category;
  const reason =
    segment.description?.trim() ||
    (transcriptPreview ? `${categoryLabel}: “${transcriptPreview}…”` : categoryLabel);
  showSuggestionToast({
    kind: 'segment',
    key: segment.uuid,
    dotColor: CATEGORY_COLORS[segment.category] || '#fbbf24',
    label: `Skip? ${segment.source === 'ai' ? 'AI: ' : ''}${reason} (${dur}s)`,
    endSec: segment.endTime,
    onSkip: () =>
      performSkip(
        getVideoElement()?.currentTime ?? state.currentTimeSec,
        segment.endTime,
        `Skipped ${categoryLabel}`,
        'segment',
        segment.uuid
      ),
    onKeep: () => {
      undoneUuids.add(segment.uuid);
      // AI guesses the viewer chose to keep are pinned; community SponsorBlock data is not.
      if (segment.source === 'ai') {
        pinSpan({ id: segment.uuid, startSec: segment.startTime, endSec: segment.endTime, title: categoryLabel });
      }
    },
  });
}

/** #20: a plan "Skip?" span. Suggest only; the viewer decides. */
function showPlanSuggestionToast(seg: WatchPlanSegment) {
  const dur = Math.max(1, Math.round(seg.endSec - seg.startSec));
  const why = seg.reason && seg.reason !== seg.title ? ` — ${seg.reason}` : '';
  showSuggestionToast({
    kind: 'plan',
    key: seg.id,
    dotColor: '#fbbf24',
    label: `Skip? “${seg.title}”${why} (${dur}s)`,
    endSec: seg.endSec,
    onSkip: () =>
      performSkip(
        getVideoElement()?.currentTime ?? state.currentTimeSec,
        seg.endSec,
        `Skipped "${seg.title}" (plan suggestion)`,
        'plan',
        seg.id
      ),
    onKeep: () => {
      undonePlanSegmentIds.add(seg.id);
      pinSpan({ id: seg.id, startSec: seg.startSec, endSec: seg.endSec, title: seg.title });
    },
  });
}

function showChapterSkipToast(chapter: Chapter, reason: string) {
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
    if (!undoSpecificSkip('chapter', chapter.id)) undoneChapterIds.add(chapter.id);
    // #21: "Watch Anyway" pins the chapter for this video, so no skip loop touches it again.
    pinSpan({ id: chapter.id, startSec: chapter.startTime, endSec: chapter.endTime, title: chapter.title });
    toast?.remove();
  });

  toast.append(dot, label, watchBtn);

  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    document.getElementById('chaptermind-skip-toast')?.remove();
  }, 4500);
}

/** Auto-Fluff toggle (categoryRules.filler = skip) is the explicit opt-in for auto-skipping AI-detected segments. */
function aiAutoSkipOptIn(): boolean {
  return settings.categoryRules?.filler === 'skip';
}

function planDrivesPlayback(): WatchPlan | null {
  return activeWatchPlan &&
    activeWatchPlan.videoId === currentVideoId &&
    state.transcriptVerification?.ok !== false
    ? activeWatchPlan
    : null;
}

/** One step of the plan state machine: applies its speed change and shows / hides its suggestion. */
function runPlanPlayback(video: HTMLVideoElement | null = getVideoElement(), planOverride?: WatchPlan | null) {
  if (!video) return;
  const out = stepPlanPlayback(planState, {
    timeSec: video.currentTime,
    currentRate: video.playbackRate,
    plan: planOverride === undefined ? planDrivesPlayback() : planOverride,
    focusRate: settings.focusPlaybackRate ?? 1,
    protectedSpans,
    suppressedIds: undonePlanSegmentIds,
  });
  planState = out.state;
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
      if (seg.source === 'ai') {
        // D11 / #21: AI-detected segments (Deep Scan, fluff, repeats) never touch a pinned span,
        // and are only suggestions unless the viewer opted in with the Auto-Fluff toggle.
        if (rangeOverlapsProtected(protectedSpans, seg.startTime, seg.endTime)) continue;
        if (rule === 'skip' && !aiAutoSkipOptIn()) rule = 'show';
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
  syncStripTheme();
  return hudShadow;
}

// In-page strip (U-7, U-25, D10): Prev / title / Next, Peak, Undo when there is something to
// undo, one speed menu, one auto-skip pill and a "⋯" overflow. Decisions live in strip-ui.ts.
type StripMenuKind = 'speed' | 'more';
let openStripMenu: StripMenuKind | null = null;

// Colours follow YouTube's theme: html[dark] -> :host([data-theme="dark"]) (see syncStripTheme).
const STRIP_CSS = `
  :host {
    display: block !important;
    position: relative !important;
    z-index: 25 !important;
    opacity: 1 !important;
    visibility: visible !important;
    --cm-bg: #f2f2f2;
    --cm-border: rgba(0, 0, 0, 0.1);
    --cm-fg: #0f0f0f;
    --cm-muted: #606060;
    --cm-btn-bg: rgba(0, 0, 0, 0.06);
    --cm-btn-hover: rgba(0, 0, 0, 0.12);
    --cm-on-fg: #065f46;
    --cm-on-bg: rgba(16, 185, 129, 0.16);
    --cm-on-border: rgba(5, 150, 105, 0.45);
    --cm-peak: #be185d;
    --cm-skip-fg: #9a3412;
    --cm-skip-bg: rgba(249, 115, 22, 0.12);
    --cm-skip-border: rgba(234, 88, 12, 0.45);
    --cm-pill-bg: #ffffff;
    --cm-pill-hover: #e5e5e5;
    --cm-pill-active-bg: #0f0f0f;
    --cm-pill-active-fg: #ffffff;
    --cm-pill-active-muted: #d4d4d4;
    --cm-menu-bg: #ffffff;
    --cm-menu-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    --cm-input-bg: #ffffff;
    --cm-focus: #065fd4;
  }
  :host([data-theme="dark"]) {
    --cm-bg: #0f0f0f;
    --cm-border: rgba(255, 255, 255, 0.1);
    --cm-fg: #f1f1f1;
    --cm-muted: #aaaaaa;
    --cm-btn-bg: #272727;
    --cm-btn-hover: #3f3f3f;
    --cm-on-fg: #6ee7b7;
    --cm-on-bg: rgba(16, 185, 129, 0.12);
    --cm-on-border: rgba(16, 185, 129, 0.35);
    --cm-peak: #f472b6;
    --cm-skip-fg: #fdba74;
    --cm-skip-bg: rgba(249, 115, 22, 0.14);
    --cm-skip-border: rgba(249, 115, 22, 0.38);
    --cm-pill-bg: #212121;
    --cm-pill-hover: #2c2c2c;
    --cm-pill-active-bg: #f1f1f1;
    --cm-pill-active-fg: #0f0f0f;
    --cm-pill-active-muted: #52525b;
    --cm-menu-bg: #282828;
    --cm-menu-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
    --cm-input-bg: #0f0f0f;
    --cm-focus: #3ea6ff;
  }
  .cm-bar {
    font-family: "YouTube Sans", "Roboto", system-ui, -apple-system, sans-serif;
    background: var(--cm-bg);
    border: 1px solid var(--cm-border);
    border-radius: 12px;
    padding: 8px 12px;
    color: var(--cm-fg);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  button:focus-visible, input:focus-visible {
    outline: 2px solid var(--cm-focus);
    outline-offset: 2px;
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
    gap: 6px;
    min-width: 0;
    flex: 1 1 240px;
  }
  .cm-active {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--cm-fg);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    max-width: 440px;
  }
  .cm-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .cm-btn {
    background: var(--cm-btn-bg);
    color: var(--cm-fg);
    border: 1px solid transparent;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }
  .cm-btn:hover { background: var(--cm-btn-hover); }
  .cm-btn-icon { padding: 4px 8px; flex-shrink: 0; }
  .cm-btn-highlight { color: var(--cm-peak); }
  .cm-btn-on { color: var(--cm-on-fg); border-color: var(--cm-on-border); background: var(--cm-on-bg); }
  .cm-btn-off { color: var(--cm-muted); }
  .cm-menu-anchor { position: relative; display: inline-flex; }
  .cm-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 30;
    min-width: 220px;
    display: flex;
    flex-direction: column;
    padding: 6px 0;
    background: var(--cm-menu-bg);
    color: var(--cm-fg);
    border: 1px solid var(--cm-border);
    border-radius: 10px;
    box-shadow: var(--cm-menu-shadow);
  }
  .cm-menu[hidden] { display: none; }
  .cm-menu-item {
    background: transparent;
    border: none;
    color: var(--cm-fg);
    text-align: left;
    font: inherit;
    font-size: 12.5px;
    padding: 7px 14px 7px 30px;
    cursor: pointer;
    position: relative;
    white-space: nowrap;
  }
  .cm-menu-item:hover, .cm-menu-item:focus-visible { background: var(--cm-btn-hover); }
  .cm-menu-item:focus-visible { outline-offset: -2px; }
  .cm-menu-item[aria-checked="true"]::before {
    content: "✓";
    position: absolute;
    left: 12px;
    color: var(--cm-on-fg);
  }
  .cm-menu-sep { height: 1px; margin: 4px 0; background: var(--cm-border); }
  .cm-menu-note { font-size: 11.5px; color: var(--cm-muted); padding: 4px 14px 6px; white-space: nowrap; }
  .cm-filters-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px 8px;
    background: var(--cm-btn-bg);
    border: 1px solid var(--cm-border);
    border-radius: 8px;
  }
  .cm-filter-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--cm-skip-bg);
    border: 1px solid var(--cm-skip-border);
    color: var(--cm-skip-fg);
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .cm-filter-chip:hover { filter: brightness(1.08); }
  .cm-filter-input {
    background: var(--cm-input-bg);
    color: var(--cm-fg);
    border: 1px solid var(--cm-border);
    border-radius: 999px;
    padding: 3px 10px;
    font-size: 11px;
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
    background: var(--cm-pill-bg);
    border: 1px solid var(--cm-border);
    border-radius: 8px;
    overflow: hidden;
  }
  .cm-pill-wrap:hover { background: var(--cm-pill-hover); }
  .cm-pill-wrap.active {
    background: var(--cm-pill-active-bg);
    border-color: var(--cm-pill-active-bg);
  }
  .cm-pill-wrap.is-care { border-color: var(--cm-on-border); }
  .cm-pill-wrap.is-skip {
    opacity: 0.6;
    border-color: var(--cm-skip-border);
  }
  .cm-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: none;
    color: var(--cm-fg);
    padding: 5px 7px 5px 9px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .cm-pill-wrap.active .cm-pill {
    color: var(--cm-pill-active-fg);
    font-weight: 600;
  }
  .cm-pill-wrap.is-skip .cm-pill-title { text-decoration: line-through; }
  .cm-pill-wrap.active .cm-pill-time { color: var(--cm-pill-active-muted); }
  .cm-pill-act {
    background: transparent;
    border: none;
    border-left: 1px solid var(--cm-border);
    color: var(--cm-muted);
    padding: 0 7px;
    font-size: 11px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
  }
  .cm-pill-act:hover { color: var(--cm-fg); background: var(--cm-btn-hover); }
  .cm-pill-wrap.active .cm-pill-act {
    border-left-color: var(--cm-border);
    color: var(--cm-pill-active-muted);
  }
  .cm-pill-wrap.is-skip .cm-pill-act { color: var(--cm-skip-fg); }
  .cm-pill-time {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: var(--cm-muted);
  }
  .cm-src-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .cm-empty {
    font-size: 12px;
    color: var(--cm-muted);
  }
`;

function syncStripTheme() {
  if (hudHost) hudHost.dataset.theme = resolveYouTubeTheme(document.documentElement);
}

async function saveStripSettings(partial: Partial<ExtensionSettings>) {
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
}

function getStripMenuParts(kind: StripMenuKind): { menu: HTMLElement; trigger: HTMLElement } | null {
  const menu = hudShadow?.querySelector<HTMLElement>(`[data-menu="${kind}"]`);
  const trigger = hudShadow?.querySelector<HTMLElement>(`[data-menu-trigger="${kind}"]`);
  return menu && trigger ? { menu, trigger } : null;
}

function getStripMenuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
}

/** Opens one strip menu (or closes all with null) without a full re-render. */
function setStripMenuOpen(kind: StripMenuKind | null, focus: 'first' | 'last' | 'trigger' | null = null) {
  const previous = openStripMenu;
  openStripMenu = kind;
  for (const k of ['speed', 'more'] as const) {
    const parts = getStripMenuParts(k);
    if (!parts) continue;
    parts.menu.hidden = k !== kind;
    parts.trigger.setAttribute('aria-expanded', String(k === kind));
  }
  if (focus === 'trigger') {
    if (previous) getStripMenuParts(previous)?.trigger.focus();
  } else if (kind && focus) {
    const parts = getStripMenuParts(kind);
    const items = parts ? getStripMenuItems(parts.menu) : [];
    (focus === 'first' ? items[0] : items[items.length - 1])?.focus();
  }
}

function createStripButton(cmId: string, text: string, className = 'cm-btn'): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.dataset.cmId = cmId;
  btn.textContent = text;
  return btn;
}

function createStripMenu(
  kind: StripMenuKind,
  triggerText: string,
  triggerLabel: string,
  build: (menu: HTMLElement) => void
): HTMLElement {
  const anchor = document.createElement('span');
  anchor.className = 'cm-menu-anchor';

  const trigger = createStripButton(kind, triggerText);
  trigger.dataset.menuTrigger = kind;
  trigger.title = triggerLabel;
  trigger.setAttribute('aria-label', triggerLabel);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-controls', `cm-menu-${kind}`);
  trigger.setAttribute('aria-expanded', String(openStripMenu === kind));

  const menu = document.createElement('div');
  menu.id = `cm-menu-${kind}`;
  menu.className = 'cm-menu';
  menu.dataset.menu = kind;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', triggerLabel);
  menu.hidden = openStripMenu !== kind;
  build(menu);

  trigger.addEventListener('click', () => {
    const opening = openStripMenu !== kind;
    setStripMenuOpen(opening ? kind : null, opening ? 'first' : null);
  });
  trigger.addEventListener('keydown', (e) => {
    const where = menuTriggerKeyAction(e.key);
    if (!where) return;
    e.preventDefault();
    e.stopPropagation();
    setStripMenuOpen(kind, where);
  });
  menu.addEventListener('keydown', (e) => {
    const items = getStripMenuItems(menu);
    const idx = items.indexOf(hudShadow?.activeElement as HTMLElement);
    const res = menuKeyAction(e.key, idx, items.length);
    if (res.kind === 'none') return;
    // Keep YouTube's own shortcuts (arrows = volume, Esc = exit player modes) out of the menu.
    e.stopPropagation();
    if (res.kind === 'focus') {
      e.preventDefault();
      items[res.index]?.focus();
    } else {
      if (res.preventDefault) e.preventDefault();
      setStripMenuOpen(null, 'trigger');
    }
  });

  anchor.append(trigger, menu);
  return anchor;
}

function addStripMenuItem(
  menu: HTMLElement,
  cmId: string,
  label: string,
  role: 'menuitem' | 'menuitemcheckbox' | 'menuitemradio',
  checked: boolean | null,
  onSelect: () => void
) {
  const item = createStripButton(cmId, label, 'cm-menu-item');
  item.setAttribute('role', role);
  item.tabIndex = -1;
  if (checked !== null) item.setAttribute('aria-checked', String(checked));
  item.addEventListener('click', (e) => {
    e.stopPropagation();
    setStripMenuOpen(null, 'trigger');
    onSelect();
  });
  menu.appendChild(item);
}

function buildSpeedMenuContent(menu: HTMLElement, chapters: Chapter[], currentRate: number) {
  const pace = estimateSpeakerPace(state.transcript, state.sponsorSegments, settings.targetWpm ?? 185);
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
  const items = buildSpeedMenu({
    currentRate,
    speaker: pace ? { recommendedRate: pace.recommendedRate, wpm: pace.wpm } : null,
    paceMode,
    windowSec: winSec,
    windowRate: paceMode === 'window' ? currentRate : (localPace?.recommendedRate ?? currentRate),
    chapterRate: paceMode === 'chapter' ? currentRate : (chPace?.recommendedRate ?? currentRate),
    silenceBoostRate: normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0),
    crispOn: Boolean(settings.crispVoiceEnabled),
  });

  const actions: Record<SpeedItemId, () => void> = {
    speaker: () => {
      if (!pace) {
        setPlaybackRate(currentRate > 1.05 ? 1.0 : 1.5);
        return;
      }
      const target = isSpeakerPaceApplied(currentRate, pace.recommendedRate) ? 1.0 : pace.recommendedRate;
      if (settings.dynamicPaceEnabled) {
        settings = { ...settings, dynamicPaceEnabled: false };
        void saveStripSettings({ dynamicPaceEnabled: false });
      }
      setPlaybackRate(target);
    },
    window: () => {
      const nextMode: PaceMode = paceMode === 'window' ? 'off' : 'window';
      settings = { ...settings, paceMode: nextMode, dynamicPaceEnabled: nextMode === 'window' };
      syncSilenceBoostLoop();
      if (nextMode === 'window') maybeApplyDynamicPace(getVideoElement(), true);
      void saveStripSettings({ paceMode: nextMode, dynamicPaceEnabled: nextMode === 'window' });
    },
    chapter: () => {
      const nextMode: PaceMode = paceMode === 'chapter' ? 'off' : 'chapter';
      settings = { ...settings, paceMode: nextMode, dynamicPaceEnabled: false };
      syncSilenceBoostLoop();
      if (nextMode === 'chapter') maybeApplyDynamicPace(getVideoElement(), true);
      void saveStripSettings({ paceMode: nextMode, dynamicPaceEnabled: false });
    },
    silence: () => {
      const nextMode: PaceMode = paceMode === 'silence' ? 'off' : 'silence';
      settings = { ...settings, paceMode: nextMode, dynamicPaceEnabled: false };
      syncSilenceBoostLoop();
      void saveStripSettings({ paceMode: nextMode, dynamicPaceEnabled: false });
    },
    crisp: () => {
      const nextEnabled = !settings.crispVoiceEnabled;
      const video = getVideoElement();
      syncCrispVoice(video, nextEnabled, video?.playbackRate ?? state.playbackRate ?? 1);
      void saveStripSettings({ crispVoiceEnabled: nextEnabled });
    },
  };

  for (const item of items) {
    if (item.id === 'crisp') {
      const sep = document.createElement('div');
      sep.className = 'cm-menu-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
    }
    addStripMenuItem(menu, `speed:${item.id}`, item.label, item.role, item.checked, actions[item.id]);
  }
}

function renderInPageStrip() {
  const shadow = ensureHudMounted();
  if (!shadow) return;

  // Full re-render: remember which control had focus so keyboard users keep their place (U-19).
  const focusedCmId = (shadow.activeElement as HTMLElement | null)?.dataset?.cmId ?? null;

  const chapters = getEffectiveChapters();
  const active = getActiveChapter(chapters, state.currentTimeSec);
  const skipSegs = getAllSkipSegments().filter(
    (s) => s.category !== 'chapter' && s.category !== 'poi_highlight' && !s.disabled
  );
  const highlight = getAllSkipSegments().find((s) => s.category === 'poi_highlight');
  const topPeak = [...(state.heatmapPeaks ?? [])].sort((a, b) => b.intensity - a.intensity)[0];
  const lastSkip = skipHistory.peek();
  const currentRate = normalizePlaybackRate(state.playbackRate ?? getVideoElement()?.playbackRate ?? 1);

  const model = buildStripModel({
    chapterCount: chapters.length,
    activeIndex: active ? chapters.findIndex((c) => c.id === active.id) : -1,
    activeTitle: active?.title ?? null,
    videoTitle: state.meta?.title ?? null,
    peakSec: topPeak ? topPeak.startSec : null,
    highlightSec: highlight ? highlight.startTime : null,
    canUndo: Boolean(lastSkip),
    autoSkipOn: Boolean(settings.autoSkipIgnoredChapters),
    ignoreTopicCount: settings.topicsIgnore.length,
    sponsorSegmentCount: skipSegs.length,
    sponsorTotalSec: Math.round(skipSegs.reduce((sum, s) => sum + Math.max(0, s.endTime - s.startTime), 0)),
    collapsed: stripCollapsed,
  });

  shadow.textContent = '';

  const style = document.createElement('style');
  style.textContent = STRIP_CSS;

  const bar = document.createElement('div');
  bar.className = 'cm-bar';

  const top = document.createElement('div');
  top.className = 'cm-top';
  top.setAttribute('role', 'toolbar');
  top.setAttribute('aria-label', 'ChapterMind');

  const left = document.createElement('div');
  left.className = 'cm-left';
  const actions = document.createElement('div');
  actions.className = 'cm-actions';

  for (const control of model.controls) {
    if (control === 'prev' || control === 'next') {
      const dir = control;
      const btn = createStripButton(dir, dir === 'prev' ? '◀' : '▶', 'cm-btn cm-btn-icon');
      btn.title = dir === 'prev' ? 'Previous chapter ( [ )' : 'Next chapter ( ] )';
      btn.setAttribute('aria-label', dir === 'prev' ? 'Previous chapter' : 'Next chapter');
      btn.addEventListener('click', () => {
        const target = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, dir);
        if (target) seekTo(target.startTime);
      });
      left.appendChild(btn);
    } else if (control === 'title') {
      const activeLabel = document.createElement('span');
      activeLabel.className = 'cm-active';
      activeLabel.id = 'cm-active-title';
      activeLabel.textContent = model.title;
      left.appendChild(activeLabel);
    } else if (control === 'peak' && topPeak && model.peakLabel) {
      const peakBtn = createStripButton('peak', model.peakLabel, 'cm-btn cm-btn-highlight');
      peakBtn.title = `Jump to YouTube's Most Replayed moment (${Math.round(topPeak.intensity * 100)}% intensity)`;
      peakBtn.addEventListener('click', () => seekTo(topPeak.startSec));
      actions.appendChild(peakBtn);
    } else if (control === 'undo' && lastSkip) {
      const undoSkipBtn = createStripButton('undo', '↩ Undo', 'cm-btn cm-btn-on');
      undoSkipBtn.title = `Undo last skip (Alt+Z): ${lastSkip.reason}`;
      undoSkipBtn.setAttribute('aria-label', undoSkipBtn.title);
      undoSkipBtn.addEventListener('click', () => {
        undoLastSkip();
      });
      actions.appendChild(undoSkipBtn);
    } else if (control === 'speed') {
      actions.appendChild(
        createStripMenu(
          'speed',
          speedButtonLabel(currentRate, getEffectivePaceMode()),
          `Playback speed ${currentRate}x: pace modes and Crisp voice`,
          (menu) => buildSpeedMenuContent(menu, chapters, currentRate)
        )
      );
    } else if (control === 'autoskip') {
      const on = Boolean(settings.autoSkipIgnoredChapters);
      const autoSkipBtn = createStripButton('autoskip', model.autoSkipLabel, `cm-btn ${on ? 'cm-btn-on' : 'cm-btn-off'}`);
      autoSkipBtn.title = 'Automatically skip chapters that match your skip topics (click to toggle)';
      autoSkipBtn.setAttribute('aria-pressed', String(on));
      autoSkipBtn.addEventListener('click', () => {
        void saveStripSettings({ autoSkipIgnoredChapters: !settings.autoSkipIgnoredChapters });
      });
      actions.appendChild(autoSkipBtn);
    } else if (control === 'more') {
      actions.appendChild(
        createStripMenu('more', '⋯', 'More ChapterMind options', (menu) => {
          if (model.overflowNote) {
            const note = document.createElement('div');
            note.className = 'cm-menu-note';
            note.setAttribute('role', 'presentation');
            note.textContent = model.overflowNote;
            menu.appendChild(note);
          }
          for (const item of model.overflow) {
            addStripMenuItem(menu, `more:${item.id}`, item.label, 'menuitem', null, () => {
              if (item.id === 'highlight' && highlight) {
                performSkip(
                  getVideoElement()?.currentTime ?? state.currentTimeSec,
                  highlight.startTime,
                  'Jumped to highlight'
                );
              } else if (item.id === 'filters') {
                filtersExpanded = !filtersExpanded;
                if (filtersExpanded) stripCollapsed = false;
                renderInPageStrip();
                if (filtersExpanded) hudShadow?.querySelector<HTMLInputElement>('.cm-filter-input')?.focus();
              } else if (item.id === 'panel') {
                void sendRuntimeMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
              } else if (item.id === 'collapse') {
                stripCollapsed = !stripCollapsed;
                renderInPageStrip();
              }
            });
          }
        })
      );
    }
  }

  top.append(left, actions);
  bar.appendChild(top);

  if (!stripCollapsed && filtersExpanded) {
    const filterRow = document.createElement('div');
    filterRow.className = 'cm-filters-row';
    filterRow.setAttribute('role', 'group');
    filterRow.setAttribute('aria-label', 'Skip topics');

    for (const topic of settings.topicsIgnore) {
      const chip = createStripButton(`topic:${topic}`, `${topic} ✕`, 'cm-filter-chip');
      chip.title = `Remove "${topic}" from skip topics`;
      chip.setAttribute('aria-label', chip.title);
      chip.addEventListener('click', () => {
        void saveStripSettings({
          topicsIgnore: removeTopic(settings.topicsIgnore, topic),
        });
      });
      filterRow.appendChild(chip);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cm-filter-input';
    input.dataset.cmId = 'filter-input';
    input.placeholder = '+ Skip topic & Enter...';
    input.setAttribute('aria-label', 'Add a skip topic');
    input.addEventListener('keydown', (e) => {
      // Typing here must not trigger YouTube's or ChapterMind's single-key shortcuts.
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        const val = input.value.trim();
        if (!val) return;
        input.value = '';
        void saveStripSettings({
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
        pill.dataset.cmId = `pill:${ch.id}`;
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
        actBtn.dataset.cmId = `pill-act:${ch.id}`;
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
          void saveStripSettings({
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
      empty.textContent = stripEmptyText(state.transcriptStatus, state.transcript.length);
      bar.appendChild(empty);
    }
  }

  shadow.append(style, bar);

  if (focusedCmId) {
    const again = Array.from(shadow.querySelectorAll<HTMLElement>('[data-cm-id]')).find(
      (el) => el.dataset.cmId === focusedCmId
    );
    again?.focus();
  }
}

function renderInPageStripActiveOnly() {
  if (!hudShadow) return;
  const chapters = getEffectiveChapters();
  const active = getActiveChapter(chapters, state.currentTimeSec);
  const activeTitle = hudShadow.getElementById('cm-active-title');
  if (activeTitle && active) {
    activeTitle.textContent = formatStripTitle(
      chapters.length,
      chapters.findIndex((c) => c.id === active.id),
      active.title,
      state.meta?.title ?? null
    );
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
  // Leaving a Focus span by navigating away: give the viewer their own speed back first.
  if (!IS_HEADLESS_TAB) runPlanPlayback(getVideoElement(), null);
  planState = resetPlanSuggestions(planState);
  protectedSpans = [];
  state.protectedSpans = [];
  currentVideoId = videoId;
  headlessReportedVideoId = null;
  skippedOrHandledUuids.clear();
  suggestedUuids.clear();
  undoneUuids.clear();
  skippedChapterIds.clear();
  undoneChapterIds.clear();
  undonePlanSegmentIds.clear();
  skipHistory.clear();
  activeWatchPlan = null;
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
  sendToMainWorld({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
  sendToMainWorld({ type: 'CHAPTERMIND_FETCH_TRANSCRIPT', videoId, forceRefresh });
  // Handshake timed out earlier: the requests above are queued; wait for the ACK once more.
  if (mainBridge.retry()) armBridgeAckTimeout();
  if (mainBridge.state === 'failed') markBridgeUnavailable();

  if (IS_HEADLESS_TAB) {
    return;
  }

  // Fetch SponsorBlock + saved Knowledge Base entry + pinned spans in parallel from background
  const [sbRes, kbRes, pinRes] = await Promise.all([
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
  ]);

  if (currentVideoId !== videoId) return;

  protectedSpans = Array.isArray(pinRes?.spans) ? pinRes.spans : [];
  state.protectedSpans = protectedSpans;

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
  // #20 / G-7: the viewer's own speed. Changes the extension did not make are the viewer's.
  // Stored exactly as the video reports it (no 0.5–3x clamp): restoring after Focus writes it back.
  planState = { ...planState, userBaseRate: viewerRateFromVideo(video.playbackRate) };
  state.userBaseRate = planState.userBaseRate;
  video.addEventListener('ratechange', () => {
    const res = handleRateChange(
      planState,
      { active: inSilenceBoost, baseRate: silenceBaseRate },
      video.playbackRate
    );
    planState = res.state;
    if (!res.viewerChange) return;
    // #3: a speed the viewer picks during a Silence Boost wins; the boost ends without restoring.
    silenceBaseRate = res.boost.baseRate;
    inSilenceBoost = res.boost.active;
    if (res.boostEnded) {
      silenceStartedAt = null;
      silenceHoldUntilSound = true;
    }
    state.userBaseRate = planState.userBaseRate;
    broadcastStateToPanel(true);
  });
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

// S-2: everything from the MAIN-world script arrives over the private port (bridge-channel.ts),
// already shape/size-validated by IsolatedBridgeEndpoint. Plain window messages are ignored.
function handleMainWorldMessage(data: MainWorldMessage) {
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

// S-2 handshake: the only window.postMessage left hands port2 to the MAIN-world script, which
// claims it at its document_start listener and answers on the port. See bridge-channel.ts.
const BRIDGE_ACK_TIMEOUT_MS = 5000;
const bridgeChannel = new MessageChannel();
const mainBridge = new IsolatedBridgeEndpoint(bridgeChannel.port1, handleMainWorldMessage);
bridgeChannel.port1.onmessage = (e: MessageEvent) => {
  mainBridge.handlePortMessage(e.data);
};
window.postMessage(buildHandshakeOffer(), window.location.origin, [bridgeChannel.port2]);
armBridgeAckTimeout();

/** No ACK in time: say "unavailable", but keep waiting for a late ACK (see bridge-channel.ts). */
function armBridgeAckTimeout() {
  window.setTimeout(() => {
    if (mainBridge.timeOut()) markBridgeUnavailable();
  }, BRIDGE_ACK_TIMEOUT_MS);
}

function sendToMainWorld(msg: IsolatedWorldMessage) {
  mainBridge.send(msg);
}

/** No MAIN-world answer: say so instead of showing "loading" forever. */
function markBridgeUnavailable() {
  if (state.transcriptStatus !== 'loading') return;
  state.transcriptStatus = 'unavailable';
  state.transcriptError = 'ChapterMind could not connect to this page. Reload the tab and try again.';
  if (IS_HEADLESS_TAB) {
    maybeReportHeadlessCapture();
    return;
  }
  renderInPageStrip();
  broadcastStateToPanel(true);
}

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
    // Older panels may still send keep / fast / skip plans: read them into the current model.
    const plan = msg.plan ? migrateWatchPlan(msg.plan) : null;
    activeWatchPlan = plan;
    state.activeWatchPlan = plan;
    undonePlanSegmentIds.clear();
    planState = resetPlanSuggestions(planState);
    document.getElementById(suggestToastId('plan'))?.remove();
    // Applies at once (also while paused): entering Focus, or giving the speed back when cleared.
    runPlanPlayback(getVideoElement());
    renderInPageStrip();
    broadcastStateToPanel(true);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'PROTECTED_SPANS_UPDATED') {
    if (msg.videoId === currentVideoId && Array.isArray(msg.spans)) {
      protectedSpans = msg.spans;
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
  // composedPath()[0] sees through shadow roots (e.target is retargeted to the strip host).
  const target = (e.composedPath()[0] ?? e.target) as HTMLElement | null;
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
  // Only ChapterMind's own nodes are styled; YouTube's menu nodes are left untouched (U-25).
  style.textContent = `
    .cm-thumb-slot {
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      margin-right: 4px;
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

    if (!menuHost || menuHost.closest('a') || !menuHost.parentElement) continue;
    if (menuHost.parentElement.querySelector('.cm-thumb-queue-btn')) continue;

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

    // Our own wrapper as a sibling before YouTube's menu button, instead of forcing the menu
    // node's layout with !important rules and inserting into it.
    const slot = document.createElement('span');
    slot.className = 'cm-thumb-slot';
    slot.appendChild(btn);
    menuHost.parentElement.insertBefore(slot, menuHost);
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

// Follow YouTube's light / dark theme switch without re-rendering the strip (U-25).
new MutationObserver(syncStripTheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['dark'],
});

// Strip menus close on a click anywhere outside the open menu and its button.
document.addEventListener(
  'pointerdown',
  (e) => {
    if (!openStripMenu) return;
    const parts = getStripMenuParts(openStripMenu);
    if (!parts || isOutsideClick(e.composedPath(), parts.menu, parts.trigger)) setStripMenuOpen(null);
  },
  true
);

window.setInterval(checkNavigation, 1500);
