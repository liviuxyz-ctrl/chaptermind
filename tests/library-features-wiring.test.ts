/**
 * Library wiring for F3 weekly digest and F5 clip collections, plus the two Settings switches
 * (analyzeSavesByDefault, watchlistBadges): pure helpers, the static markup hooks, settings
 * export / import coverage and the CSS tokens features-library.css relies on.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  addToCollectionEntries,
  clipInputFromTakeaway,
  collectionHasClip,
  createRenderGate,
} from '../src/sidepanel/components/clip-collections';
import { DIGEST_PRESET_OPTIONS } from '../src/sidepanel/components/digest-view';
import type { ClipCollection } from '../src/shared/clip-collections';
import { validateClipItem } from '../src/shared/clip-collections';
import { exportNonSensitiveSettings, filterKnownSettings } from '../src/shared/settings-export';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { S } from '../src/sidepanel/strings';
// @types/node is not installed (tsconfig types: ["chrome"]); vitest runs in Node.
// @ts-ignore
import { readFileSync } from 'node:fs';

const readText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8') as string;
const html = readText('../src/sidepanel/sidepanel.html');
const panelCss = readText('../src/sidepanel/sidepanel.css');
const featuresCss = readText('../src/sidepanel/features-library.css');

const coll = (id: string, name: string, items: Array<{ videoId: string; startSec: number }>): ClipCollection => ({
  id,
  name,
  createdAt: 1,
  updatedAt: 1,
  items: items.map((i, n) => ({ id: `${id}-${n}`, ...i })),
});

describe('clipInputFromTakeaway', () => {
  it('turns a key takeaway into a valid clip with the text as its note', () => {
    const clip = clipInputFromTakeaway('abcDEF12345', { text: '  Use   small evals ', timestampSec: 65.7 });
    expect(clip).toEqual({ videoId: 'abcDEF12345', startSec: 65, clipId: 'takeaway-65', note: 'Use small evals' });
    expect(validateClipItem(clip).ok).toBe(true);
  });

  it('clamps bad times and drops an empty note', () => {
    expect(clipInputFromTakeaway('v1', { text: '   ', timestampSec: -3 })).toEqual({
      videoId: 'v1',
      startSec: 0,
      clipId: 'takeaway-0',
    });
    expect(clipInputFromTakeaway('v1', { text: 'x', timestampSec: Number.NaN }).startSec).toBe(0);
  });

  it('keeps long notes within the stored limit', () => {
    const clip = clipInputFromTakeaway('v1', { text: 'a'.repeat(900), timestampSec: 1 });
    expect(clip.note!.length).toBe(500);
    expect(validateClipItem(clip).ok).toBe(true);
  });
});

describe('add-to-collection menu entries', () => {
  const clip = { videoId: 'v1', startSec: 30 };
  const a = coll('a', 'Study list', [{ videoId: 'v1', startSec: 30 }]);
  const b = coll('b', 'Agents', [{ videoId: 'v2', startSec: 30 }, { videoId: 'v1', startSec: 31 }]);

  it('collectionHasClip matches video and start time', () => {
    expect(collectionHasClip(a, clip)).toBe(true);
    expect(collectionHasClip(b, clip)).toBe(false);
  });

  it('with no collections only offers "New collection…"', () => {
    const create = vi.fn();
    const entries = addToCollectionEntries([], clip, { add: vi.fn(), create });
    expect(entries).toHaveLength(1);
    const only = entries[0] as { label: string; onSelect: () => void };
    expect(only.label).toBe(S.addToCollectionNew);
    only.onSelect();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('lists each collection; one that already holds the clip is disabled and says Added', () => {
    const add = vi.fn();
    const entries = addToCollectionEntries([a, b], clip, { add, create: vi.fn() });
    expect(entries[0]).toEqual({ group: S.addToCollection });
    const items = entries.filter((e): e is Extract<typeof e, { label: string }> => 'label' in e);
    expect(items.map((e) => e.label)).toEqual(['Study list', 'Agents', S.addToCollectionNew]);
    expect(items[0]).toMatchObject({ disabled: true, hint: S.alreadyInCollection, icon: 'check' });
    expect(items[1]).toMatchObject({ disabled: false, hint: '2', icon: 'clip' });
    items[1]!.onSelect();
    expect(add).toHaveBeenCalledWith(b);
    expect(entries.some((e) => 'separator' in e)).toBe(true);
  });
});

describe('createRenderGate (an update while an editor is open waits for the editor)', () => {
  it('renders at once when not held', () => {
    const render = vi.fn();
    const gate = createRenderGate(render);
    gate.request();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('defers while held and renders once on release', () => {
    const render = vi.fn();
    const gate = createRenderGate(render);
    gate.hold();
    gate.request();
    gate.request();
    expect(render).not.toHaveBeenCalled();
    expect(gate.isPending()).toBe(true);
    gate.release();
    expect(render).toHaveBeenCalledTimes(1);
    expect(gate.isHeld()).toBe(false);
    expect(gate.isPending()).toBe(false);
  });

  it('release without a pending update does not render unless forced', () => {
    const render = vi.fn();
    const gate = createRenderGate(render);
    gate.hold();
    gate.release();
    expect(render).not.toHaveBeenCalled();
    gate.hold();
    gate.release(true);
    expect(render).toHaveBeenCalledTimes(1);
  });
});

describe('digest presets', () => {
  it('labels come from the strings module', () => {
    expect(DIGEST_PRESET_OPTIONS.map((o) => o.label)).toEqual(['This week', 'Last week', 'Last 30 days']);
  });
});

describe('Library markup hooks', () => {
  it('Organize menu opens the digest and collections panels', () => {
    const start = html.indexOf('id="lib-organize-menu"');
    const organize = html.slice(start, html.indexOf('</span>\n', start));
    expect(organize).toContain('id="digest-open-btn"');
    expect(organize).toContain('id="collections-open-btn"');
  });

  it('each panel is a hidden lib-panel with a heading, a named close button and a mount point', () => {
    for (const [panel, title, close, mount] of [
      ['digest-panel', 'digest-title', 'digest-close-btn', 'digest-mount'],
      ['collections-panel', 'collections-title', 'collections-close-btn', 'collections-mount'],
    ] as const) {
      expect(html).toContain(`<section id="${panel}" class="lib-panel hidden" aria-labelledby="${title}">`);
      expect(html).toContain(`id="${title}"`);
      expect(html).toMatch(new RegExp(`id="${close}"[^>]*aria-label="[^"]+"`));
      expect(html).toContain(`<div id="${mount}"></div>`);
    }
  });
});

describe('Settings switches', () => {
  it('both save on change and sit in the fitting sections', () => {
    const section = (id: string) => {
      const start = html.indexOf(`id="${id}"`);
      return html.slice(start, html.indexOf('</details>', start));
    };
    expect(section('library-sync-card')).toContain('id="set-analyze-saves" data-autosave="analyzeSavesByDefault"');
    expect(section('library-sync-card')).toContain('Save to Library when I analyze');
    expect(section('interests-card')).toContain('id="set-watchlist-badges" data-autosave="watchlistBadges"');
    expect(section('interests-card')).toContain('Topic badges on YouTube thumbnails');
  });

  it('default on', () => {
    expect(DEFAULT_SETTINGS.analyzeSavesByDefault).toBe(true);
    expect(DEFAULT_SETTINGS.watchlistBadges).toBe(true);
  });

  it('settings export carries both keys and import keeps them', () => {
    const exported = exportNonSensitiveSettings({ ...DEFAULT_SETTINGS, analyzeSavesByDefault: false, watchlistBadges: false });
    expect(exported).toMatchObject({ analyzeSavesByDefault: false, watchlistBadges: false });
    expect(filterKnownSettings({ analyzeSavesByDefault: false, watchlistBadges: false })).toEqual({
      analyzeSavesByDefault: false,
      watchlistBadges: false,
    });
  });
});

describe('features-library.css', () => {
  const block = (selector: string) => {
    const start = panelCss.indexOf(`${selector} {`);
    return panelCss.slice(start, panelCss.indexOf('\n}', start));
  };
  const defined = (b: string) => new Set([...b.matchAll(/--([a-z0-9-]+):/g)].map((m) => m[1]!));
  const dark = defined(block(':root'));
  const light = defined(block(":root[data-theme='light']"));
  const used = [...new Set([...featuresCss.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]!))];

  it('uses only tokens defined in sidepanel.css (colours in both themes)', () => {
    expect(used.length).toBeGreaterThan(5);
    expect(used.filter((t) => !dark.has(t))).toEqual([]);
    const colourTokens = used.filter((t) => !/^(sp|r|fs|h)-/.test(t));
    expect(colourTokens.filter((t) => !light.has(t))).toEqual([]);
  });

  it('has no hard-coded colours or fallbacks and keeps radii on the scale', () => {
    expect(featuresCss).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    expect(featuresCss).not.toMatch(/var\(--[a-z0-9-]+,/);
    const radii = [...featuresCss.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    expect(radii.filter((r) => !/^var\(--r-(sm|md|lg|pill)\)$/.test(r))).toEqual([]);
  });
});
