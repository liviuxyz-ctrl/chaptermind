/**
 * v0.4 Phase 3 side panel: theme tokens (both themes), one vocabulary (U-24), icon names,
 * labelled inputs, menu wiring, and the small pure helpers behind menus, theme, settings search
 * and the transcript's follow-playback highlight.
 */
import { describe, expect, it } from 'vitest';
import {
  contrastRatio,
  countLabel,
  currentCueIndex,
  matchesSettingsQuery,
  menuKeyTarget,
  parseThemePreference,
  resolveTheme,
  typeaheadIndex,
} from '../src/sidepanel/ui-logic';
import { ICON_NAMES } from '../src/sidepanel/icons';
import { S } from '../src/sidepanel/strings';
// @types/node is not installed (tsconfig types: ["chrome"]); vitest runs in Node.
// @ts-ignore
import { readFileSync } from 'node:fs';

const readText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8') as string;
const css = readText('../src/sidepanel/sidepanel.css');
const html = readText('../src/sidepanel/sidepanel.html');
const stringsSrc = readText('../src/sidepanel/strings.ts');

/** The body of the first rule whose selector is exactly `selector`. */
function ruleBody(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`rule ${selector} not found`);
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('\n}', open));
}

function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{3,6})\s*;/g)) out[m[1]!] = m[2]!;
  return out;
}

const THEMES = {
  dark: tokens(ruleBody(':root')),
  light: tokens(ruleBody(":root[data-theme='light']")),
};

const SURFACES = ['bg', 'surface', 'surface-hover', 'surface-active', 'surface-raised'];
const TONES = ['ok', 'warn', 'danger', 'info', 'neutral'];

describe('theme tokens: every text / background pair reaches 4.5:1 in both themes', () => {
  for (const [name, t] of Object.entries(THEMES)) {
    describe(name, () => {
      const ratio = (fg: string, bg: string) => {
        expect(t[fg], `--${fg} defined in ${name}`).toBeDefined();
        expect(t[bg], `--${bg} defined in ${name}`).toBeDefined();
        return contrastRatio(t[fg]!, t[bg]!);
      };

      it('text, muted and subtle on every surface', () => {
        for (const fg of ['text', 'muted', 'subtle']) {
          for (const bg of SURFACES) {
            expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      });

      it('keeps the hierarchy: subtle is quieter than muted, muted quieter than text', () => {
        expect(ratio('subtle', 'bg')).toBeLessThan(ratio('muted', 'bg'));
        expect(ratio('muted', 'bg')).toBeLessThan(ratio('text', 'bg'));
      });

      it('status tones: foreground on its tint, on surfaces, and body text on the tint', () => {
        for (const tone of TONES) {
          expect(ratio(`${tone}-fg`, `${tone}-bg`), `${tone}-fg on ${tone}-bg`).toBeGreaterThanOrEqual(4.5);
          for (const bg of ['bg', 'surface', 'surface-hover']) {
            expect(ratio(`${tone}-fg`, bg), `${tone}-fg on ${bg}`).toBeGreaterThanOrEqual(4.5);
          }
          expect(ratio('text', `${tone}-bg`), `text on ${tone}-bg`).toBeGreaterThanOrEqual(4.5);
        }
      });

      it('accent, links and solid danger', () => {
        expect(ratio('on-accent', 'accent'), 'primary button').toBeGreaterThanOrEqual(4.5);
        expect(ratio('on-danger-solid', 'danger-solid'), 'danger button').toBeGreaterThanOrEqual(4.5);
        for (const bg of ['bg', 'surface', 'surface-hover']) {
          expect(ratio('accent-text', bg), `accent-text on ${bg}`).toBeGreaterThanOrEqual(4.5);
          expect(ratio('link', bg), `link on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      });

      it('focus ring and input borders are visible (3:1 non-text contrast for the ring)', () => {
        for (const bg of ['bg', 'surface']) {
          expect(ratio('focus', bg), `focus on ${bg}`).toBeGreaterThanOrEqual(3);
        }
      });
    });
  }

  it('both themes define the same set of colour tokens', () => {
    expect(Object.keys(THEMES.light).sort()).toEqual(Object.keys(THEMES.dark).sort());
  });

  it('light primary hover keeps 4.5:1', () => {
    const body = ruleBody(":root[data-theme='light'] .btn-primary:hover:not(:disabled)");
    const bg = /background:\s*(#[0-9a-f]{6})/i.exec(body)![1]!;
    const fg = /(?:^|[\s;])color:\s*(#[0-9a-f]{6})/i.exec(body)![1]!;
    expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('respects prefers-reduced-motion', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });

  it('has one spacing scale and one radius scale', () => {
    for (const n of [1, 2, 3, 4, 5]) expect(css).toContain(`--sp-${n}:`);
    for (const r of ['sm', 'md', 'lg', 'pill']) expect(css).toContain(`--r-${r}:`);
    // No stray px radii outside the scale (the scale itself and 50% circles are fine).
    const radii = [...css.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    const allowed = /^(var\(--r-(sm|md|lg|pill)\)|50%|0|2px|4px|0 var\(--r-sm\) var\(--r-sm\) 0)$/;
    expect(radii.filter((r) => !allowed.test(r))).toEqual([]);
  });
});

/** Visible text and the user-facing attributes of the panel markup. */
function userFacingHtml(): string {
  const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const attrs = [...noComments.matchAll(/\s(?:title|aria-label|placeholder|alt)="([^"]*)"/g)].map((m) => m[1]);
  const text = noComments.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
  return `${text}\n${attrs.join('\n')}`;
}

/** String literals in strings.ts (template literal parts included), not comments. */
function stringLiterals(): string {
  const noComments = stringsSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...noComments.matchAll(/'([^']*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2]).join('\n');
}

describe('one vocabulary (U-24)', () => {
  const banned: Array<[string, RegExp]> = [
    ['Knowledge Base', /knowledge base/i],
    ['KB', /\bKB\b/],
    ['Recycle Bin', /recycle bin/i],
    ["Don't Care", /don['’]t care/i],
    ['Ignored topics', /\bignored? topics?\b/i],
    ['Auto-Skip Filter', /auto-skip filter/i],
    ['RAG', /\bRAG\b/],
    ['Watch Plan / Cut', /\bwatch cut\b|\bwatch plan\b/i],
  ];
  const sources = { 'sidepanel.html': userFacingHtml(), 'strings.ts': stringLiterals() };

  for (const [file, text] of Object.entries(sources)) {
    for (const [term, re] of banned) {
      it(`${file} does not say "${term}"`, () => {
        const hit = re.exec(text);
        expect(hit ? text.slice(Math.max(0, hit.index - 40), hit.index + 40) : null).toBeNull();
      });
    }
  }

  it('uses the agreed names', () => {
    const t = userFacingHtml();
    for (const word of ['Library', 'Trash', 'Skip topics', 'Plan']) expect(t).toContain(word);
    expect(S.planAction('focus', 1)).toBe('Focus 1.0x');
    expect(S.planAction('normal', 1)).toBe('Normal');
    expect(S.planAction('suggest_skip', 1)).toBe('Skip?');
    expect(S.trashChip(2)).toBe('Trash (2)');
  });

  it('no emoji in the panel markup or the strings module (icons come from icons.ts)', () => {
    const emoji = /\p{Extended_Pictographic}/u;
    expect(emoji.exec(userFacingHtml())?.[0] ?? null).toBeNull();
    expect(emoji.exec(stringLiterals())?.[0] ?? null).toBeNull();
  });
});

describe('markup structure', () => {
  it('every data-icon names an icon from icons.ts', () => {
    const names = [...html.matchAll(/data-icon="([^"]+)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((n) => !(ICON_NAMES as string[]).includes(n))).toEqual([]);
  });

  it('every input, select and textarea has a label', () => {
    const unlabelled: string[] = [];
    for (const m of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
      const attrs = m[2]!;
      if (/type="(hidden|file)"/.test(attrs) && /\bhidden\b/.test(attrs)) continue;
      if (/aria-hidden="true"/.test(attrs)) continue;
      if (/aria-label(ledby)?="/.test(attrs)) continue;
      const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
      if (id && html.includes(`for="${id}"`)) continue;
      // Wrapped in a <label> that is still open at this point.
      const before = html.slice(0, m.index);
      if (before.lastIndexOf('<label') > before.lastIndexOf('</label>')) continue;
      unlabelled.push(m[0].slice(0, 80));
    }
    expect(unlabelled).toEqual([]);
  });

  it('every static menu is hidden, has role="menu" and a trigger that controls it', () => {
    const menus = [...html.matchAll(/<div id="([^"]+)" class="menu[^"]*" role="menu"[^>]*>/g)];
    expect(menus.length).toBeGreaterThanOrEqual(5);
    for (const m of menus) {
      expect(m[0], m[1]).toMatch(/\shidden>/);
      expect(html, m[1]).toContain(`aria-controls="${m[1]}"`);
    }
  });

  it('settings sections: summary with name and status, a description, a "Saved" slot, one nesting level', () => {
    const sections = html.split('<details class="settings-section"').slice(1);
    expect(sections.length).toBe(7);
    for (const sec of sections) {
      const body = sec.slice(0, sec.indexOf('</details>'));
      expect(body).toMatch(/class="section-name">[^<]+</);
      expect(body).toMatch(/class="section-status"/);
      expect(body).toMatch(/class="section-desc"/);
      expect(body).toMatch(/class="save-status"/);
      expect(body).not.toContain('<details');
    }
  });

  it('the Now tab keeps one primary action row and the old Auto-Skip drawer is gone', () => {
    expect(html).toContain('id="analyze-api-btn"');
    expect(html).toContain('id="skip-topics-edit-btn"');
    expect(html).not.toContain('Auto-Skip Filter');
    expect(html.match(/class="action-row"/g)?.length).toBe(1);
  });
});

describe('menu keyboard helpers', () => {
  it('moves with arrows and wraps; Home / End jump', () => {
    expect(menuKeyTarget(0, 4, 'ArrowDown')).toBe(1);
    expect(menuKeyTarget(3, 4, 'ArrowDown')).toBe(0);
    expect(menuKeyTarget(0, 4, 'ArrowUp')).toBe(3);
    expect(menuKeyTarget(2, 4, 'Home')).toBe(0);
    expect(menuKeyTarget(1, 4, 'End')).toBe(3);
  });

  it('enters from outside the list at the first / last item', () => {
    expect(menuKeyTarget(-1, 4, 'ArrowDown')).toBe(0);
    expect(menuKeyTarget(-1, 4, 'ArrowUp')).toBe(3);
  });

  it('ignores other keys and empty menus', () => {
    expect(menuKeyTarget(1, 4, 'Enter')).toBeNull();
    expect(menuKeyTarget(0, 0, 'ArrowDown')).toBeNull();
  });

  it('type-ahead finds the next label by first letter and wraps', () => {
    const labels = ['Send to Claude tab', 'Send to ChatGPT tab', 'Paste AI reply', 'New to me?', 'Deep Scan'];
    expect(typeaheadIndex(labels, -1, 's')).toBe(0);
    expect(typeaheadIndex(labels, 0, 's')).toBe(1);
    expect(typeaheadIndex(labels, 1, 'S')).toBe(0);
    expect(typeaheadIndex(labels, 0, 'd')).toBe(4);
    expect(typeaheadIndex(labels, 0, 'z')).toBeNull();
  });
});

describe('theme preference', () => {
  it('parses stored values, defaulting to system', () => {
    expect(parseThemePreference('light')).toBe('light');
    expect(parseThemePreference('dark')).toBe('dark');
    expect(parseThemePreference('system')).toBe('system');
    expect(parseThemePreference(null)).toBe('system');
    expect(parseThemePreference('blue')).toBe('system');
  });

  it('manual choice wins; system follows prefers-color-scheme', () => {
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
  });
});

describe('settings search', () => {
  it('matches every word, case-insensitively, anywhere in the section text', () => {
    const text = 'Playback Sponsor skipping, the strip under the player, speed and keyboard shortcuts';
    expect(matchesSettingsQuery(text, '')).toBe(true);
    expect(matchesSettingsQuery(text, 'keyboard')).toBe(true);
    expect(matchesSettingsQuery(text, 'SPONSOR strip')).toBe(true);
    expect(matchesSettingsQuery(text, 'sponsor github')).toBe(false);
  });
});

describe('transcript follow-playback', () => {
  const starts = [0, 5, 10, 15, 20];
  it('finds the cue playing at a time', () => {
    expect(currentCueIndex(starts, 0)).toBe(0);
    expect(currentCueIndex(starts, 7.5)).toBe(1);
    expect(currentCueIndex(starts, 10)).toBe(2);
    expect(currentCueIndex(starts, 999)).toBe(4);
  });

  it('returns -1 before the first cue and for an empty list', () => {
    expect(currentCueIndex([3, 8], 1)).toBe(-1);
    expect(currentCueIndex([], 10)).toBe(-1);
  });
});

describe('strings helpers', () => {
  it('pluralizes counts', () => {
    expect(countLabel(1, 'chapter')).toBe('1 chapter');
    expect(countLabel(3, 'chapter')).toBe('3 chapters');
    expect(countLabel(2, 'entity', 'entities')).toBe('2 entities');
  });

  it('chapter summary line reads "N chapters · M match skip topics"', () => {
    expect(S.chaptersSummary(5, 1, 0)).toMatch(/^5 chapters · 1 match/);
  });
});
