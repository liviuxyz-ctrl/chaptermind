import { describe, expect, it } from 'vitest';
import { S } from '../src/sidepanel/strings';
import { WEB_TAB_ACCESS } from '../src/shared/web-tabs';
import {
  TRANSCRIPT_RENDER_LIMIT,
  analyzeButtonState,
  confirmDialogKeyAction,
  contrastRatio,
  emptyTranscriptStatus,
  friendlyAiError,
  isAiEngineConfigured,
  isGlyphOnlyLabel,
  nextTabIndex,
  nextTrapIndex,
  originPatternForUrl,
  parseHexColor,
  transcriptWindow,
  stickyScrollMargin,
} from '../src/sidepanel/ui-logic';
// @types/node is not installed (tsconfig types: ["chrome"]); vitest runs in Node, so
// node:fs exists at runtime. Vitest stubs .css imports to "", hence reading from disk.
// @ts-ignore
import { readFileSync } from 'node:fs';

const readText = (rel: string): string =>
  readFileSync(new URL(rel, import.meta.url), 'utf8') as string;
const css = readText('../src/sidepanel/sidepanel.css');
const manifestText = readText('../manifest.json');

function cssToken(css: string, name: string): string {
  const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`).exec(css);
  if (!m) throw new Error(`token --${name} not found`);
  return m[1]!;
}

describe('saved video time', () => {
  it.each([
    [-1, ''], [NaN, ''], [Infinity, ''], [0, 'saved just now'], [59_999, 'saved just now'],
    [60_000, 'saved 1m ago'], [54 * 60_000, 'saved 54m ago'], [3_599_999, 'saved 59m ago'],
    [3_600_000, 'saved 1h ago'], [86_399_999, 'saved 23h ago'], [86_400_000, 'saved 1d ago'],
  ] as const)('shows elapsed time at %d ms', (age, label) => {
    expect(S.savedAgo(age)).toBe(label);
  });
});

describe('contrast helper', () => {
  it('matches known WCAG reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    // Order of arguments does not matter.
    expect(contrastRatio('#71717a', '#09090b')).toBeCloseTo(contrastRatio('#09090b', '#71717a'), 10);
  });

  it('parses short and long hex', () => {
    expect(parseHexColor('#fff')).toEqual([255, 255, 255]);
    expect(parseHexColor('10b981')).toEqual([16, 185, 129]);
    expect(parseHexColor('nope')).toBeNull();
  });

  it('reproduces the failing values from the review (U-17)', () => {
    expect(contrastRatio('#71717a', '#09090b')).toBeLessThan(4.5);
    expect(contrastRatio('#ffffff', '#059669')).toBeLessThan(4.5);
  });

  it('--subtle reaches 4.5:1 on every panel surface token', () => {
    const subtle = cssToken(css, 'subtle');
    for (const surface of ['bg', 'surface', 'surface-hover', 'surface-active']) {
      expect(contrastRatio(subtle, cssToken(css, surface))).toBeGreaterThanOrEqual(4.5);
    }
    // And stays below --muted so the hierarchy is kept.
    expect(contrastRatio(subtle, cssToken(css, 'bg'))).toBeLessThan(
      contrastRatio(cssToken(css, 'muted'), cssToken(css, 'bg'))
    );
  });

  it('primary button hover and danger confirm button text reach 4.5:1', () => {
    const hover = /\.btn-primary:hover:not\(:disabled\)\s*\{[^}]*background:\s*(#[0-9a-f]{6});[^}]*color:\s*(#[0-9a-f]{6})/i.exec(
      css
    );
    expect(hover).not.toBeNull();
    expect(contrastRatio(hover![2]!, hover![1]!)).toBeGreaterThanOrEqual(4.5);
    // Resting primary (dark text on --accent)
    expect(contrastRatio('#041d15', cssToken(css, 'accent'))).toBeGreaterThanOrEqual(4.5);
    // .btn-danger-solid
    expect(contrastRatio('#ffffff', '#b91c1c')).toBeGreaterThanOrEqual(4.5);
  });
});

describe('tablist key navigation', () => {
  it('moves right/left with wrap-around', () => {
    expect(nextTabIndex(0, 4, 'ArrowRight')).toBe(1);
    expect(nextTabIndex(3, 4, 'ArrowRight')).toBe(0);
    expect(nextTabIndex(0, 4, 'ArrowLeft')).toBe(3);
    expect(nextTabIndex(2, 4, 'ArrowLeft')).toBe(1);
  });

  it('handles Home / End', () => {
    expect(nextTabIndex(2, 4, 'Home')).toBe(0);
    expect(nextTabIndex(1, 4, 'End')).toBe(3);
  });

  it('ignores other keys and empty lists, clamps bad indexes', () => {
    expect(nextTabIndex(1, 4, 'Enter')).toBeNull();
    expect(nextTabIndex(1, 4, 'ArrowDown')).toBeNull();
    expect(nextTabIndex(0, 0, 'ArrowRight')).toBeNull();
    expect(nextTabIndex(-1, 4, 'ArrowRight')).toBe(1);
    expect(nextTabIndex(9, 4, 'ArrowLeft')).toBe(2);
  });
});

describe('transcript window (U-11 / U-12)', () => {
  it('renders everything under the limit', () => {
    expect(transcriptWindow(10, false)).toEqual({ renderCount: 10, remaining: 0 });
    expect(transcriptWindow(TRANSCRIPT_RENDER_LIMIT, false)).toEqual({
      renderCount: TRANSCRIPT_RENDER_LIMIT,
      remaining: 0,
    });
  });

  it('caps at the limit and reports the remaining count', () => {
    expect(transcriptWindow(1450, false)).toEqual({ renderCount: 600, remaining: 850 });
    expect(transcriptWindow(601, false)).toEqual({ renderCount: 600, remaining: 1 });
    expect(transcriptWindow(25, false, 10)).toEqual({ renderCount: 10, remaining: 15 });
  });

  it('shows all once requested', () => {
    expect(transcriptWindow(1450, true)).toEqual({ renderCount: 1450, remaining: 0 });
  });

  it('handles zero / negative input', () => {
    expect(transcriptWindow(0, false)).toEqual({ renderCount: 0, remaining: 0 });
    expect(transcriptWindow(-5, false)).toEqual({ renderCount: 0, remaining: 0 });
  });

  it('says Loading while the fetch is pending, not unavailable', () => {
    expect(emptyTranscriptStatus('loading', undefined)).toBe('Loading transcript…');
    expect(emptyTranscriptStatus('loading', 'stale error')).toBe('Loading transcript…');
    expect(emptyTranscriptStatus('unavailable', undefined)).toBe('Transcript unavailable for this video.');
    expect(emptyTranscriptStatus('error', 'Captions disabled')).toBe('Captions disabled');
  });
});

describe('analyze button state (U-2)', () => {
  const base = { apiProvider: 'openrouter' as const, apiKey: '', providerKeys: {}, customBaseUrl: '' };

  it('routes to setup when the selected provider has no key', () => {
    expect(analyzeButtonState(base, false)).toEqual({ mode: 'setup', label: 'Set up AI →', disabled: false });
    expect(analyzeButtonState({ ...base, apiKey: '   ' }, false).mode).toBe('setup');
    // A key for a different provider does not count.
    expect(
      analyzeButtonState({ ...base, apiProvider: 'gemini', providerKeys: { openrouter: 'sk-or-1' } }, false).mode
    ).toBe('setup');
  });

  it('is ready with a key (providerKeys or legacy apiKey)', () => {
    expect(analyzeButtonState({ ...base, apiKey: 'sk-or-v1-x' }, false)).toEqual({
      mode: 'ready',
      label: 'Analyze',
      disabled: false,
    });
    expect(analyzeButtonState({ ...base, providerKeys: { openrouter: 'sk-or-v1-x' } }, false).mode).toBe('ready');
  });

  it('custom provider needs no key and falls back to the default local URL', () => {
    expect(isAiEngineConfigured({ ...base, apiProvider: 'custom', customBaseUrl: 'http://localhost:11434/v1' })).toBe(true);
    expect(isAiEngineConfigured({ ...base, apiProvider: 'custom', customBaseUrl: '' })).toBe(true);
  });

  it('analyzing wins over everything and disables the button', () => {
    expect(analyzeButtonState(base, true)).toEqual({ mode: 'analyzing', label: 'Analyzing...', disabled: true });
  });

  it('rewrites the lowercase provider id in the background error (U-22)', () => {
    const labels = { openrouter: 'OpenRouter', anthropic: 'Claude' };
    const out = friendlyAiError(
      'No API key configured for openrouter. Add one in Settings or use Subscription mode.',
      labels
    );
    expect(out).toBe('No OpenRouter API key yet. Add one in Settings → AI engine.');
    expect(out).not.toContain('openrouter');
    expect(friendlyAiError('No API key configured for anthropic.', labels)).toContain('Claude');
    expect(friendlyAiError('HTTP 500', labels)).toBe('HTTP 500');
  });
});

describe('origin pattern for permission requests (S-8)', () => {
  it('grants direct provider access without installing chat site access or scripts', () => {
    const manifest = JSON.parse(manifestText);
    expect(manifest.permissions).not.toContain('scripting');
    expect(manifest.optional_permissions).toContain('scripting');
    for (const host of WEB_TAB_ACCESS.origins) {
      expect(manifest.host_permissions).not.toContain(host);
      expect(manifest.optional_host_permissions).toContain(host);
    }
    for (const script of manifest.content_scripts) {
      expect(script.matches).toEqual(['https://www.youtube.com/*']);
      expect(script.js).not.toContain('content-ai-bridge.js');
    }
    for (const host of ['openrouter.ai', 'api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com', 'api.deepseek.com']) {
      expect(manifest.host_permissions).toContain(`https://${host}/*`);
    }
  });

  it('uses the exact https host and drops path/query/port', () => {
    expect(originPatternForUrl('https://chaptermind-rag.me.workers.dev')).toBe('https://chaptermind-rag.me.workers.dev/*');
    expect(originPatternForUrl('  https://rag.example.com:8443/api/v1?x=1  ')).toBe('https://rag.example.com/*');
  });

  it('allows http only for loopback hosts listed in optional_host_permissions', () => {
    expect(originPatternForUrl('http://localhost:11434/v1')).toBe('http://localhost/*');
    expect(originPatternForUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1/*');
    expect(originPatternForUrl('http://example.com')).toBeNull();
    expect(originPatternForUrl('http://192.168.1.4:11434')).toBeNull();
  });

  it('rejects invalid and non-web URLs', () => {
    expect(originPatternForUrl('')).toBeNull();
    expect(originPatternForUrl('not a url')).toBeNull();
    expect(originPatternForUrl('ftp://host/x')).toBeNull();
    expect(originPatternForUrl('javascript:alert(1)')).toBeNull();
  });

  it('every pattern it can return is covered by manifest optional_host_permissions', () => {
    const manifest = JSON.parse(manifestText) as { optional_host_permissions: string[]; host_permissions: string[]; permissions: string[] };
    const optional = manifest.optional_host_permissions;
    expect(optional).toEqual(expect.arrayContaining(['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*']));
    expect(manifest.host_permissions).not.toContain('https://*.workers.dev/*');
    expect(manifest.host_permissions).not.toContain('http://localhost/*');
    expect(manifest.permissions).not.toContain('tabs');
  });
});

describe('glyph-only accessible-name detection (U-6)', () => {
  it('flags symbol-only labels', () => {
    for (const t of ['✕', '★', '⊘', '↩', '⏭', '🗑', '↻', '×', '+', '📌', '◀', '  ']) {
      expect(isGlyphOnlyLabel(t)).toBe(true);
    }
  });

  it('does not flag labels with words or numbers', () => {
    for (const t of ['Pin', '↩ Restore', '1x', '🗑 Trash (0)', 'Skip', '.md']) {
      expect(isGlyphOnlyLabel(t)).toBe(false);
    }
  });
});

describe('confirm dialog focus trap (review fix 8)', () => {
  it('maps Esc to cancel and Tab / Shift+Tab to the cycle; other keys pass through', () => {
    expect(confirmDialogKeyAction('Escape', false)).toBe('cancel');
    expect(confirmDialogKeyAction('Tab', false)).toBe('next');
    expect(confirmDialogKeyAction('Tab', true)).toBe('prev');
    expect(confirmDialogKeyAction('Enter', false)).toBe('none');
  });

  it('cycles inside the dialog, also when focus is on the dialog itself (index -1)', () => {
    expect(nextTrapIndex(0, 3, 'next')).toBe(1);
    expect(nextTrapIndex(2, 3, 'next')).toBe(0);
    expect(nextTrapIndex(0, 3, 'prev')).toBe(2);
    expect(nextTrapIndex(-1, 3, 'next')).toBe(0);
    expect(nextTrapIndex(-1, 3, 'prev')).toBe(2);
  });

  it('the dialog is focusable, listens at document level and makes the panel inert while open', () => {
    const main = readText('../src/sidepanel/components/confirm-dialog.ts');
    const fn = main.slice(main.indexOf('function confirmDialog('), main.indexOf('class PanelWaitTimeout'));
    expect(fn).toContain('dialog.tabIndex = -1');
    expect(fn).toContain("document.addEventListener('keydown', onKeydown, true)");
    expect(fn).toContain("document.removeEventListener('keydown', onKeydown, true)");
    expect(fn).toContain('restoreBackground = setBackgroundInert(backdrop)');
    expect(fn).not.toContain("dialog.addEventListener('keydown'");
    expect(main).toMatch(/function setBackgroundInert[\s\S]*?el\.inert = true[\s\S]*?el\.inert = false/);
  });
});

describe('stickyScrollMargin (e2e: Library panels opened from Organize hid under the sticky toolbar)', () => {
  it('clears the sticky bar plus a gap', () => {
    expect(stickyScrollMargin(181.4)).toBe(190);
    expect(stickyScrollMargin(100, 0)).toBe(100);
  });
  it('is 0 for a missing or off-screen bar', () => {
    expect(stickyScrollMargin(0)).toBe(0);
    expect(stickyScrollMargin(-20)).toBe(0);
    expect(stickyScrollMargin(Number.NaN)).toBe(0);
  });
  it('the Library opens its panels through it', () => {
    const lib = readFileSync(new URL('../src/sidepanel/tabs/library.ts', import.meta.url), 'utf8') as string;
    expect(lib).toMatch(/function revealInLibrary[\s\S]*?stickyScrollMargin\(bar\.getBoundingClientRect\(\)\.bottom\)/);
    // The only plain scrollIntoView left is the one inside revealInLibrary.
    expect(lib.match(/\.scrollIntoView\(/g)).toHaveLength(1);
  });
});
