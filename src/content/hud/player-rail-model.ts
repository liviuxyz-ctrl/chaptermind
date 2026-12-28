/**
 * Pure model for the in-player toolbar.
 * No DOM access here: player-rail.ts renders what these functions decide, and
 * tests/player-rail-model.test.ts verifies action selection, capacity truncation,
 * priority order, badges, eligibility and keyboard navigation.
 */
import type { ExtensionSettings, PaceMode } from '../../shared/types';
import { formatTimestamp } from '../../shared/chapters';

export const PLAYER_RAIL_MAX_ACTIONS = 6;

export type PlayerRailActionId =
  | 'chapters'
  | 'speed'
  | 'skips'
  | 'next'
  | 'undo'
  | 'snap'
  | 'more';

export type PlayerRailPopoverKind = 'chapters' | 'speed' | 'skips' | 'snap' | 'more';

export type PlayerRailAccent = 'default' | 'mint' | 'gold';

export type PlayerRailOverflowId =
  | 'highlight'
  | 'peak'
  | 'next'
  | 'undo'
  | 'snap'
  | 'panel'
  | 'collapse';

export interface PlayerRailAction {
  id: PlayerRailActionId;
  label: string;
  tooltip: string;
  accent: PlayerRailAccent;
  active: boolean;
  /** Short inline label next to the icon (e.g. "1.25x" on Speed). */
  text?: string;
  /** Compact badge pill (e.g. skip count "3" or Smart Pace mode tag). */
  badge?: string;
  /** Popover opened when this button is activated. */
  popover?: PlayerRailPopoverKind;
}

export interface PlayerRailOverflowItem {
  id: PlayerRailOverflowId;
  label: string;
}

export interface PlayerRailInput {
  /** Horizontal width budget (px) available to the pill. */
  availableWidthPx: number;
  chapterCount: number;
  /** Zero-based index of the active chapter, or -1. */
  activeChapterIndex: number;
  activeChapterTitle: string | null;
  nextChapter: { title: string; startTime: number } | null;
  currentRate: number;
  paceMode: PaceMode;
  crispOn: boolean;
  skipSegmentCount: number;
  skipTotalSec: number;
  autoSkipOn: boolean;
  ignoreTopicCount: number;
  lastSkip: { fromSec: number; toSec: number; reason: string } | null;
  snapEnabled: boolean;
  highlightSec: number | null;
  peakSec: number | null;
  collapsed: boolean;
}

export interface PlayerRailModel {
  capacity: number;
  collapsed: boolean;
  actions: PlayerRailAction[];
  omittedActions: PlayerRailActionId[];
  overflow: PlayerRailOverflowItem[];
  overflowNote: string | null;
}

export interface PlayerEligibilityInput {
  mode: ExtensionSettings['playerToolbarMode'];
  isHeadlessTab: boolean;
  pathname: string;
  hasPlayer: boolean;
  isFullscreen: boolean;
  isAdShowing: boolean;
  isShortsPlayer: boolean;
  isMiniplayer: boolean;
}

const PACE_MODE_LABEL: Partial<Record<PaceMode, string>> = {
  auto: 'Auto pace',
  window: 'Rolling pace',
  chapter: 'Per-chapter pace',
  silence: 'Silence boost',
};

const PACE_MODE_BADGE: Partial<Record<PaceMode, string>> = {
  auto: 'Auto',
  window: 'Roll',
  chapter: 'Ch',
  silence: 'Sil',
};

/** Compact playback rate label: 1 -> "1x", 1.25 -> "1.25x", 1.5 -> "1.5x". */
export function formatRailRate(rate: number): string {
  const safe = Number.isFinite(rate) && rate > 0 ? rate : 1;
  const rounded = Math.round(safe * 100) / 100;
  return `${Number(rounded.toFixed(2))}x`;
}

/**
 * Computes how many toolbar buttons fit in the given horizontal pixel budget.
 * Strictly bounded to [1, PLAYER_RAIL_MAX_ACTIONS].
 */
export function computeRailCapacity(availableWidthPx: number): number {
  const w = Number.isFinite(availableWidthPx) ? availableWidthPx : 0;
  if (w >= 420) return PLAYER_RAIL_MAX_ACTIONS;
  if (w >= 340) return 5;
  if (w >= 270) return 4;
  if (w >= 200) return 3;
  if (w >= 140) return 2;
  return 1;
}

/** Derives the pill's horizontal budget from the `.html5-video-player` width. */
export function computeAvailableRailWidth(playerWidthPx: number): number {
  if (!Number.isFinite(playerWidthPx) || playerWidthPx <= 0) return 480;
  return Math.max(120, Math.min(520, Math.floor(playerWidthPx * 0.55)));
}

/** Formats the tooltip for the Chapters pill button. */
export function formatChaptersTooltip(
  chapterCount: number,
  activeChapterIndex: number,
  activeChapterTitle: string | null
): string {
  if (chapterCount > 0 && activeChapterIndex >= 0 && activeChapterTitle) {
    return `Chapters (${activeChapterIndex + 1}/${chapterCount}) · ${activeChapterTitle}`;
  }
  if (chapterCount > 0) {
    return `Chapters (${chapterCount})`;
  }
  return 'Chapters · No chapters yet';
}

/**
 * Selects and orders visible toolbar actions according to priority
 * and available width (max 6 buttons, keeping More `⋯` at the end when space allows).
 */
export function buildPlayerRailModel(input: PlayerRailInput): PlayerRailModel {
  const capacity = computeRailCapacity(input.availableWidthPx);
  const paceLabel = PACE_MODE_LABEL[input.paceMode];
  const paceBadge = PACE_MODE_BADGE[input.paceMode];
  const rateText = formatRailRate(input.currentRate);

  const speedTooltipParts = [`Speed ${rateText}`];
  if (paceLabel) speedTooltipParts.push(paceLabel);
  if (input.crispOn) speedTooltipParts.push('Crisp voice on');

  const skipsTooltipParts = [
    input.skipSegmentCount > 0
      ? `Skips · ${input.skipSegmentCount} segment${input.skipSegmentCount === 1 ? '' : 's'} (${formatTimestamp(input.skipTotalSec)})`
      : 'Skips · No segments',
    input.autoSkipOn ? 'Auto-skip topics on' : 'Auto-skip topics off',
  ];

  // Primary actions in strict priority order:
  // 1. Chapters  2. Speed / Smart Pace  3. Skips  4. Skip chapter  5. Undo  6. Snap
  const primaryCandidates: PlayerRailAction[] = [
    {
      id: 'chapters',
      label: 'Chapters',
      tooltip: formatChaptersTooltip(input.chapterCount, input.activeChapterIndex, input.activeChapterTitle),
      accent: 'mint',
      active: input.chapterCount > 0,
      badge: input.chapterCount > 0 ? String(input.chapterCount) : undefined,
      popover: 'chapters',
    },
    {
      id: 'speed',
      label: `Playback speed ${rateText}`,
      tooltip: speedTooltipParts.join(' · '),
      accent: 'default',
      active: input.paceMode !== 'off' || input.crispOn || Math.abs(input.currentRate - 1) > 0.02,
      text: rateText,
      badge: paceBadge,
      popover: 'speed',
    },
    {
      id: 'skips',
      label: 'Skips',
      tooltip: skipsTooltipParts.join(' · '),
      accent: 'default',
      active: input.autoSkipOn || input.skipSegmentCount > 0,
      badge: input.skipSegmentCount > 0 ? String(input.skipSegmentCount) : undefined,
      popover: 'skips',
    },
  ];

  if (input.nextChapter) {
    primaryCandidates.push({
      id: 'next',
      label: 'Skip chapter',
      tooltip: `Skip chapter → ${input.nextChapter.title} (${formatTimestamp(input.nextChapter.startTime)})`,
      accent: 'default',
      active: false,
    });
  }

  if (input.lastSkip) {
    primaryCandidates.push({
      id: 'undo',
      label: 'Undo skip',
      tooltip: `Undo skip → ${formatTimestamp(input.lastSkip.fromSec)} (${input.lastSkip.reason})`,
      accent: 'gold',
      active: true,
    });
  }

  if (input.snapEnabled) {
    primaryCandidates.push({
      id: 'snap',
      label: 'Snap frame',
      tooltip: 'Snap frame (Alt+V): Photo Note, OCR, or Diagram',
      accent: 'default',
      active: false,
      popover: 'snap',
    });
  }

  const moreAction: PlayerRailAction = {
    id: 'more',
    label: 'More options',
    tooltip: 'More ChapterMind options',
    accent: 'default',
    active: false,
    popover: 'more',
  };

  let actions: PlayerRailAction[];
  let omittedActions: PlayerRailActionId[];

  if (input.collapsed) {
    actions = [];
    omittedActions = [];
  } else if (capacity >= 2) {
    const primaryLimit = Math.min(PLAYER_RAIL_MAX_ACTIONS - 1, capacity - 1);
    const chosen = primaryCandidates.slice(0, primaryLimit);
    omittedActions = primaryCandidates.slice(primaryLimit).map((a) => a.id);
    actions = [...chosen, moreAction];
  } else {
    actions = primaryCandidates.slice(0, 1);
    omittedActions = [...primaryCandidates.slice(1).map((a) => a.id), 'more'];
  }

  const overflow: PlayerRailOverflowItem[] = [];
  if (input.highlightSec !== null) {
    overflow.push({
      id: 'highlight',
      label: `Jump to highlight ${formatTimestamp(input.highlightSec)}`,
    });
  }
  if (input.peakSec !== null) {
    overflow.push({
      id: 'peak',
      label: `Jump to peak ${formatTimestamp(input.peakSec)}`,
    });
  }
  if (input.nextChapter && omittedActions.includes('next')) {
    overflow.push({
      id: 'next',
      label: `Skip chapter → ${input.nextChapter.title}`,
    });
  }
  if (input.lastSkip && omittedActions.includes('undo')) {
    overflow.push({
      id: 'undo',
      label: `Undo skip (${formatTimestamp(input.lastSkip.fromSec)})`,
    });
  }
  if (input.snapEnabled && omittedActions.includes('snap')) {
    overflow.push({
      id: 'snap',
      label: 'Snap frame (Alt+V)',
    });
  }
  overflow.push(
    { id: 'panel', label: 'Open side panel' },
    { id: 'collapse', label: input.collapsed ? 'Expand toolbar' : 'Collapse toolbar' }
  );

  const overflowNote =
    input.skipSegmentCount > 0
      ? `${input.skipSegmentCount} skip segment${input.skipSegmentCount === 1 ? '' : 's'} (${formatTimestamp(input.skipTotalSec)})`
      : null;

  return {
    capacity,
    collapsed: input.collapsed,
    actions,
    omittedActions,
    overflow,
    overflowNote,
  };
}

/** True only when the in-player toolbar should be mounted. */
export function shouldMountPlayerRail(input: PlayerEligibilityInput): boolean {
  if (input.mode === 'off') return false;
  if (input.isHeadlessTab) return false;
  if (!input.hasPlayer) return false;
  if (!input.isFullscreen && (input.mode !== 'all' || input.pathname !== '/watch')) return false;
  if (input.isAdShowing) return false;
  if (input.isShortsPlayer || input.pathname.startsWith('/shorts')) return false;
  if (input.isMiniplayer) return false;
  return true;
}

/**
 * Syncs with YouTube's `.ytp-autohide` class while keeping the rail visible
 * whenever a ChapterMind popover menu is open.
 */
export function shouldAutohidePlayerRail(
  playerAutohide: boolean,
  openPopover: PlayerRailPopoverKind | null
): boolean {
  return playerAutohide && openPopover === null;
}

/** Horizontal keyboard navigation inside `role="toolbar"`. */
export function toolbarKeyAction(
  key: string,
  index: number,
  count: number
): { kind: 'focus'; index: number } | { kind: 'none' } {
  if (count <= 0) return { kind: 'none' };
  switch (key) {
    case 'ArrowRight':
      return { kind: 'focus', index: index < 0 ? 0 : (index + 1) % count };
    case 'ArrowLeft':
      return { kind: 'focus', index: index < 0 ? count - 1 : (index - 1 + count) % count };
    case 'Home':
      return { kind: 'focus', index: 0 };
    case 'End':
      return { kind: 'focus', index: count - 1 };
    default:
      return { kind: 'none' };
  }
}
