/**
 * Topic watchlist badges on YouTube thumbnail cards (F2). The thumbnail scanner (thumbnails.ts)
 * calls `attachWatchlistBadge(slot, videoId, title, channelName)` for each "+ CM" slot it creates;
 * this module batches WATCHLIST_SCORE requests (debounced, de-duplicated by videoId, cached for
 * the page) and appends a small badge into ChapterMind's own slot. YouTube's nodes are never
 * styled or modified.
 */
import type { RuntimeMessage } from '../../shared/types';
import { sendRuntimeMessage } from '../runtime';
import { IS_HEADLESS_TAB, settings } from '../state';
import {
  WATCHLIST_BATCH_MAX,
  describeWatchlistBadge,
  type WatchlistScoreView,
} from '../../shared/watchlist';

export const WATCHLIST_BADGE_CLASS = 'cm-wl-badge';
export const WATCHLIST_DEBOUNCE_MS = 400;
/** Per-page score cache bound (oldest evicted first). */
export const WATCHLIST_CACHE_MAX = 500;

interface WatchlistResponse {
  ok?: boolean;
  enabled?: boolean;
  scores?: Record<string, WatchlistScoreView>;
}

/** The subset of the DOM this module touches, so tests can pass a minimal fake. */
export interface BadgeHost {
  isConnected: boolean;
  appendChild(child: BadgeEl): unknown;
  querySelector(selector: string): BadgeEl | null;
}
export interface BadgeEl {
  className: string;
  textContent: string | null;
  title: string;
  setAttribute(name: string, value: string): void;
  remove(): void;
}
export interface BadgeDoc {
  createElement(tag: string): BadgeEl;
  getElementById(id: string): unknown;
  head: { appendChild(child: unknown): unknown } | null;
  documentElement: { appendChild(child: unknown): unknown };
}

export interface WatchlistBadgeDeps {
  send: (msg: RuntimeMessage) => Promise<unknown>;
  isEnabled: () => boolean;
  doc: BadgeDoc;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

export const WATCHLIST_BADGE_CSS = `
  .cm-wl-badge {
    display: inline-flex;
    align-items: center;
    margin-left: 4px;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(24, 24, 27, 0.92);
    color: #e4e4e7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 10px;
    font-weight: 600;
    line-height: 1.3;
    white-space: nowrap;
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    flex-shrink: 0;
    pointer-events: auto;
    cursor: default;
  }
  .cm-wl-badge.is-match { border-color: rgba(56, 189, 248, 0.65); color: #7dd3fc; }
  .cm-wl-badge.is-update { border-color: rgba(167, 139, 250, 0.65); color: #c4b5fd; }
  .cm-wl-badge.is-maybe { border-color: rgba(161, 161, 170, 0.45); color: #d4d4d8; }
  .cm-wl-badge.is-ignored { opacity: 0.6; color: #a1a1aa; font-weight: 500; }
  html:not([dark]) .cm-wl-badge {
    background: rgba(255, 255, 255, 0.95);
    border-color: rgba(0, 0, 0, 0.14);
    color: #27272a;
  }
  html:not([dark]) .cm-wl-badge.is-match { border-color: rgba(2, 132, 199, 0.6); color: #0369a1; }
  html:not([dark]) .cm-wl-badge.is-update { border-color: rgba(124, 58, 237, 0.55); color: #6d28d9; }
  html:not([dark]) .cm-wl-badge.is-ignored { color: #71717a; }
`;

export function createWatchlistBadgeController(deps: WatchlistBadgeDeps) {
  const cache = new Map<string, WatchlistScoreView>();
  const meta = new Map<string, { title: string; channelName?: string }>();
  const hosts = new Map<string, BadgeHost[]>();
  const pending = new Set<string>();
  const inFlight = new Set<string>();
  let timer: unknown = null;

  function ensureStyles() {
    if (deps.doc.getElementById('cm-wl-badge-style')) return;
    const style = deps.doc.createElement('style') as BadgeEl & { id: string };
    style.id = 'cm-wl-badge-style';
    style.textContent = WATCHLIST_BADGE_CSS;
    (deps.doc.head ?? deps.doc.documentElement).appendChild(style);
  }

  function render(host: BadgeHost, score: WatchlistScoreView | undefined) {
    const existing = host.querySelector(`.${WATCHLIST_BADGE_CLASS}`);
    const model = describeWatchlistBadge(score);
    if (!model) {
      existing?.remove();
      return;
    }
    const el = existing ?? deps.doc.createElement('span');
    el.className = `${WATCHLIST_BADGE_CLASS} is-${model.tone}`;
    el.textContent = model.label;
    el.title = model.title;
    el.setAttribute('aria-label', model.title);
    el.setAttribute('role', 'note');
    if (!existing) host.appendChild(el);
  }

  function remember(videoId: string, score: WatchlistScoreView) {
    cache.delete(videoId);
    cache.set(videoId, score);
    while (cache.size > WATCHLIST_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function renderVideo(videoId: string) {
    const list = (hosts.get(videoId) ?? []).filter((h) => h.isConnected);
    if (list.length === 0) {
      hosts.delete(videoId);
      return;
    }
    hosts.set(videoId, list);
    for (const host of list) render(host, cache.get(videoId));
  }

  async function flush() {
    timer = null;
    if (!deps.isEnabled()) {
      pending.clear();
      return;
    }
    const ids = [...pending].filter((id) => !cache.has(id) && !inFlight.has(id));
    pending.clear();
    for (let i = 0; i < ids.length; i += WATCHLIST_BATCH_MAX) {
      const batch = ids.slice(i, i + WATCHLIST_BATCH_MAX);
      batch.forEach((id) => inFlight.add(id));
      try {
        const res = (await deps.send({
          type: 'WATCHLIST_SCORE',
          videos: batch.map((videoId) => ({ videoId, ...(meta.get(videoId) ?? { title: '' }) })),
        })) as WatchlistResponse | undefined;
        if (res?.enabled === false) {
          batch.forEach((id) => inFlight.delete(id));
          return;
        }
        for (const id of batch) {
          const score = res?.scores?.[id];
          // Unknown / failed ids are cached as 'none' so a page does not re-ask on every scan.
          remember(id, score ?? { level: 'none', matchedTopics: [], reason: '', relatedTitles: [], mayUpdate: false });
          renderVideo(id);
        }
      } catch {
        // Worker asleep or extension reloaded: leave uncached so the next scan retries.
      } finally {
        batch.forEach((id) => inFlight.delete(id));
      }
    }
  }

  function schedule() {
    if (timer !== null) return;
    timer = deps.setTimer(() => {
      void flush();
    }, WATCHLIST_DEBOUNCE_MS);
  }

  return {
    attach(host: BadgeHost, videoId: string, title: string, channelName?: string) {
      if (!videoId || !deps.isEnabled()) return;
      ensureStyles();
      const list = hosts.get(videoId) ?? [];
      if (!list.includes(host)) list.push(host);
      hosts.set(videoId, list);
      if (!meta.has(videoId)) meta.set(videoId, channelName ? { title, channelName } : { title });
      if (cache.has(videoId)) {
        render(host, cache.get(videoId));
        return;
      }
      pending.add(videoId);
      schedule();
    },
    /** Removes every badge (setting turned off) and forgets pending work; the cache is kept. */
    clear() {
      if (timer !== null) deps.clearTimer(timer);
      timer = null;
      pending.clear();
      for (const list of hosts.values()) {
        for (const host of list) host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)?.remove();
      }
      hosts.clear();
    },
    /** Test hook. */
    flushNow: flush,
    cacheSize: () => cache.size,
  };
}

export type WatchlistBadgeController = ReturnType<typeof createWatchlistBadgeController>;

let defaultController: WatchlistBadgeController | null = null;

function getDefaultController(): WatchlistBadgeController {
  defaultController ??= createWatchlistBadgeController({
    send: (msg) => sendRuntimeMessage(msg),
    isEnabled: () => !IS_HEADLESS_TAB && settings.watchlistBadges !== false,
    doc: document as unknown as BadgeDoc,
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (h) => window.clearTimeout(h as number),
  });
  return defaultController;
}

/** Called once per "+ CM" slot by the thumbnail scanner. Safe to call repeatedly. */
export function attachWatchlistBadge(slot: HTMLElement, videoId: string, title: string, channelName?: string): void {
  try {
    getDefaultController().attach(slot as unknown as BadgeHost, videoId, title, channelName);
  } catch {
    // Badges are decoration; never break the thumbnail scan.
  }
}

/** Removes all thumbnail badges (e.g. when `watchlistBadges` is switched off). */
export function clearWatchlistBadges(): void {
  defaultController?.clear();
}
