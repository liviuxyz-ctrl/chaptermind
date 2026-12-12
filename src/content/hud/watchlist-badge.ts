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
/** A failed batch is retried this many times (then left uncached until the card is attached again). */
export const WATCHLIST_MAX_RETRIES = 3;
/** Delay before retry n is n * this (linear backoff: 2 s, 4 s, 6 s). */
export const WATCHLIST_RETRY_MS = 2000;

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
  /** Failed attempts per videoId since it was last attached. */
  const failures = new Map<string, number>();
  /** Bumped by invalidate(): replies to requests sent before it are stale and are not cached. */
  let generation = 0;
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
    for (const id of [...pending]) if (cache.has(id)) pending.delete(id);
    // Ids already in flight stay pending: if invalidate() re-queued them, they go out again after.
    const ids = [...pending].filter((id) => !inFlight.has(id));
    ids.forEach((id) => pending.delete(id));
    let retryDelay = 0;
    for (let i = 0; i < ids.length; i += WATCHLIST_BATCH_MAX) {
      const batch = ids.slice(i, i + WATCHLIST_BATCH_MAX);
      const gen = generation;
      batch.forEach((id) => inFlight.add(id));
      try {
        const res = (await deps.send({
          type: 'WATCHLIST_SCORE',
          videos: batch.map((videoId) => ({ videoId, ...(meta.get(videoId) ?? { title: '' }) })),
        })) as WatchlistResponse | undefined;
        if (res?.enabled === false) return;
        if (!res || res.ok === false) throw new Error('watchlist scoring failed');
        if (gen !== generation) continue; // topics / Library changed meanwhile: invalidate() re-queued these
        for (const id of batch) {
          failures.delete(id);
          const score = res.scores?.[id];
          // Ids the worker did not score are cached as 'none' so a page does not re-ask on every scan.
          remember(id, score ?? { level: 'none', matchedTopics: [], reason: '', relatedTitles: [], mayUpdate: false });
          renderVideo(id);
        }
      } catch {
        // Worker asleep or extension reloaded: not cached; retried with a bounded count and backoff.
        for (const id of batch) {
          const n = (failures.get(id) ?? 0) + 1;
          failures.set(id, n);
          if (n <= WATCHLIST_MAX_RETRIES && hosts.has(id)) {
            pending.add(id);
            retryDelay = Math.max(retryDelay, n * WATCHLIST_RETRY_MS);
          }
        }
      } finally {
        batch.forEach((id) => inFlight.delete(id));
      }
    }
    if (pending.size > 0) schedule(retryDelay || WATCHLIST_DEBOUNCE_MS);
  }

  function schedule(delay = WATCHLIST_DEBOUNCE_MS) {
    if (timer !== null) return;
    timer = deps.setTimer(() => {
      void flush();
    }, delay);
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
      failures.delete(videoId);
      pending.add(videoId);
      schedule();
    },
    /** Removes every badge (setting turned off) and forgets pending work; the cache is kept. */
    clear() {
      if (timer !== null) deps.clearTimer(timer);
      timer = null;
      pending.clear();
      failures.clear();
      for (const list of hosts.values()) {
        for (const host of list) host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)?.remove();
      }
      hosts.clear();
    },
    /**
     * Care / ignore topics or the Library changed: every cached score may be wrong. Drops the cache
     * and removes old badges immediately, before the next batch can return.
     */
    invalidate() {
      generation += 1;
      cache.clear();
      failures.clear();
      if (!deps.isEnabled()) return;
      for (const [id, list] of hosts) {
        for (const host of list) render(host, undefined);
        if (list.some((h) => h.isConnected)) pending.add(id);
      }
      if (pending.size > 0) schedule();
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

/** Drops cached scores and re-scores the visible cards (topics or Library changed). */
export function invalidateWatchlistScores(): void {
  defaultController?.invalidate();
}

/** The settings fields the watchlist badges depend on. */
export interface WatchlistSettingsView {
  watchlistBadges?: boolean;
  topicsCare?: readonly string[];
  topicsIgnore?: readonly string[];
}

export function snapshotWatchlistSettings(s: WatchlistSettingsView): WatchlistSettingsView {
  return { watchlistBadges: s.watchlistBadges, topicsCare: [...(s.topicsCare ?? [])], topicsIgnore: [...(s.topicsIgnore ?? [])] };
}

function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export interface WatchlistActions {
  clear: () => void;
  reattach: () => void;
  invalidate: () => void;
}

/**
 * SETTINGS_UPDATED: switching `watchlistBadges` off removes every badge, switching it on attaches
 * them again; a change to care / ignore topics invalidates the score cache.
 */
export function applyWatchlistSettingsChange(prev: WatchlistSettingsView, next: WatchlistSettingsView, actions: WatchlistActions): void {
  const wasOn = prev.watchlistBadges !== false;
  const isOn = next.watchlistBadges !== false;
  const topicsChanged = !sameList(prev.topicsCare, next.topicsCare) || !sameList(prev.topicsIgnore, next.topicsIgnore);
  if (wasOn && !isOn) {
    actions.clear();
    if (topicsChanged) actions.invalidate(); // scores cached now would be stale when it is turned back on
    return;
  }
  if (topicsChanged) actions.invalidate();
  if (!wasOn && isOn) actions.reattach();
}

/** QUEUE_UPDATED: true when the Library's video ids differ from the last known list (null = none known yet). */
export function libraryIdsChanged(prev: ReadonlySet<string> | null, next: readonly string[]): boolean {
  if (!prev) return false;
  if (prev.size !== new Set(next).size) return true;
  return next.some((id) => !prev.has(id));
}
