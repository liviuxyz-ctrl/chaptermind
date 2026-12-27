import type { Chapter, SponsorSegment } from '../../shared/types';
import type { WatchPlanSegment } from '../../shared/watch-plan';
import { CATEGORY_COLORS, CATEGORY_LABELS } from '../../shared/sponsorblock';
import { formatTimestamp } from '../../shared/chapters';
import { applySkipToastKind, suggestToastId, SUGGEST_TOAST_CLASS } from '../strip-ui';
import { setActiveMutedUuid, state, undoneChapterIds, undonePlanSegmentIds, undoneUuids } from '../state';
import { getVideoElement } from '../page';
import { performSkip, seekTo, undoSpecificSkip } from '../playback/skip';
import { pinSpan } from '../playback/protected';

let toastTimer: number | null = null;

/** One stacked container for all in-player toasts so they never overlap (U-25). */
export function getToastStack(player: HTMLElement): HTMLElement {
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
  stack.style.bottom = player.classList.contains('ytp-fullscreen') ? '132px' : '68px';
  return stack;
}

let noticeTimer: number | null = null;

/** Lightweight ephemeral status toast on the YouTube player (Quick-Snap, Work Mode, Focus). */
export function showQuickNoticeToast(text: string) {
  const player = document.getElementById('movie_player');
  if (!player) return;
  const stack = getToastStack(player);
  let el = document.getElementById('chaptermind-quick-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'chaptermind-quick-notice';
    Object.assign(el.style, {
      background: 'rgba(15, 23, 42, 0.92)',
      color: '#f8fafc',
      border: '1px solid rgba(16, 185, 129, 0.55)',
      borderRadius: '999px',
      padding: '6px 13px',
      fontSize: '12px',
      fontWeight: '600',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
      pointerEvents: 'none',
    });
    stack.appendChild(el);
  }
  el.textContent = text;
  el.style.display = 'block';
  if (noticeTimer !== null) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    if (el) el.style.display = 'none';
  }, 2400);
}

export function showSkipToast(segment: SponsorSegment, action: 'skipped' | 'muted') {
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
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      backdropFilter: 'blur(8px)',
    });
  }
  applySkipToastKind(toast, 'segment');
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
        setActiveMutedUuid(null);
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

export interface SuggestionToastOptions {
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
export function showSuggestionToast(opts: SuggestionToastOptions) {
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

export function showSkipSuggestionToast(segment: SponsorSegment) {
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
export function showPlanSuggestionToast(seg: WatchPlanSegment) {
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

export function showChapterSkipToast(chapter: Chapter, reason: string) {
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
      color: '#f3f4f6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      backdropFilter: 'blur(8px)',
    });
  }
  applySkipToastKind(toast, 'chapter');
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
