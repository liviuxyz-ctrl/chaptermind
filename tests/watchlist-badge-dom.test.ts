import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchlistScoreView } from '../src/shared/watchlist';

// The content module imports ../state (reads window.location) and ../runtime (chrome.*).
const h = vi.hoisted(() => ({ settings: { watchlistBadges: true } as Record<string, unknown>, sent: [] as unknown[] }));
vi.mock('../src/content/state', () => ({
  IS_HEADLESS_TAB: false,
  get settings() {
    return h.settings;
  },
}));
vi.mock('../src/content/runtime', () => ({
  sendRuntimeMessage: async (m: unknown) => {
    h.sent.push(m);
    return { ok: true, enabled: true, scores: {} };
  },
}));

import {
  WATCHLIST_BADGE_CLASS,
  WATCHLIST_CACHE_MAX,
  WATCHLIST_DEBOUNCE_MS,
  WATCHLIST_MAX_RETRIES,
  WATCHLIST_RETRY_MS,
  applyWatchlistSettingsChange,
  createWatchlistBadgeController,
  libraryIdsChanged,
  snapshotWatchlistSettings,
  type BadgeDoc,
} from '../src/content/hud/watchlist-badge';
// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';
import { observeWatchlistScope, WATCHLIST_REVISION_KEY } from '../src/shared/watchlist-scope';
import { ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY } from '../src/shared/spaces';
import { createTabWatchlist, fetchWatchlistScores, renderWatchlistBadge } from '../src/sidepanel/components/watchlist-badge';

class FakeEl {
  className = '';
  textContent: string | null = '';
  title = '';
  id = '';
  isConnected = true;
  attrs: Record<string, string> = {};
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  constructor(public tagName: string) {}
  setAttribute(n: string, v: string) {
    this.attrs[n] = v;
  }
  getAttribute(n: string) {
    return this.attrs[n] ?? null;
  }
  appendChild(c: FakeEl) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this);
    this.parent = null;
  }
  querySelector(sel: string): FakeEl | null {
    const cls = sel.replace(/^\./, '');
    for (const c of this.children) {
      if (c.className.split(/\s+/).includes(cls)) return c;
      const deep = c.querySelector(sel);
      if (deep) return deep;
    }
    return null;
  }
}

function fakeDoc() {
  const head = new FakeEl('head');
  const doc = {
    head,
    documentElement: new FakeEl('html'),
    createElement: (t: string) => new FakeEl(t),
    getElementById: (id: string) => head.children.find((c) => c.id === id) ?? null,
  };
  return doc;
}

const view = (over: Partial<WatchlistScoreView>): WatchlistScoreView => ({
  level: 'none',
  matchedTopics: [],
  reason: '',
  relatedTitles: [],
  mayUpdate: false,
  ...over,
});

function setup(opts: { enabled?: boolean; reply?: (msg: any) => unknown } = {}) {
  const doc = fakeDoc();
  const send = vi.fn(async (msg: any) =>
    opts.reply
      ? opts.reply(msg)
      : {
          ok: true,
          enabled: true,
          scores: Object.fromEntries(
            msg.videos.map((v: { videoId: string; title: string }) => [
              v.videoId,
              v.title.includes('agents')
                ? view({ level: 'match', matchedTopics: ['coding agents'], reason: 'Matches: coding agents' })
                : v.title.includes('crypto')
                  ? view({ level: 'ignored', matchedTopics: ['crypto'], reason: 'Skip topic: crypto' })
                  : view({ level: 'none' }),
            ])
          ),
        }
  );
  let enabled = opts.enabled ?? true;
  const ctl = createWatchlistBadgeController({
    send,
    isEnabled: () => enabled,
    doc: doc as unknown as BadgeDoc,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  });
  return { doc, send, ctl, setEnabled: (v: boolean) => (enabled = v) };
}

const vid = (i: number) => `vid${String(i).padStart(8, '0')}`;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('thumbnail watchlist badges (content script)', () => {
  it('debounces, batches and de-duplicates by videoId, then renders labelled badges', async () => {
    const { send, ctl, doc } = setup();
    const a1 = new FakeEl('span');
    const a2 = new FakeEl('span');
    const b = new FakeEl('span');
    const c = new FakeEl('span');
    ctl.attach(a1, vid(1), 'Best coding agents');
    ctl.attach(a2, vid(1), 'Best coding agents');
    ctl.attach(b, vid(2), 'crypto bros');
    ctl.attach(c, vid(3), 'pasta');
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].videos.map((v: { videoId: string }) => v.videoId)).toEqual([vid(1), vid(2), vid(3)]);

    for (const host of [a1, a2]) {
      const badge = host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)!;
      expect(badge.className).toBe('cm-wl-badge is-match');
      expect(badge.textContent).toBe('★ coding agents');
      expect(badge.getAttribute('aria-label')).toBe('ChapterMind: Matches: coding agents');
      expect(badge.title).toBe('ChapterMind: Matches: coding agents');
    }
    const muted = b.querySelector(`.${WATCHLIST_BADGE_CLASS}`)!;
    expect(muted.className).toBe('cm-wl-badge is-ignored');
    expect(muted.textContent).toBe('Skip topic');
    expect(c.querySelector(`.${WATCHLIST_BADGE_CLASS}`)).toBeNull();
    // Styles injected once, into our own <style>.
    expect(doc.head.children.filter((s) => s.id === 'cm-wl-badge-style')).toHaveLength(1);
  });

  it('uses the per-page cache: a re-scanned card renders without a new request', async () => {
    const { send, ctl } = setup();
    ctl.attach(new FakeEl('span'), vid(1), 'coding agents');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    const again = new FakeEl('span');
    ctl.attach(again, vid(1), 'coding agents');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(again.querySelector(`.${WATCHLIST_BADGE_CLASS}`)).not.toBeNull();
  });

  it('splits more than 50 videos into batches of 50', async () => {
    const { send, ctl } = setup();
    for (let i = 0; i < 120; i++) ctl.attach(new FakeEl('span'), vid(i), 't');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(send.mock.calls.map((c) => c[0].videos.length)).toEqual([50, 50, 20]);
  });

  it('keeps the cache bounded', async () => {
    const { ctl } = setup();
    for (let i = 0; i < WATCHLIST_CACHE_MAX + 40; i++) ctl.attach(new FakeEl('span'), vid(i), 't');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(ctl.cacheSize()).toBe(WATCHLIST_CACHE_MAX);
  });

  it('does nothing when the watchlistBadges setting is off', async () => {
    const { send, ctl } = setup({ enabled: false });
    const host = new FakeEl('span');
    ctl.attach(host, vid(1), 'coding agents');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS * 2);
    expect(send).not.toHaveBeenCalled();
    expect(host.children).toHaveLength(0);
  });

  it('respects enabled:false from the worker and renders nothing', async () => {
    const { ctl } = setup({ reply: () => ({ ok: true, enabled: false, scores: {} }) });
    const host = new FakeEl('span');
    ctl.attach(host, vid(1), 'coding agents');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(host.children).toHaveLength(0);
    expect(ctl.cacheSize()).toBe(0);
  });

  it('a failed batch is not cached and is retried by itself (no new scan needed)', async () => {
    let fail = true;
    const { send, ctl } = setup({
      reply: (msg) => {
        if (fail) throw new Error('worker asleep');
        return { ok: true, enabled: true, scores: { [msg.videos[0].videoId]: view({ level: 'maybe', reason: 'r' }) } };
      },
    });
    const host = new FakeEl('span');
    ctl.attach(host, vid(1), 't');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(ctl.cacheSize()).toBe(0);
    fail = false;
    await vi.advanceTimersByTimeAsync(WATCHLIST_RETRY_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].videos.map((v: { videoId: string }) => v.videoId)).toEqual([vid(1)]);
    expect(host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)!.textContent).toBe('Related');
  });

  it('retries a failing batch a bounded number of times, with backoff, then stops', async () => {
    const { send, ctl } = setup({
      reply: () => {
        throw new Error('worker asleep');
      },
    });
    ctl.attach(new FakeEl('span'), vid(1), 't');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WATCHLIST_RETRY_MS - 1);
    expect(send).toHaveBeenCalledTimes(1); // backoff: not before the retry delay
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(1 + WATCHLIST_MAX_RETRIES);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(send).toHaveBeenCalledTimes(1 + WATCHLIST_MAX_RETRIES);
    expect(ctl.cacheSize()).toBe(0);
  });

  it('an ok:false reply counts as a failure (retried, not cached as "none")', async () => {
    let n = 0;
    const { send, ctl } = setup({
      reply: (msg) =>
        ++n === 1 ? { ok: false, error: 'boom' } : { ok: true, enabled: true, scores: { [msg.videos[0].videoId]: view({ level: 'maybe' }) } },
    });
    const host = new FakeEl('span');
    ctl.attach(host, vid(1), 't');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS + WATCHLIST_RETRY_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)!.textContent).toBe('Related');
  });

  it('invalidate() drops the cache and re-scores the cards on the page', async () => {
    let level: WatchlistScoreView['level'] = 'match';
    const { send, ctl } = setup({
      reply: (msg) => ({
        ok: true,
        enabled: true,
        scores: Object.fromEntries(msg.videos.map((v: { videoId: string }) => [v.videoId, view({ level, matchedTopics: ['rust'], reason: 'Matches: rust' })])),
      }),
    });
    const host = new FakeEl('span');
    const gone = new FakeEl('span');
    ctl.attach(host, vid(1), 'rust talk');
    ctl.attach(gone, vid(2), 'other');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)!.className).toBe('cm-wl-badge is-match');
    gone.isConnected = false;
    level = 'none'; // e.g. "rust" removed from the care topics
    ctl.invalidate();
    expect(host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)).toBeNull();
    expect(ctl.cacheSize()).toBe(0);
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].videos.map((v: { videoId: string }) => v.videoId)).toEqual([vid(1)]); // only connected cards
    expect(host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)).toBeNull();
  });

  it('a reply for a request sent before invalidate() is not cached; the card is re-scored', async () => {
    let resolveFirst: ((v: unknown) => void) | null = null;
    let call = 0;
    const { send, ctl } = setup({
      reply: (msg) => {
        call += 1;
        if (call === 1) return new Promise((r) => (resolveFirst = r));
        return { ok: true, enabled: true, scores: { [msg.videos[0].videoId]: view({ level: 'maybe' }) } };
      },
    });
    const host = new FakeEl('span');
    ctl.attach(host, vid(1), 't');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS); // first request in flight
    ctl.invalidate();
    resolveFirst!({ ok: true, enabled: true, scores: { [vid(1)]: view({ level: 'match', matchedTopics: ['old'], reason: 'stale' }) } });
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS * 3);
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.querySelector(`.${WATCHLIST_BADGE_CLASS}`)!.textContent).toBe('Related');
  });

  it('skips disconnected cards and clear() removes all badges', async () => {
    const { ctl } = setup();
    const gone = new FakeEl('span');
    gone.isConnected = false;
    const kept = new FakeEl('span');
    ctl.attach(gone, vid(1), 'coding agents');
    ctl.attach(kept, vid(2), 'coding agents');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(gone.children).toHaveLength(0);
    expect(kept.children).toHaveLength(1);
    ctl.clear();
    expect(kept.children).toHaveLength(0);
  });

  it('attachWatchlistBadge (default controller) sends WATCHLIST_SCORE through the runtime', async () => {
    const { attachWatchlistBadge } = await import('../src/content/hud/watchlist-badge');
    vi.stubGlobal('document', fakeDoc());
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    attachWatchlistBadge(new FakeEl('span') as unknown as HTMLElement, vid(9), 'Title', 'Chan');
    await vi.advanceTimersByTimeAsync(WATCHLIST_DEBOUNCE_MS);
    expect(h.sent).toEqual([{ type: 'WATCHLIST_SCORE', videos: [{ videoId: vid(9), title: 'Title', channelName: 'Chan' }] }]);
    vi.unstubAllGlobals();
  });
});

describe('watchlist badges follow settings and Library changes', () => {
  const actions = () => ({ clear: vi.fn(), reattach: vi.fn(), invalidate: vi.fn() });
  const on = { watchlistBadges: true, topicsCare: ['rust'], topicsIgnore: ['crypto'] };

  it('turning watchlistBadges off clears the badges; turning it on re-attaches them', () => {
    const a = actions();
    applyWatchlistSettingsChange(on, { ...on, watchlistBadges: false }, a);
    expect(a.clear).toHaveBeenCalledTimes(1);
    expect(a.reattach).not.toHaveBeenCalled();
    const b = actions();
    applyWatchlistSettingsChange({ ...on, watchlistBadges: false }, on, b);
    expect(b.reattach).toHaveBeenCalledTimes(1);
    expect(b.clear).not.toHaveBeenCalled();
    const c = actions();
    applyWatchlistSettingsChange(on, { ...on }, c);
    expect([c.clear, c.reattach, c.invalidate].every((f) => f.mock.calls.length === 0)).toBe(true);
  });

  it('a change to care or ignore topics invalidates the score cache', () => {
    for (const next of [{ ...on, topicsCare: ['rust', 'zig'] }, { ...on, topicsIgnore: [] }, { ...on, topicsCare: ['go'] }]) {
      const a = actions();
      applyWatchlistSettingsChange(on, next, a);
      expect(a.invalidate).toHaveBeenCalledTimes(1);
    }
    // snapshot is a copy: mutating the live settings later does not change the "previous" view
    const live = { ...on, topicsCare: ['rust'] };
    const snap = snapshotWatchlistSettings(live);
    live.topicsCare.push('zig');
    const a = actions();
    applyWatchlistSettingsChange(snap, live, a);
    expect(a.invalidate).toHaveBeenCalledTimes(1);
  });

  it('Library change detection (first list is a baseline, not a change)', () => {
    expect(libraryIdsChanged(null, ['a'])).toBe(false);
    expect(libraryIdsChanged(new Set(['a', 'b']), ['b', 'a'])).toBe(false);
    expect(libraryIdsChanged(new Set(['a', 'b']), ['a'])).toBe(true);
    expect(libraryIdsChanged(new Set(['a']), ['a', 'c'])).toBe(true);
    expect(libraryIdsChanged(new Set(['a', 'b']), ['a', 'c'])).toBe(true);
  });

  it('the content script wires both into SETTINGS_UPDATED and QUEUE_UPDATED', () => {
    const src = readFileSync(new URL('../src/content/runtime-messages.ts', import.meta.url), 'utf8') as string;
    const settingsBlock = src.slice(src.indexOf("msg.type === 'SETTINGS_UPDATED'"), src.indexOf("msg.type === 'QUEUE_UPDATED'"));
    expect(settingsBlock).toMatch(/const prevWatchlist = snapshotWatchlistSettings\(settings\);\s*setSettings\(msg\.settings\);/);
    expect(settingsBlock).toMatch(/applyWatchlistSettingsChange\(prevWatchlist, settings, \{\s*clear: clearWatchlistBadges,\s*reattach: reattachWatchlistBadges,\s*invalidate: invalidateWatchlistScores,/);
    const queueBlock = src.slice(src.indexOf("msg.type === 'QUEUE_UPDATED'"));
    expect(queueBlock).toMatch(/libraryIdsChanged\(lastLibraryIds, msg\.kbVideoIds\)/);
    expect(queueBlock).toMatch(/if \(libraryChanged && !IS_HEADLESS_TAB\) invalidateWatchlistScores\(\);/);
  });
});

describe('side panel watchlist pill', () => {
  const doc = { createElement: (t: string) => new FakeEl(t) as unknown as HTMLElement };

  it('renders a pill per tone and null for none / missing scores', () => {
    expect(renderWatchlistBadge(undefined, doc)).toBeNull();
    expect(renderWatchlistBadge(view({ level: 'none' }), doc)).toBeNull();
    const pill = renderWatchlistBadge(
      view({ level: 'match', mayUpdate: true, reason: 'May update what you saved: GLM 5.4 Release' }),
      doc
    ) as unknown as FakeEl;
    expect(pill.className).toBe('cm-wl-pill is-update');
    expect(pill.textContent).toBe('May update');
    expect(pill.getAttribute('aria-label')).toBe('ChapterMind: May update what you saved: GLM 5.4 Release');
    expect((renderWatchlistBadge(view({ level: 'ignored', reason: 'Skip topic: crypto' }), doc) as unknown as FakeEl).className).toBe(
      'cm-wl-pill is-ignored'
    );
  });

  it('fetchWatchlistScores dedupes, batches by 50, merges results and survives a failed batch', async () => {
    vi.useRealTimers();
    const videos = Array.from({ length: 110 }, (_, i) => ({ videoId: vid(i % 105), title: `t${i}` }));
    let call = 0;
    const send = vi.fn(async (msg: any) => {
      call += 1;
      if (call === 2) throw new Error('boom');
      return {
        ok: true,
        enabled: true,
        scores: Object.fromEntries(msg.videos.map((v: { videoId: string }) => [v.videoId, view({ level: 'maybe' })])),
      };
    });
    const out = await fetchWatchlistScores(videos, send);
    expect(send.mock.calls.map((c) => c[0].videos.length)).toEqual([50, 50, 5]);
    expect(Object.keys(out)).toHaveLength(55);
  });

  it('fetchWatchlistScores returns {} when the setting is off', async () => {
    vi.useRealTimers();
    const out = await fetchWatchlistScores([{ videoId: vid(1), title: 't' }], async () => ({
      ok: true,
      enabled: false,
      scores: { [vid(1)]: view({ level: 'match' }) },
    }));
    expect(out).toEqual({});
  });
});

describe('watchlist scope changes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY, WATCHLIST_REVISION_KEY])(
    'clears warm panel titles and rejects delayed replies with the same tab key after %s changes',
    async (key) => {
      const addListener = vi.fn();
      vi.stubGlobal('chrome', { storage: { local: { onChanged: { addListener } } } });
      const tabs = createTabWatchlist();
      const render = vi.fn();
      observeWatchlistScope(tabs.invalidate);
      const change = addListener.mock.calls[0]![0];
      const old = { video: view({ reason: 'Dev-only title' }) };
      await tabs.refresh('same', async () => old, render);
      change({ unrelated: {} });
      expect(tabs.score('video')?.reason).toBe('Dev-only title');
      change({ [key]: {} });
      expect(tabs.score('video')).toBeUndefined();
      let release!: (scores: typeof old) => void;
      const pending = new Promise<typeof old>((resolve) => { release = resolve; });
      const late = tabs.refresh('same', () => pending, render);
      change({ [key]: {} });
      await tabs.refresh('same', async () => ({ video: view({ reason: 'Finance' }) }), render);
      release(old);
      await late;
      expect(tabs.score('video')?.reason).toBe('Finance');
      expect(render).toHaveBeenCalledTimes(2);
    }
  );
});
