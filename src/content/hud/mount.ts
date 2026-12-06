import { resolveYouTubeTheme } from '../strip-ui';
import { settings } from '../state';

let hudHost: HTMLElement | null = null;
export let hudShadow: ShadowRoot | null = null;

export function ensureHudMounted(): ShadowRoot | null {
  if (!settings.inPageHudEnabled) {
    hudHost?.remove();
    hudHost = null;
    hudShadow = null;
    return null;
  }

  // Mount inside #below (above ytd-watch-metadata) so we share #below's stacking
  // context and never get covered by YouTube's #cinematics ambient-mode overlay.
  const below = document.querySelector('#below');
  const metadata =
    below?.querySelector('ytd-watch-metadata') ??
    document.querySelector('ytd-watch-metadata') ??
    document.querySelector('#primary-inner #info');

  const parent = below ?? metadata?.parentElement ?? null;
  if (!parent) return null;

  if (!hudHost || !document.contains(hudHost) || hudHost.parentElement !== parent) {
    if (!hudHost) {
      hudHost = document.createElement('div');
      hudHost.id = 'chaptermind-inpage-host';
      hudShadow = hudHost.attachShadow({ mode: 'open' });
    }
    Object.assign(hudHost.style, {
      display: 'block',
      position: 'relative',
      zIndex: '25',
      margin: '10px 0 6px 0',
      opacity: '1',
      visibility: 'visible',
      isolation: 'isolate',
    });
    if (metadata && metadata.parentElement === parent) {
      parent.insertBefore(hudHost, metadata);
    } else {
      parent.prepend(hudHost);
    }
  }
  syncStripTheme();
  return hudShadow;
}

export function syncStripTheme() {
  if (hudHost) hudHost.dataset.theme = resolveYouTubeTheme(document.documentElement);
}
