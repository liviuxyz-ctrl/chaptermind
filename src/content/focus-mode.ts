/**
 * Work / Learning Focus Mode DOM controller on YouTube pages.
 * Opt-in (default 'off'): when off, leaves YouTube completely untouched and restores any hidden cards.
 * In 'soft' mode dims blocked recommendations; in 'strict' mode collapses them behind a 1-click Peek bar.
 */

import { evaluateFeedCardForFocus } from '../shared/focus-filter';
import { cloneDefaultSpaces, type Space } from '../shared/spaces';
import { IS_HEADLESS_TAB, settings } from './state';
import { sendRuntimeMessage } from './runtime';

const CARD_SELECTOR = [
  'ytd-rich-item-renderer',
  'ytd-compact-video-renderer',
  'ytd-video-renderer',
  'ytd-grid-video-renderer',
].join(', ');

const SHORTS_SELECTOR = 'ytd-reel-shelf-renderer, ytd-rich-shelf-renderer[is-shorts]';

let cachedActiveSpace: Space = cloneDefaultSpaces()[0]!;
let spaceLoadedAt = 0;
let scanTimer: number | null = null;

export async function refreshActiveSpaceForFocus(force = false): Promise<Space> {
  if (!force && Date.now() - spaceLoadedAt < 15_000) return cachedActiveSpace;
  try {
    const res = await sendRuntimeMessage<{ spaces?: Space[]; activeSpaceId?: string }>({ type: 'SPACES_GET' });
    if (Array.isArray(res.spaces) && res.spaces.length > 0) {
      cachedActiveSpace = res.spaces.find((s) => s.id === res.activeSpaceId) ?? res.spaces[0]!;
      spaceLoadedAt = Date.now();
    }
  } catch {
    // keep cached space
  }
  return cachedActiveSpace;
}

function ensureFocusStyles() {
  if (document.getElementById('cm-focus-mode-style')) return;
  const style = document.createElement('style');
  style.id = 'cm-focus-mode-style';
  style.textContent = `
    .cm-focus-dim {
      opacity: 0.22 !important;
      filter: grayscale(0.6);
      transition: opacity 0.15s ease;
    }
    .cm-focus-dim:hover {
      opacity: 0.85 !important;
      filter: none;
    }
    .cm-focus-hidden > *:not(.cm-focus-peek-bar) {
      display: none !important;
    }
    .cm-focus-peek-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 11px;
      margin: 4px 0;
      border-radius: 8px;
      border: 1px dashed rgba(148, 163, 184, 0.35);
      background: rgba(15, 23, 42, 0.45);
      color: #94a3b8;
      font-family: system-ui, -apple-system, sans-serif;
      font-size: 11.5px;
    }
    .cm-focus-peek-btn {
      padding: 2px 8px;
      border-radius: 6px;
      border: 1px solid rgba(148, 163, 184, 0.4);
      background: transparent;
      color: #e2e8f0;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .cm-focus-peek-btn:hover {
      background: rgba(255, 255, 255, 0.08);
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function restoreCard(el: HTMLElement) {
  el.classList.remove('cm-focus-dim', 'cm-focus-hidden');
  delete el.dataset.cmFocusState;
  el.querySelector(':scope > .cm-focus-peek-bar')?.remove();
}

export function clearFocusModeFromPage() {
  document.querySelectorAll<HTMLElement>('.cm-focus-dim, .cm-focus-hidden').forEach(restoreCard);
  document.querySelectorAll('.cm-focus-peek-bar').forEach((n) => n.remove());
  document.getElementById('cm-focus-mode-style')?.remove();
}

function extractCardText(card: HTMLElement): { title: string; channel: string } {
  const titleEl = card.querySelector<HTMLElement>('#video-title, a#video-title-link, span#video-title, h3');
  const chEl = card.querySelector<HTMLElement>('#channel-name, ytd-channel-name, .ytd-channel-name');
  return {
    title: (titleEl?.textContent ?? titleEl?.getAttribute('title') ?? '').trim(),
    channel: (chEl?.textContent ?? '').trim(),
  };
}

function applyDecision(el: HTMLElement, action: 'show' | 'dim' | 'hide', reason: string) {
  if (el.dataset.cmFocusPeeked === '1') {
    restoreCard(el);
    return;
  }
  if (action === 'show') {
    restoreCard(el);
    return;
  }
  if (action === 'dim') {
    el.classList.remove('cm-focus-hidden');
    el.querySelector(':scope > .cm-focus-peek-bar')?.remove();
    el.classList.add('cm-focus-dim');
    el.dataset.cmFocusState = 'dim';
    return;
  }
  // strict hide with 1-click Peek
  el.classList.remove('cm-focus-dim');
  el.classList.add('cm-focus-hidden');
  el.dataset.cmFocusState = 'hide';
  if (!el.querySelector(':scope > .cm-focus-peek-bar')) {
    const bar = document.createElement('div');
    bar.className = 'cm-focus-peek-bar';
    const label = document.createElement('span');
    label.textContent = `Hidden by Work Mode (${reason || 'Off-topic'})`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-focus-peek-btn';
    btn.textContent = 'Peek';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.dataset.cmFocusPeeked = '1';
      restoreCard(el);
    });
    bar.append(label, btn);
    el.prepend(bar);
  }
}

export function applyFocusModeToPage() {
  if (IS_HEADLESS_TAB) return;
  const mode = settings.workFocusMode ?? 'off';
  if (mode === 'off') {
    clearFocusModeFromPage();
    return;
  }
  ensureFocusStyles();
  const hideShorts = settings.focusHideShorts !== false;

  document.querySelectorAll<HTMLElement>(SHORTS_SELECTOR).forEach((shelf) => {
    const d = evaluateFeedCardForFocus({ title: 'Shorts', isShort: true }, cachedActiveSpace, mode, hideShorts);
    applyDecision(shelf, d.action, d.reason);
  });

  document.querySelectorAll<HTMLElement>(CARD_SELECTOR).forEach((card) => {
    const { title, channel } = extractCardText(card);
    if (!title) return;
    const isShort = Boolean(card.querySelector('a[href*="/shorts/"]'));
    const d = evaluateFeedCardForFocus({ title, channel, isShort }, cachedActiveSpace, mode, hideShorts);
    applyDecision(card, d.action, d.reason);
  });
}

export function scheduleFocusModeScan() {
  if (IS_HEADLESS_TAB || (settings.workFocusMode ?? 'off') === 'off') return;
  if (scanTimer !== null) return;
  scanTimer = window.setTimeout(() => {
    scanTimer = null;
    applyFocusModeToPage();
  }, 350);
}
