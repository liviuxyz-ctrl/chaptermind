import { describe, expect, it } from 'vitest';
import {
  buildSpeedMenu,
  buildStripModel,
  formatStripTitle,
  isOutsideClick,
  menuKeyAction,
  menuTriggerKeyAction,
  resolveYouTubeTheme,
  speedButtonLabel,
  stripEmptyText,
  SKIP_TOAST_ID,
  suggestToastId,
  type SpeedMenuInput,
  type StripModelInput,
} from '../src/content/strip-ui';
// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';

const base: StripModelInput = {
  chapterCount: 5,
  activeIndex: 1,
  activeTitle: 'Coding agents',
  videoTitle: 'Weekly roundup',
  peakSec: null,
  highlightSec: null,
  canUndo: false,
  autoSkipOn: true,
  ignoreTopicCount: 2,
  sponsorSegmentCount: 0,
  sponsorTotalSec: 0,
  collapsed: false,
};

describe('in-page strip model (U-7, D10)', () => {
  it('shows prev / title / next, speed, auto-skip and overflow by default', () => {
    expect(buildStripModel(base).controls).toEqual(['prev', 'title', 'next', 'speed', 'autoskip', 'more']);
  });

  it('adds Peak when a peak exists and Undo only when there is something to undo', () => {
    const m = buildStripModel({ ...base, peakSec: 1160, canUndo: true });
    expect(m.controls).toEqual(['prev', 'title', 'next', 'peak', 'undo', 'speed', 'autoskip', 'more']);
    expect(m.peakLabel).toBe('🔥 Peak 19:20');
  });

  it('never has more than eight top-row controls (was up to fifteen)', () => {
    const m = buildStripModel({ ...base, peakSec: 1, highlightSec: 2, canUndo: true, sponsorSegmentCount: 3 });
    expect(m.controls.length).toBeLessThanOrEqual(8);
    expect(m.controls).not.toContain('highlight');
  });

  it('hides prev / next without chapters and titles the strip with the video', () => {
    const m = buildStripModel({ ...base, chapterCount: 0, activeIndex: -1, activeTitle: null });
    expect(m.controls).toEqual(['title', 'speed', 'autoskip', 'more']);
    expect(m.title).toBe('Weekly roundup');
  });

  it('overflow holds skip topics, Open panel and the chapter-list toggle; highlight first when present', () => {
    expect(buildStripModel(base).overflow.map((i) => i.id)).toEqual(['filters', 'panel', 'collapse']);
    const m = buildStripModel({ ...base, highlightSec: 75, collapsed: true });
    expect(m.overflow.map((i) => i.label)).toEqual([
      'Jump to highlight 1:15',
      'Skip topics (2)',
      'Open panel',
      'Show chapter list',
    ]);
  });

  it('labels the panel button for what it does (U-22)', () => {
    const labels = buildStripModel(base).overflow.map((i) => i.label).join(' ');
    expect(labels).toContain('Open panel');
    expect(labels).not.toMatch(/AI Chapters|KB/);
  });

  it('auto-skip pill states', () => {
    expect(buildStripModel(base).autoSkipLabel).toBe('Topic skips on');
    expect(buildStripModel({ ...base, autoSkipOn: false }).autoSkipLabel).toBe('Topic skips off');
  });

  it('moves the SponsorBlock summary into the overflow note', () => {
    expect(buildStripModel(base).overflowNote).toBeNull();
    expect(buildStripModel({ ...base, sponsorSegmentCount: 1, sponsorTotalSec: 45 }).overflowNote).toBe(
      'SponsorBlock: 1 segment (0:45)'
    );
    expect(buildStripModel({ ...base, sponsorSegmentCount: 3, sponsorTotalSec: 123 }).overflowNote).toBe(
      'SponsorBlock: 3 segments (2:03)'
    );
  });

  it('formats the title', () => {
    expect(formatStripTitle(22, 1, 'Gemini 5', 'v')).toBe('2/22 · Gemini 5');
    expect(formatStripTitle(22, -1, null, 'v')).toBe('v');
    expect(formatStripTitle(0, -1, null, null)).toBe('Ready');
  });

  it('empty state no longer claims the strip generates chapters', () => {
    const ready = stripEmptyText('ready', 120);
    expect(ready).toContain('Open the panel and run Analyze');
    expect(ready).toContain('120 transcript cues');
    expect(ready).not.toMatch(/AI Chapters|instant/);
    expect(stripEmptyText('loading', 0)).toMatch(/Waiting/);
    expect(stripEmptyText('unavailable', 0)).toMatch(/no transcript/);
  });
});

describe('speed menu', () => {
  const speed: SpeedMenuInput = {
    currentRate: 1,
    speaker: { recommendedRate: 1.4, wpm: 150 },
    paceMode: 'off',
    windowSec: 60,
    windowRate: 1.55,
    chapterRate: 1.4,
    silenceBoostRate: 2.5,
    crispOn: false,
  };

  it('holds the speaker toggle, three pace modes and Crisp', () => {
    const items = buildSpeedMenu(speed);
    expect(items.map((i) => i.id)).toEqual(['speaker', 'window', 'chapter', 'silence', 'crisp']);
    expect(items.map((i) => i.role)).toEqual([
      'menuitemcheckbox',
      'menuitemradio',
      'menuitemradio',
      'menuitemradio',
      'menuitemcheckbox',
    ]);
    expect(items.every((i) => !i.checked)).toBe(true);
  });

  it('marks the active mode, applied speaker pace and Crisp', () => {
    const items = buildSpeedMenu({ ...speed, currentRate: 1.4, paceMode: 'chapter', crispOn: true });
    const checked = items.filter((i) => i.checked).map((i) => i.id);
    expect(checked).toEqual(['speaker', 'chapter', 'crisp']);
  });

  it('falls back to a 1.5x toggle without a transcript', () => {
    const [speaker] = buildSpeedMenu({ ...speed, speaker: null, currentRate: 1.5 });
    expect(speaker?.label).toBe('Play at 1.5x');
    expect(speaker?.checked).toBe(true);
  });

  it('button shows the rate and the active pace mode', () => {
    expect(speedButtonLabel(1.5, 'off')).toBe('⚡ 1.5x ▾');
    expect(speedButtonLabel(1.25, 'window')).toBe('⚡ 1.25x · Rolling ▾');
  });
});

describe('strip menu keyboard handling', () => {
  it('arrows wrap, Home / End jump', () => {
    expect(menuKeyAction('ArrowDown', 0, 3)).toEqual({ kind: 'focus', index: 1 });
    expect(menuKeyAction('ArrowDown', 2, 3)).toEqual({ kind: 'focus', index: 0 });
    expect(menuKeyAction('ArrowUp', 0, 3)).toEqual({ kind: 'focus', index: 2 });
    expect(menuKeyAction('ArrowDown', -1, 3)).toEqual({ kind: 'focus', index: 0 });
    expect(menuKeyAction('ArrowUp', -1, 3)).toEqual({ kind: 'focus', index: 2 });
    expect(menuKeyAction('Home', 2, 3)).toEqual({ kind: 'focus', index: 0 });
    expect(menuKeyAction('End', 0, 3)).toEqual({ kind: 'focus', index: 2 });
  });

  it('Esc closes (and blocks the default); Tab closes but keeps native focus movement', () => {
    expect(menuKeyAction('Escape', 1, 3)).toEqual({ kind: 'close', preventDefault: true });
    expect(menuKeyAction('Tab', 1, 3)).toEqual({ kind: 'close', preventDefault: false });
  });

  it('other keys and empty menus do nothing', () => {
    expect(menuKeyAction('a', 0, 3)).toEqual({ kind: 'none' });
    expect(menuKeyAction('Enter', 0, 3)).toEqual({ kind: 'none' });
    expect(menuKeyAction('ArrowDown', -1, 0)).toEqual({ kind: 'none' });
  });

  it('ArrowDown / ArrowUp on the menu button open it at the first / last item', () => {
    expect(menuTriggerKeyAction('ArrowDown')).toBe('first');
    expect(menuTriggerKeyAction('ArrowUp')).toBe('last');
    expect(menuTriggerKeyAction('Enter')).toBeNull();
  });

  it('outside-click test', () => {
    const menu = {};
    const trigger = {};
    expect(isOutsideClick([{}, {}], menu, trigger)).toBe(true);
    expect(isOutsideClick([{}, menu, {}], menu, trigger)).toBe(false);
    expect(isOutsideClick([trigger], menu, trigger)).toBe(false);
  });
});

describe('YouTube theme detection (U-25)', () => {
  const html = (attrs: string[]) => ({ hasAttribute: (n: string) => attrs.includes(n) });
  it('reads html[dark]', () => {
    expect(resolveYouTubeTheme(html(['dark']))).toBe('dark');
    expect(resolveYouTubeTheme(html([]))).toBe('light');
    expect(resolveYouTubeTheme(null)).toBe('light');
  });
});

describe('suggestion toasts (review fix 7)', () => {
  it('segment and plan suggestions each get their own element; the auto-skip id is unchanged', () => {
    expect(suggestToastId('segment')).not.toBe(suggestToastId('plan'));
    expect([suggestToastId('segment'), suggestToastId('plan')]).not.toContain(SKIP_TOAST_ID);
    expect(SKIP_TOAST_ID).toBe('chaptermind-skip-toast');
  });

  it('the content script looks suggestion toasts up per kind, never through one shared id', () => {
    const read = (rel: string) => readFileSync(new URL(`../src/content/${rel}`, import.meta.url), 'utf8') as string;
    // Every isolated-world module that touches toasts (architecture change 8 split the content script).
    for (const rel of ['youtube-content.ts', 'runtime-messages.ts', 'playback/plan.ts', 'playback/tick.ts', 'hud/toasts.ts']) {
      expect(read(rel)).not.toMatch(/['"#]chaptermind-suggest-toast['"\[]/);
    }
    expect(read('hud/toasts.ts')).toContain('document.getElementById(suggestToastId(opts.kind))');
  });
});
