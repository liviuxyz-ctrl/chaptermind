/**
 * Pure model for the in-page strip under the YouTube player (U-7, U-25, D10).
 * No DOM access here: youtube-content.ts renders what these functions decide, and
 * tests/strip-ui.test.ts checks the decisions.
 */
import type { ActiveVideoState, PaceMode, QueueJob } from '../shared/types';
import { formatTimestamp } from '../shared/chapters';

// ---------------------------------------------------------------- theme

export type StripTheme = 'dark' | 'light';

/** YouTube marks its dark theme with a boolean `dark` attribute on <html>. */
export function resolveYouTubeTheme(
  root: { hasAttribute(name: string): boolean } | null | undefined
): StripTheme {
  return root?.hasAttribute('dark') ? 'dark' : 'light';
}

// ---------------------------------------------------------------- top row

export type SnapMode = 'note' | 'ocr' | 'diagram';

export interface SnapModeMenuItem {
  mode: SnapMode;
  label: string;
}

/** 3-mode visual capture picker shown on the YouTube player strip Snap menu. */
export function buildSnapModeMenu(ragConfigured: boolean): SnapModeMenuItem[] {
  return [
    { mode: 'note', label: 'Photo Note (0 AI · Instant local)' },
    { mode: 'ocr', label: ragConfigured ? 'Photo + OCR (Vision)' : 'Photo + OCR (needs Search index)' },
    { mode: 'diagram', label: 'Vector Diagram / Mermaid (SVG route)' },
  ];
}

export type StripControlId = 'prev' | 'title' | 'next' | 'peak' | 'snap' | 'undo' | 'speed' | 'autoskip' | 'more';
export type OverflowItemId = 'highlight' | 'filters' | 'panel' | 'collapse';

export interface StripModelInput {
  chapterCount: number;
  /** Zero-based index of the active chapter, or -1. */
  activeIndex: number;
  activeTitle: string | null;
  videoTitle: string | null;
  peakSec: number | null;
  highlightSec: number | null;
  canUndo: boolean;
  autoSkipOn: boolean;
  ignoreTopicCount: number;
  sponsorSegmentCount: number;
  sponsorTotalSec: number;
  collapsed: boolean;
  /** When true (Snap frame preview is enabled), show a 1-click Snap button right on the strip. */
  snapEnabled?: boolean;
}

export interface OverflowItem {
  id: OverflowItemId;
  label: string;
}

export interface StripModel {
  controls: StripControlId[];
  title: string;
  peakLabel: string | null;
  autoSkipLabel: string;
  overflow: OverflowItem[];
  /** Read-only line at the top of the overflow menu, e.g. the SponsorBlock summary. */
  overflowNote: string | null;
}

export function formatStripTitle(
  chapterCount: number,
  activeIndex: number,
  activeTitle: string | null,
  videoTitle: string | null
): string {
  if (chapterCount > 0 && activeIndex >= 0 && activeTitle) {
    return `${activeIndex + 1}/${chapterCount} · ${activeTitle}`;
  }
  return videoTitle || 'Ready';
}

/** Which controls the strip shows, in order. Five plus an overflow at most, plus Undo when useful. */
export function buildStripModel(input: StripModelInput): StripModel {
  const hasChapters = input.chapterCount > 0;
  const controls: StripControlId[] = [];
  if (hasChapters) controls.push('prev');
  controls.push('title');
  if (hasChapters) controls.push('next');
  if (input.peakSec !== null) controls.push('peak');
  if (input.snapEnabled) controls.push('snap');
  if (input.canUndo) controls.push('undo');
  controls.push('speed', 'autoskip', 'more');

  const overflow: OverflowItem[] = [];
  if (input.highlightSec !== null) {
    overflow.push({ id: 'highlight', label: `Jump to highlight ${formatTimestamp(input.highlightSec)}` });
  }
  overflow.push(
    { id: 'filters', label: `Skip topics (${input.ignoreTopicCount})` },
    { id: 'panel', label: 'Open panel' },
    { id: 'collapse', label: input.collapsed ? 'Show chapter list' : 'Hide chapter list' }
  );

  return {
    controls,
    title: formatStripTitle(input.chapterCount, input.activeIndex, input.activeTitle, input.videoTitle),
    peakLabel: input.peakSec !== null ? `🔥 Peak ${formatTimestamp(input.peakSec)}` : null,
    autoSkipLabel: input.autoSkipOn ? 'Topic skips on' : 'Topic skips off',
    overflow,
    overflowNote:
      input.sponsorSegmentCount > 0
        ? `SponsorBlock: ${input.sponsorSegmentCount} segment${input.sponsorSegmentCount === 1 ? '' : 's'} (${formatTimestamp(input.sponsorTotalSec)})`
        : null,
  };
}

export function stripEmptyText(status: ActiveVideoState['transcriptStatus'], cueCount: number): string {
  if (status === 'ready' && cueCount > 0) {
    return `No chapters for this video yet. Open the panel and run Analyze to build chapters from ${cueCount} transcript cues.`;
  }
  if (status === 'unavailable' || status === 'error') {
    return 'No chapters and no transcript for this video.';
  }
  return 'Waiting for chapters or transcript...';
}

// ---------------------------------------------------------------- speed menu

export type SpeedItemId = 'speaker' | 'window' | 'chapter' | 'silence' | 'crisp';

export interface SpeedMenuItem {
  id: SpeedItemId;
  role: 'menuitemcheckbox' | 'menuitemradio';
  label: string;
  checked: boolean;
}

export interface SpeedMenuInput {
  currentRate: number;
  /** Whole-video speaker estimate; null without a transcript. */
  speaker: { recommendedRate: number; wpm: number } | null;
  paceMode: PaceMode;
  windowSec: number;
  windowRate: number;
  chapterRate: number;
  silenceBoostRate: number;
  crispOn: boolean;
}

const MODE_SHORT: Partial<Record<PaceMode, string>> = {
  auto: 'Auto',
  window: 'Rolling',
  chapter: 'Per chapter',
  silence: 'Silence',
};

export function speedButtonLabel(currentRate: number, paceMode: PaceMode): string {
  const mode = MODE_SHORT[paceMode];
  return `⚡ ${currentRate}x${mode ? ` · ${mode}` : ''} ▾`;
}

/** True when the speaker-pace toggle is currently applied (same rule the old ⚡ button used). */
export function isSpeakerPaceApplied(currentRate: number, recommendedRate: number): boolean {
  return Math.abs(currentRate - recommendedRate) < 0.03 && recommendedRate > 1;
}

export function buildSpeedMenu(input: SpeedMenuInput): SpeedMenuItem[] {
  const speakerItem: SpeedMenuItem = input.speaker
    ? {
        id: 'speaker',
        role: 'menuitemcheckbox',
        label: `Speaker pace ${input.speaker.recommendedRate}x (${input.speaker.wpm} WPM)`,
        checked: isSpeakerPaceApplied(input.currentRate, input.speaker.recommendedRate),
      }
    : {
        id: 'speaker',
        role: 'menuitemcheckbox',
        label: 'Play at 1.5x',
        checked: input.currentRate > 1.05,
      };
  return [
    speakerItem,
    {
      id: 'window',
      role: 'menuitemradio',
      label: `🌊 Rolling ${input.windowSec}s · ${input.windowRate.toFixed(2)}x`,
      checked: input.paceMode === 'window',
    },
    {
      id: 'chapter',
      role: 'menuitemradio',
      label: `📑 Per chapter · ${input.chapterRate.toFixed(2)}x`,
      checked: input.paceMode === 'chapter',
    },
    {
      id: 'silence',
      role: 'menuitemradio',
      label: `🔇 Silence boost ${input.silenceBoostRate.toFixed(1)}x`,
      checked: input.paceMode === 'silence',
    },
    { id: 'crisp', role: 'menuitemcheckbox', label: '🎙 Crisp voice', checked: input.crispOn },
  ];
}

// ---------------------------------------------------------------- popover keys

export type MenuKeyResult =
  | { kind: 'focus'; index: number }
  /** Close and return focus to the menu button. Tab keeps its default so focus then moves on. */
  | { kind: 'close'; preventDefault: boolean }
  | { kind: 'none' };

/**
 * Keyboard handling inside an open menu. `index` is the focused item (-1 when none).
 * Enter / Space are left to the native button click.
 */
export function menuKeyAction(key: string, index: number, count: number): MenuKeyResult {
  if (key === 'Escape') return { kind: 'close', preventDefault: true };
  if (key === 'Tab') return { kind: 'close', preventDefault: false };
  if (count <= 0) return { kind: 'none' };
  switch (key) {
    case 'ArrowDown':
      return { kind: 'focus', index: index < 0 ? 0 : (index + 1) % count };
    case 'ArrowUp':
      return { kind: 'focus', index: index < 0 ? count - 1 : (index - 1 + count) % count };
    case 'Home':
      return { kind: 'focus', index: 0 };
    case 'End':
      return { kind: 'focus', index: count - 1 };
    default:
      return { kind: 'none' };
  }
}

/** Keys on a closed menu button that open the menu (and which item gets focus). */
export function menuTriggerKeyAction(key: string): 'first' | 'last' | null {
  if (key === 'ArrowDown') return 'first';
  if (key === 'ArrowUp') return 'last';
  return null;
}

/** Outside-click test: close unless the click path contains the menu or its button. */
export function isOutsideClick(path: readonly unknown[], menu: unknown, trigger: unknown): boolean {
  return !path.includes(menu) && !path.includes(trigger);
}

// ---------------------------------------------------------------- thumbnail "+ CM" button

/**
 * Reads the QUEUE_ADD reply for the thumbnail button: the button shows the job the service
 * worker actually queued, or an error state when the add failed (rejected message, ok:false,
 * no reply). Nothing is marked queued before the reply arrives.
 */
export function queueAddOutcome(
  reply: unknown
): { ok: true; job: QueueJob; jobs: QueueJob[] } | { ok: false; error: string } {
  const r = (reply && typeof reply === 'object' ? reply : {}) as {
    ok?: unknown;
    job?: unknown;
    jobs?: unknown;
    error?: unknown;
  };
  const job = r.job as QueueJob | null | undefined;
  if (r.ok === true && job && typeof job === 'object' && typeof job.videoId === 'string') {
    return { ok: true, job, jobs: Array.isArray(r.jobs) ? (r.jobs as QueueJob[]) : [job] };
  }
  const error = typeof r.error === 'string' && r.error ? r.error : 'Could not queue this video.';
  return { ok: false, error };
}

// ---------------------------------------------------------------- toasts

/** The auto-skip toast ("Skipped … Undo"). scripts/e2e-offline.mjs looks for this id. */
export const SKIP_TOAST_ID = 'chaptermind-skip-toast';
/** The two toasts that share SKIP_TOAST_ID: a skipped SponsorBlock/AI segment, or a skipped chapter. */
export type SkipToastKind = 'segment' | 'chapter';

const SKIP_TOAST_BORDERS: Record<SkipToastKind, string> = {
  segment: '1px solid rgba(255, 255, 255, 0.16)',
  chapter: '1px solid rgba(249, 115, 22, 0.5)',
};

/**
 * Kind-specific look of the shared skip toast. Applied on every show (not only when the element
 * is created), so a chapter toast never keeps a segment toast's border, or the reverse.
 */
export function applySkipToastKind(
  el: { style: { border: string }; dataset: { [key: string]: string | undefined } },
  kind: SkipToastKind
): void {
  el.style.border = SKIP_TOAST_BORDERS[kind];
  el.dataset.kind = kind;
}

/** Class shared by every Skip? suggestion toast. */
export const SUGGEST_TOAST_CLASS = 'chaptermind-suggest-toast';
export type SuggestToastKind = 'segment' | 'plan';

/**
 * Each suggestion kind has its own toast element in the shared #chaptermind-toast-stack, so a plan
 * suggestion never overwrites a segment suggestion (or the reverse) and both stay visible.
 */
export function suggestToastId(kind: SuggestToastKind): string {
  return `${SUGGEST_TOAST_CLASS}-${kind}`;
}
