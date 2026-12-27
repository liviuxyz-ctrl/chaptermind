import { describe, expect, it } from 'vitest';
import {
  PLAYER_RAIL_MAX_ACTIONS,
  buildPlayerRailModel,
  computeAvailableRailWidth,
  computeRailCapacity,
  formatChaptersTooltip,
  formatRailRate,
  shouldAutohidePlayerRail,
  shouldMountPlayerRail,
  toolbarKeyAction,
  type PlayerEligibilityInput,
  type PlayerRailInput,
} from '../src/content/hud/player-rail-model';

const baseInput: PlayerRailInput = {
  availableWidthPx: 480,
  chapterCount: 6,
  activeChapterIndex: 1,
  activeChapterTitle: 'Architecture Deep Dive',
  nextChapter: { title: 'Benchmarks', startTime: 245 },
  currentRate: 1.25,
  paceMode: 'off',
  crispOn: false,
  skipSegmentCount: 2,
  skipTotalSec: 75,
  autoSkipOn: true,
  ignoreTopicCount: 1,
  lastSkip: null,
  snapEnabled: true,
  highlightSec: null,
  peakSec: null,
  collapsed: false,
};

describe('player-rail-model: action priority, capacity & truncation', () => {
  it('orders actions by priority with More kept at the end (max 6)', () => {
    const model = buildPlayerRailModel(baseInput);
    expect(model.capacity).toBe(6);
    expect(model.actions.map((a) => a.id)).toEqual([
      'chapters',
      'speed',
      'skips',
      'next',
      'snap',
      'more',
    ]);
    expect(model.actions.length).toBeLessThanOrEqual(PLAYER_RAIL_MAX_ACTIONS);
    expect(model.omittedActions).toEqual([]);
  });

  it('caps at 6 buttons when all 7 actions are eligible and moves Snap to More overflow', () => {
    const model = buildPlayerRailModel({
      ...baseInput,
      lastSkip: { fromSec: 90, toSec: 135, reason: 'Skipped Sponsor' },
      snapEnabled: true,
    });
    expect(model.actions).toHaveLength(PLAYER_RAIL_MAX_ACTIONS);
    expect(model.actions.map((a) => a.id)).toEqual([
      'chapters',
      'speed',
      'skips',
      'next',
      'undo',
      'more',
    ]);
    expect(model.omittedActions).toEqual(['snap']);
    expect(model.overflow.map((o) => o.id)).toContain('snap');
  });

  it('truncates cleanly across width breakpoints while preserving More at the end when capacity >= 2', () => {
    const withAll = {
      ...baseInput,
      lastSkip: { fromSec: 40, toSec: 80, reason: 'Skipped Intro' },
      snapEnabled: true,
    };

    const w5 = buildPlayerRailModel({ ...withAll, availableWidthPx: 360 });
    expect(w5.capacity).toBe(5);
    expect(w5.actions.map((a) => a.id)).toEqual(['chapters', 'speed', 'skips', 'next', 'more']);
    expect(w5.omittedActions).toEqual(['undo', 'snap']);
    expect(w5.overflow.map((o) => o.id)).toEqual(['undo', 'snap', 'panel', 'collapse']);

    const w4 = buildPlayerRailModel({ ...withAll, availableWidthPx: 280 });
    expect(w4.capacity).toBe(4);
    expect(w4.actions.map((a) => a.id)).toEqual(['chapters', 'speed', 'skips', 'more']);
    expect(w4.omittedActions).toEqual(['next', 'undo', 'snap']);
    expect(w4.overflow.map((o) => o.id)).toEqual(['next', 'undo', 'snap', 'panel', 'collapse']);

    const w3 = buildPlayerRailModel({ ...withAll, availableWidthPx: 210 });
    expect(w3.capacity).toBe(3);
    expect(w3.actions.map((a) => a.id)).toEqual(['chapters', 'speed', 'more']);

    const w2 = buildPlayerRailModel({ ...withAll, availableWidthPx: 150 });
    expect(w2.capacity).toBe(2);
    expect(w2.actions.map((a) => a.id)).toEqual(['chapters', 'more']);

    const w1 = buildPlayerRailModel({ ...withAll, availableWidthPx: 100 });
    expect(w1.capacity).toBe(1);
    expect(w1.actions.map((a) => a.id)).toEqual(['chapters']);
    expect(w1.omittedActions).toContain('more');
  });

  it('omits next, undo and snap when unavailable or disabled', () => {
    const model = buildPlayerRailModel({
      ...baseInput,
      nextChapter: null,
      lastSkip: null,
      snapEnabled: false,
    });
    expect(model.actions.map((a) => a.id)).toEqual(['chapters', 'speed', 'skips', 'more']);
    expect(model.overflow.map((o) => o.id)).toEqual(['panel', 'collapse']);
  });

  it('applies mint accent and active chapter tooltip to Chapters', () => {
    const model = buildPlayerRailModel(baseInput);
    const chapters = model.actions.find((a) => a.id === 'chapters');
    expect(chapters).toMatchObject({
      accent: 'mint',
      active: true,
      badge: '6',
      popover: 'chapters',
    });
    expect(chapters?.tooltip).toContain('2/6');
    expect(chapters?.tooltip).toContain('Architecture Deep Dive');

    const empty = buildPlayerRailModel({
      ...baseInput,
      chapterCount: 0,
      activeChapterIndex: -1,
      activeChapterTitle: null,
      nextChapter: null,
    });
    const emptyCh = empty.actions.find((a) => a.id === 'chapters');
    expect(emptyCh?.active).toBe(false);
    expect(emptyCh?.badge).toBeUndefined();
    expect(emptyCh?.tooltip).toBe('Chapters · No chapters yet');
  });

  it('shows current rate and Smart Pace indicator on Speed', () => {
    const rolling = buildPlayerRailModel({
      ...baseInput,
      currentRate: 1.5,
      paceMode: 'window',
      crispOn: true,
    });
    const speed = rolling.actions.find((a) => a.id === 'speed');
    expect(speed?.text).toBe('1.5x');
    expect(speed?.badge).toBe('Roll');
    expect(speed?.active).toBe(true);
    expect(speed?.tooltip).toContain('1.5x');
    expect(speed?.tooltip).toContain('Rolling pace');
    expect(speed?.tooltip).toContain('Crisp voice on');

    const normal = buildPlayerRailModel({
      ...baseInput,
      currentRate: 1,
      paceMode: 'off',
      crispOn: false,
    });
    const normalSpeed = normal.actions.find((a) => a.id === 'speed');
    expect(normalSpeed?.text).toBe('1x');
    expect(normalSpeed?.badge).toBeUndefined();
    expect(normalSpeed?.active).toBe(false);
  });

  it('shows Skips badge only when SponsorBlock/AI segments exist', () => {
    const withSegs = buildPlayerRailModel(baseInput);
    expect(withSegs.actions.find((a) => a.id === 'skips')?.badge).toBe('2');
    expect(withSegs.overflowNote).toBe('2 skip segments (1:15)');

    const noSegs = buildPlayerRailModel({
      ...baseInput,
      skipSegmentCount: 0,
      skipTotalSec: 0,
      autoSkipOn: false,
    });
    const skips = noSegs.actions.find((a) => a.id === 'skips');
    expect(skips?.badge).toBeUndefined();
    expect(skips?.active).toBe(false);
    expect(noSegs.overflowNote).toBeNull();
  });

  it('applies gold accent and return timestamp/reason tooltip to Undo', () => {
    const model = buildPlayerRailModel({
      ...baseInput,
      lastSkip: { fromSec: 125, toSec: 180, reason: 'Skipped Sponsor' },
    });
    const undo = model.actions.find((a) => a.id === 'undo');
    expect(undo).toMatchObject({
      accent: 'gold',
      active: true,
    });
    expect(undo?.tooltip).toContain('2:05');
    expect(undo?.tooltip).toContain('Skipped Sponsor');
  });

  it('includes Highlight and Peak jumps in More overflow when present', () => {
    const model = buildPlayerRailModel({
      ...baseInput,
      highlightSec: 75,
      peakSec: 612,
    });
    expect(model.overflow.map((o) => o.id)).toEqual(['highlight', 'peak', 'panel', 'collapse']);
    expect(model.overflow[0]?.label).toBe('Jump to highlight 1:15');
    expect(model.overflow[1]?.label).toBe('Jump to peak 10:12');
  });

  it('returns empty actions list when collapsed and updates collapse label', () => {
    const model = buildPlayerRailModel({ ...baseInput, collapsed: true });
    expect(model.collapsed).toBe(true);
    expect(model.actions).toEqual([]);
    expect(model.overflow.find((o) => o.id === 'collapse')?.label).toBe('Expand toolbar');
  });
});

describe('player-rail-model: helper functions', () => {
  it('computes capacity and available width monotonically', () => {
    expect(computeRailCapacity(600)).toBe(6);
    expect(computeRailCapacity(420)).toBe(6);
    expect(computeRailCapacity(340)).toBe(5);
    expect(computeRailCapacity(270)).toBe(4);
    expect(computeRailCapacity(200)).toBe(3);
    expect(computeRailCapacity(140)).toBe(2);
    expect(computeRailCapacity(80)).toBe(1);
    expect(computeRailCapacity(NaN)).toBe(1);

    expect(computeAvailableRailWidth(1920)).toBe(520);
    expect(computeAvailableRailWidth(800)).toBe(440);
    expect(computeAvailableRailWidth(400)).toBe(220);
    expect(computeAvailableRailWidth(0)).toBe(480);
  });

  it('formats compact rates and chapters tooltips', () => {
    expect(formatRailRate(1)).toBe('1x');
    expect(formatRailRate(1.25)).toBe('1.25x');
    expect(formatRailRate(1.5)).toBe('1.5x');
    expect(formatRailRate(NaN)).toBe('1x');
    expect(formatChaptersTooltip(4, -1, null)).toBe('Chapters (4)');
  });

  it('evaluates fullscreen mounting eligibility cleanly', () => {
    const ok: PlayerEligibilityInput = {
      inPageHudEnabled: true,
      isHeadlessTab: false,
      pathname: '/watch',
      hasPlayer: true,
      isFullscreen: true,
      isAdShowing: false,
      isShortsPlayer: false,
      isMiniplayer: false,
    };
    expect(shouldMountPlayerRail(ok)).toBe(true);
    expect(shouldMountPlayerRail({ ...ok, isFullscreen: false })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, inPageHudEnabled: false })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, isHeadlessTab: true })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, hasPlayer: false })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, isAdShowing: true })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, isShortsPlayer: true })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, pathname: '/shorts/abc123456' })).toBe(false);
    expect(shouldMountPlayerRail({ ...ok, isMiniplayer: true })).toBe(false);
  });

  it('syncs autohide with YouTube controls except while a popover is open', () => {
    expect(shouldAutohidePlayerRail(false, null)).toBe(false);
    expect(shouldAutohidePlayerRail(true, null)).toBe(true);
    expect(shouldAutohidePlayerRail(true, 'chapters')).toBe(false);
    expect(shouldAutohidePlayerRail(true, 'speed')).toBe(false);
    expect(shouldAutohidePlayerRail(false, 'skips')).toBe(false);
  });

  it('handles toolbar horizontal keyboard navigation with wrapping', () => {
    expect(toolbarKeyAction('ArrowRight', 0, 4)).toEqual({ kind: 'focus', index: 1 });
    expect(toolbarKeyAction('ArrowRight', 3, 4)).toEqual({ kind: 'focus', index: 0 });
    expect(toolbarKeyAction('ArrowLeft', 0, 4)).toEqual({ kind: 'focus', index: 3 });
    expect(toolbarKeyAction('Home', 2, 4)).toEqual({ kind: 'focus', index: 0 });
    expect(toolbarKeyAction('End', 1, 4)).toEqual({ kind: 'focus', index: 3 });
    expect(toolbarKeyAction('ArrowDown', 1, 4)).toEqual({ kind: 'none' });
    expect(toolbarKeyAction('ArrowRight', 0, 0)).toEqual({ kind: 'none' });
  });
});
