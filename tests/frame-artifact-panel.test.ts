/**
 * Snap frame (v0.4 Phase 5, preview) panel wiring: the setting (off by default, save on change, in
 * the search-index section), the hidden More item, strings and the friendly "not set up" error.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { exportNonSensitiveSettings, filterKnownSettings } from '../src/shared/settings-export';
import { friendlyError } from '../src/sidepanel/friendly-error';
import { ICON_NAMES } from '../src/sidepanel/icons';
import { S } from '../src/sidepanel/strings';
import { FRAME_MESSAGES } from '../src/background/handlers/frame-artifact';

// @types/node is not installed (tsconfig types: ["chrome"]); vitest runs in Node.
// @ts-ignore
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../src/sidepanel/sidepanel.html', import.meta.url), 'utf8') as string;
const section = (id: string) => {
  const start = html.indexOf(`id="${id}"`);
  return html.slice(start, html.indexOf('</details>', start));
};

describe('frameArtifactsEnabled setting', () => {
  it('is off by default and travels with settings export / import', () => {
    expect(DEFAULT_SETTINGS.frameArtifactsEnabled).toBe(false);
    expect(exportNonSensitiveSettings({ ...DEFAULT_SETTINGS, frameArtifactsEnabled: true })).toMatchObject({ frameArtifactsEnabled: true });
    expect(filterKnownSettings({ frameArtifactsEnabled: true })).toEqual({ frameArtifactsEnabled: true });
  });

  it('is a save-on-change switch in the search-index section with one plain sentence on what is sent', () => {
    const search = section('rag-settings-card');
    expect(search).toContain('id="set-frame-artifacts" data-autosave="frameArtifactsEnabled"');
    expect(search).toMatch(/current video frame is sent to your own Worker and its vision model/);
  });
});

describe('Now tab: More, Snap frame', () => {
  it('the menu item starts hidden and uses a known icon', () => {
    const item = /<button[^>]*id="snap-frame-menu-item"[^>]*>/.exec(html)?.[0] ?? '';
    expect(item).toMatch(/\shidden>/);
    expect(item).toContain('role="menuitem"');
    const menu = html.slice(html.indexOf('id="now-more-menu"'), html.indexOf('id="analyze-engine-hint"'));
    expect(menu).toContain('id="snap-frame-menu-item"');
    expect(ICON_NAMES).toContain('camera');
  });

  it('"Paste frame image…" sits next to Snap frame and starts hidden too', () => {
    const item = /<button[^>]*id="paste-frame-menu-item"[^>]*>/.exec(html)?.[0] ?? '';
    expect(item).toMatch(/\shidden>/);
    expect(item).toContain('role="menuitem"');
    expect(html.indexOf('id="paste-frame-menu-item"')).toBeGreaterThan(html.indexOf('id="snap-frame-menu-item"'));
    expect(ICON_NAMES).toContain('paste');
  });

  it('has a result slot that announces updates', () => {
    expect(html).toMatch(/<div id="frame-artifact-box" class="frame-artifact-box hidden" aria-live="polite"><\/div>/);
  });

  it('strings name every kind and read plainly', () => {
    for (const k of ['code', 'table', 'diagram', 'slide', 'other']) expect(S.frameKind[k]).toBeTruthy();
    expect(S.frameHeading('1:15')).toBe('Frame at 1:15');
    expect(S.frameRemove('1:15')).toBe('Remove the frame at 1:15');
  });
});

describe('friendly errors', () => {
  it('"needs the search index" offers the search-index settings', () => {
    for (const msg of [S.frameNeedsIndex, FRAME_MESSAGES.notConfigured]) {
      const fe = friendlyError(new Error(msg));
      expect(fe.kind).toBe('search-not-set-up');
      expect(fe.action).toBe('open-search-settings');
    }
  });

  it('a missing host permission offers Grant access', () => {
    const fe = friendlyError(new Error('ChapterMind needs permission for https://x.workers.dev — open Settings → Search index and click Save.'));
    expect(fe.action).toBe('grant-access');
  });
});
