import { describe, expect, it } from 'vitest';
import {
  DATA_DISCLOSURE,
  WATCH_PRESET_FALLBACK_MINUTES,
  defaultWatchPreset,
  formatElapsed,
  nextRovingIndex,
  roundPresetMinutes,
  setupCardState,
  watchInPresets,
} from '../src/sidepanel/ui-logic';
// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../src/sidepanel/sidepanel.html', import.meta.url), 'utf8') as string;

describe('setupCardState (U-1)', () => {
  const base = { engineConfigured: false, videoDetected: false, libraryCount: 0, dismissed: false };

  it('shows on a fresh install with both steps pending', () => {
    expect(setupCardState(base)).toEqual({ visible: true, engineDone: false, videoDone: false });
  });

  it('ticks steps as they complete and hides once both are done', () => {
    expect(setupCardState({ ...base, engineConfigured: true })).toMatchObject({ visible: true, engineDone: true });
    expect(setupCardState({ ...base, videoDetected: true })).toMatchObject({ visible: true, videoDone: true });
    expect(setupCardState({ ...base, engineConfigured: true, videoDetected: true }).visible).toBe(false);
  });

  it('stays hidden once dismissed or when the Library has entries', () => {
    expect(setupCardState({ ...base, dismissed: true }).visible).toBe(false);
    expect(setupCardState({ ...base, libraryCount: 3 }).visible).toBe(false);
  });

  it('discloses what leaves the browser', () => {
    expect(DATA_DISCLOSURE).toMatch(/transcript/);
    expect(DATA_DISCLOSURE).toMatch(/AI engine you pick/);
    expect(DATA_DISCLOSURE).toMatch(/SponsorBlock/);
  });

  it('keeps the setup card from replacing elements the e2e drives', () => {
    expect(html).toContain('id="setup-card"');
    expect(html).toContain('id="analyze-api-btn"');
    expect(html).toContain('id="no-video-card"');
    // The setup checklist still precedes the active video workspace.
    expect(html.indexOf('id="setup-card"')).toBeGreaterThan(html.indexOf('id="tab-watching"'));
    expect(html.indexOf('id="setup-card"')).toBeLessThan(html.indexOf('id="video-workspace"'));
  });

  it('offers Home and Studio shortcuts before the optional AI setup in keyboard order', () => {
    const start = html.indexOf('id="no-video-card"');
    expect(start).toBeGreaterThan(html.indexOf('id="tab-watching"'));
    const card = html.slice(start, html.indexOf('</section>', start));
    expect(start + card.length).toBeLessThan(html.indexOf('id="setup-card"'));
    expect(card).toContain('id="home-edit-topics"');
    for (const url of ['https://www.youtube.com/', 'studio.html#radar', 'studio.html#discovery']) {
      expect(card).toContain(`href="${url}" target="_blank" rel="noopener noreferrer"`);
    }
  });
});

describe('formatElapsed (U-8)', () => {
  it.each([
    [0, '0s'],
    [999, '0s'],
    [7_400, '7s'],
    [59_999, '59s'],
    [60_000, '1m 00s'],
    [65_000, '1m 05s'],
    [3_599_000, '59m 59s'],
    [3_720_000, '1h 02m'],
    [-5, '0s'],
  ])('%i ms -> %s', (ms, text) => {
    expect(formatElapsed(ms)).toBe(text);
  });
});

describe('watchInPresets (G-6, K6)', () => {
  it('scales to about 25 / 40 / 60 % of the duration', () => {
    const p = watchInPresets(40 * 60);
    expect(p.map((x) => x.minutes)).toEqual([10, 15, 25]);
    expect(p.map((x) => x.percent)).toEqual([25, 40, 60]);
    expect(p[1]!.title).toBe('Watch in about 15 minutes (40% of the video)');
    expect(p[0]!.label).toBe('10m');
  });

  it('uses whole minutes below 15 and steps of 5 above', () => {
    expect(watchInPresets(20 * 60).map((x) => x.minutes)).toEqual([5, 8, 12]);
    expect(watchInPresets(120 * 60).map((x) => x.minutes)).toEqual([30, 50, 70]);
    expect(watchInPresets(3 * 3600).map((x) => x.minutes)).toEqual([45, 70, 110]);
  });

  it('never goes below one minute and drops duplicates on short videos', () => {
    expect(watchInPresets(90).map((x) => x.minutes)).toEqual([1]);
    expect(watchInPresets(5 * 60).map((x) => x.minutes)).toEqual([1, 2, 3]);
  });

  it('falls back to fixed presets when the duration is unknown', () => {
    for (const d of [0, -1, Number.NaN]) {
      const p = watchInPresets(d);
      expect(p.map((x) => x.minutes)).toEqual([...WATCH_PRESET_FALLBACK_MINUTES]);
      expect(p.every((x) => x.percent === null)).toBe(true);
    }
  });

  it('rounds sensibly', () => {
    expect(roundPresetMinutes(0.2)).toBe(1);
    expect(roundPresetMinutes(7.6)).toBe(8);
    expect(roundPresetMinutes(14.4)).toBe(14);
    expect(roundPresetMinutes(16.9)).toBe(15);
    expect(roundPresetMinutes(17.6)).toBe(20);
    expect(roundPresetMinutes(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('selects the middle preset by default', () => {
    expect(defaultWatchPreset(watchInPresets(40 * 60))?.minutes).toBe(15);
    expect(defaultWatchPreset(watchInPresets(90))?.minutes).toBe(1);
    expect(defaultWatchPreset([])).toBeNull();
  });

  it('labels the presets "Target:" in the panel', () => {
    expect(html).toMatch(/id="cut-target-label"[^>]*>Target:</);
  });
});

describe('nextRovingIndex (transcript rows)', () => {
  it('moves with Up / Down without wrapping', () => {
    expect(nextRovingIndex(0, 5, 'ArrowDown')).toBe(1);
    expect(nextRovingIndex(4, 5, 'ArrowDown')).toBe(4);
    expect(nextRovingIndex(0, 5, 'ArrowUp')).toBe(0);
    expect(nextRovingIndex(3, 5, 'ArrowUp')).toBe(2);
  });

  it('jumps with Home / End and ignores other keys', () => {
    expect(nextRovingIndex(2, 5, 'Home')).toBe(0);
    expect(nextRovingIndex(2, 5, 'End')).toBe(4);
    expect(nextRovingIndex(2, 5, 'ArrowRight')).toBeNull();
    expect(nextRovingIndex(0, 0, 'ArrowDown')).toBeNull();
  });

  it('clamps an unknown current index', () => {
    expect(nextRovingIndex(-1, 5, 'ArrowDown')).toBe(1);
  });
});
