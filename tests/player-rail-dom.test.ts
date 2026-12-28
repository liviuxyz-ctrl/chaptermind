import { describe, expect, it, vi } from 'vitest';
import type { Chapter, ExtensionSettings, PaceMode, SponsorSegment } from '../src/shared/types';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import type { SkipHistoryRecord } from '../src/shared/skip-history';
// @ts-ignore -- node:fs exists at runtime under vitest
import { readFileSync } from 'node:fs';

// Mock modules that read browser globals (window.location / chrome.runtime) on import.
vi.mock('../src/content/state', () => ({
  IS_HEADLESS_TAB: false,
  settings: { ...DEFAULT_SETTINGS },
  skipHistory: { peek: () => undefined },
  state: {
    meta: null,
    currentTimeSec: 0,
    paused: true,
    youtubeChapters: [],
    sponsorSegments: [],
    aiSponsors: [],
    transcript: [],
    transcriptStatus: 'idle',
    kbEntry: null,
  },
  getEffectiveChapters: () => [],
  getAllSkipSegments: () => [],
  getEffectivePaceMode: () => 'off',
}));
vi.mock('../src/content/runtime', () => ({
  sendRuntimeMessage: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../src/content/playback/skip', () => ({
  performSkip: vi.fn(),
  seekTo: vi.fn(),
  undoLastSkip: vi.fn(() => true),
}));
vi.mock('../src/content/hud/speed-menu', () => ({
  buildSpeedMenuContent: vi.fn(),
}));
vi.mock('../src/content/hud/strip', () => ({
  saveStripSettings: vi.fn(async () => {}),
  triggerQuickSnapFromPage: vi.fn(async () => {}),
}));

import {
  PLAYER_RAIL_HOST_ID,
  createFullscreenPlayerRailController,
  type FullscreenPlayerRailDeps,
  type ObserverLike,
  type ResizeObserverLike,
} from '../src/content/hud/player-rail';

// ---------------------------------------------------------------- lightweight Shadow DOM harness

interface FakeEvent {
  type: string;
  key?: string;
  bubbles: boolean;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  target: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
  composedPath(): FakeNode[];
}

class FakeClassList {
  private set = new Set<string>();
  constructor(private onChange?: () => void) {}
  add(...names: string[]) {
    for (const n of names) if (n) this.set.add(n);
    this.onChange?.();
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
    this.onChange?.();
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(name) : force;
    if (next) this.set.add(name);
    else this.set.delete(name);
    this.onChange?.();
    return next;
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toString(): string {
    return Array.from(this.set).join(' ');
  }
  setFromString(str: string) {
    this.set = new Set(str.split(/\s+/).filter(Boolean));
  }
}

type ListenerEntry = { fn: (e: any) => void; capture: boolean };

class FakeNode {
  parentElement: FakeEl | null = null;
  parentNode: FakeNode | null = null;
  children: FakeEl[] = [];
  protected listeners = new Map<string, ListenerEntry[]>();

  addEventListener(type: string, fn: (e: any) => void, capture = false) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture: Boolean(capture) });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e: any) => void, capture = false) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((e) => !(e.fn === fn && e.capture === Boolean(capture)))
    );
  }

  getListeners(type: string, capture: boolean): Array<(e: any) => void> {
    return (this.listeners.get(type) ?? []).filter((e) => e.capture === capture).map((e) => e.fn);
  }

  appendChild<T extends FakeEl>(child: T): T {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    child.parentElement = this instanceof FakeEl ? this : null;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeEl[]) {
    for (const n of nodes) this.appendChild(n);
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const c of this.children) {
      if (c === other || c.contains(other)) return true;
    }
    return false;
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

class FakeShadowRoot extends FakeNode {
  activeElement: FakeEl | null = null;
  private _text = '';
  constructor(public host: FakeEl) {
    super();
  }
  get textContent(): string {
    return this._text;
  }
  set textContent(v: string) {
    this._text = v;
    for (const c of this.children) {
      c.parentNode = null;
      c.parentElement = null;
    }
    this.children = [];
  }
}

class FakeEl extends FakeNode {
  id = '';
  type = '';
  title = '';
  tabIndex = 0;
  hidden = false;
  clientWidth = 1280;
  offsetHeight = 0;
  dataset: Record<string, string | undefined> = {};
  attrs: Record<string, string> = {};
  shadowRoot: FakeShadowRoot | null = null;
  classList: FakeClassList;
  style: Record<string, any> & { setProperty(k: string, v: string): void };
  private _text = '';

  constructor(
    public tagName: string,
    private doc: FakeDoc
  ) {
    super();
    this.classList = new FakeClassList();
    this.style = {
      setProperty(k: string, v: string) {
        this[k] = v;
      },
    };
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(v: string) {
    this.classList.setFromString(v);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this._text = v;
    for (const c of this.children) {
      c.parentNode = null;
      c.parentElement = null;
    }
    this.children = [];
  }

  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attrs[name];
  }

  attachShadow(_init: { mode: 'open' | 'closed' }): FakeShadowRoot {
    this.shadowRoot = new FakeShadowRoot(this);
    return this.shadowRoot;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    }
    this.parentNode = null;
    this.parentElement = null;
  }

  closest(selector: string): FakeEl | null {
    const parts = selector.split(',').map((s) => s.trim());
    let cur: FakeEl | null = this;
    while (cur) {
      if (parts.some((p) => matchesSimpleSelector(cur!, p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  focus() {
    let root: FakeNode | null = this;
    while (root?.parentNode) root = root.parentNode;
    if (root instanceof FakeShadowRoot) {
      root.activeElement = this;
    }
    this.doc.activeElement = this;
  }

  scrollIntoView() {}

  dispatch(type: string, opts: { key?: string; bubbles?: boolean } = {}): FakeEvent {
    const path = buildComposedPath(this, this.doc);
    const ev: FakeEvent = {
      type,
      key: opts.key,
      bubbles: opts.bubbles ?? true,
      defaultPrevented: false,
      propagationStopped: false,
      target: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      composedPath() {
        return path;
      },
    };
    // Capture phase: outermost -> target
    for (let i = path.length - 1; i >= 0; i--) {
      if (ev.propagationStopped) break;
      const node = path[i]!;
      for (const fn of node.getListeners(type, true)) {
        fn(ev);
        if (ev.propagationStopped) break;
      }
    }
    // Bubble phase: target -> outermost
    const limit = ev.bubbles ? path.length : 1;
    for (let i = 0; i < limit; i++) {
      if (ev.propagationStopped) break;
      const node = path[i]!;
      for (const fn of node.getListeners(type, false)) {
        fn(ev);
        if (ev.propagationStopped) break;
      }
    }
    return ev;
  }

  click() {
    return this.dispatch('click', { bubbles: true });
  }
}

class FakeDoc extends FakeNode {
  fullscreenElement: FakeEl | null = null;
  activeElement: FakeEl | null = null;
  body: FakeEl;

  constructor() {
    super();
    this.body = new FakeEl('body', this);
    this.appendChild(this.body);
  }

  createElement(tag: string): FakeEl {
    return new FakeEl(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeEl {
    return new FakeEl(tag, this);
  }

  getElementById(id: string): FakeEl | null {
    const visit = (node: FakeNode): FakeEl | null => {
      for (const c of node.children) {
        if (c.id === id) return c;
        const found = visit(c);
        if (found) return found;
      }
      return null;
    };
    return visit(this);
  }

  dispatchDocEvent(type: string, opts: { key?: string } = {}): FakeEvent {
    const doc = this;
    const ev: FakeEvent = {
      type,
      key: opts.key,
      bubbles: true,
      defaultPrevented: false,
      propagationStopped: false,
      target: doc,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      composedPath() {
        return [doc];
      },
    };
    for (const fn of this.getListeners(type, true)) {
      fn(ev);
      if (ev.propagationStopped) break;
    }
    if (!ev.propagationStopped) {
      for (const fn of this.getListeners(type, false)) {
        fn(ev);
        if (ev.propagationStopped) break;
      }
    }
    return ev;
  }
}

function buildComposedPath(start: FakeNode, doc: FakeDoc): FakeNode[] {
  const path: FakeNode[] = [];
  let cur: FakeNode | null = start;
  while (cur) {
    path.push(cur);
    if (cur instanceof FakeShadowRoot) {
      cur = cur.host;
    } else {
      cur = cur.parentNode;
    }
  }
  if (path[path.length - 1] !== doc) path.push(doc);
  return path;
}

function matchesSimpleSelector(el: FakeEl, selector: string): boolean {
  const trimmed = selector.trim();
  // Attribute selectors like [data-cm-rail-id="chapters"], [role^="menuitem"], ytd-miniplayer[active]
  const attrPrefix = trimmed.match(/^\[([a-zA-Z0-9_-]+)\^="([^"]+)"\]$/);
  if (attrPrefix) {
    const val = el.getAttribute(attrPrefix[1]!) ?? '';
    return val.startsWith(attrPrefix[2]!);
  }
  const attrEq = trimmed.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
  if (attrEq) {
    const key = attrEq[1]!;
    const expected = attrEq[2]!;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return el.dataset[camel] === expected || el.getAttribute(key) === expected;
    }
    return el.getAttribute(key) === expected;
  }
  const attrExists = trimmed.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)\]$/);
  if (attrExists) {
    const tag = attrExists[1];
    const key = attrExists[2]!;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return el.dataset[camel] !== undefined || el.getAttribute(key) !== null;
    }
    return el.getAttribute(key) !== null;
  }
  // Compound class selectors like .cm-ch-row.active
  if (trimmed.startsWith('.')) {
    const classes = trimmed.split('.').filter(Boolean);
    return classes.every((c) => el.classList.contains(c));
  }
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

// ---------------------------------------------------------------- test fixture helper

const SAMPLE_CHAPTERS: Chapter[] = [
  { id: 'c1', title: 'Intro', startTime: 0, endTime: 60, source: 'youtube' },
  { id: 'c2', title: 'Core Architecture', startTime: 60, endTime: 180, source: 'ai' },
  { id: 'c3', title: 'Sponsored Ad Read', startTime: 180, endTime: 240, source: 'youtube' },
  { id: 'c4', title: 'Live Demo', startTime: 240, endTime: 360, source: 'ai' },
];

const SAMPLE_SEGMENTS: SponsorSegment[] = [
  {
    uuid: 'seg-past',
    category: 'intro',
    actionType: 'skip',
    startTime: 5,
    endTime: 20,
    source: 'sponsorblock',
  },
  {
    uuid: 'seg-upcoming',
    category: 'sponsor',
    actionType: 'skip',
    startTime: 180,
    endTime: 225,
    source: 'ai',
  },
  {
    uuid: 'seg-hl',
    category: 'poi_highlight',
    actionType: 'poi',
    startTime: 250,
    endTime: 250,
    source: 'sponsorblock',
  },
];

function createHarness(overrides: Partial<{
  pathname: string;
  settings: Partial<ExtensionSettings>;
  chapters: Chapter[];
  segments: SponsorSegment[];
  currentTimeSec: number;
  currentRate: number;
  paceMode: PaceMode;
  lastSkip: SkipHistoryRecord | null;
  topPeakSec: number | null;
  ragConfigured: boolean;
}> = {}) {
  const doc = new FakeDoc();
  const player = doc.createElement('div');
  player.id = 'movie_player';
  player.className = 'html5-video-player';
  player.clientWidth = 1280;
  const chromeBottom = doc.createElement('div');
  chromeBottom.className = 'ytp-chrome-bottom';
  chromeBottom.offsetHeight = 72;
  player.appendChild(chromeBottom);
  doc.body.appendChild(player);

  let pathname = overrides.pathname ?? '/watch';
  let currentSettings: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    inPageHudEnabled: true,
    playerToolbarMode: 'fullscreen',
    playerToolbarVisibility: 'controls',
    frameArtifactsEnabled: true,
    topicsCare: ['Core Architecture'],
    topicsIgnore: ['Sponsored Ad Read'],
    ...overrides.settings,
  };
  let chapters = overrides.chapters ?? [...SAMPLE_CHAPTERS];
  let segments = overrides.segments ?? [...SAMPLE_SEGMENTS];
  let currentTimeSec = overrides.currentTimeSec ?? 70;
  let currentRate = overrides.currentRate ?? 1.25;
  let paceMode: PaceMode = overrides.paceMode ?? 'off';
  let lastSkip: SkipHistoryRecord | null = overrides.lastSkip ?? null;
  let topPeakSec: number | null = overrides.topPeakSec ?? 300;
  let ragConfigured = overrides.ragConfigured ?? true;

  const mutationCallbacks: Array<{ cb: () => void; disconnected: boolean }> = [];
  const resizeCallbacks: Array<{ cb: () => void; disconnected: boolean }> = [];

  const onSeek = vi.fn((sec: number) => {
    currentTimeSec = sec;
  });
  const onPerformSkip = vi.fn(
    (fromSec: number, toSec: number, reason: string, undoType = 'manual' as const, undoId = '') => {
      lastSkip = { fromSec, toSec, reason, undoType, undoId };
      currentTimeSec = toSec;
    }
  );
  const onUndoLastSkip = vi.fn(() => {
    if (!lastSkip) return false;
    currentTimeSec = lastSkip.fromSec;
    lastSkip = null;
    return true;
  });
  const onToggleAutoSkip = vi.fn(() => {
    currentSettings = {
      ...currentSettings,
      autoSkipIgnoredChapters: !currentSettings.autoSkipIgnoredChapters,
    };
    ctl.render();
  });
  const onTriggerSnap = vi.fn();
  const onOpenSidePanel = vi.fn();
  const buildSpeedMenu = vi.fn((menu: HTMLElement, _ch: Chapter[], _r: number, opts?: { onClose?: () => void }) => {
    const item = doc.createElement('button');
    item.type = 'button';
    item.className = 'cm-menu-item';
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', 'false');
    item.dataset.cmRailId = 'speed:window';
    item.textContent = 'Rolling 60s · 1.40x';
    item.addEventListener('click', (e: FakeEvent) => {
      e.stopPropagation();
      opts?.onClose?.();
      paceMode = 'window';
      ctl.render();
    });
    (menu as unknown as FakeEl).appendChild(item);
  });

  const deps: FullscreenPlayerRailDeps = {
    doc: doc as unknown as Document,
    win: {
      get location() {
        return { pathname };
      },
    } as unknown as Window,
    getPlayer: () => player as unknown as HTMLElement,
    getSettings: () => currentSettings,
    isHeadlessTab: () => false,
    getChapters: () => chapters,
    getSkipSegments: () => segments,
    getCurrentTimeSec: () => currentTimeSec,
    getCurrentRate: () => currentRate,
    getPaceMode: () => paceMode,
    getLastSkip: () => lastSkip,
    getTopPeakSec: () => topPeakSec,
    getTranscriptStatus: () => 'ready',
    getTranscriptCount: () => 50,
    isRagConfigured: () => ragConfigured,
    onSeek,
    onPerformSkip,
    onUndoLastSkip,
    onToggleAutoSkip,
    onTriggerSnap,
    onOpenSidePanel,
    buildSpeedMenu,
    createMutationObserver: (cb): ObserverLike => {
      const entry = { cb, disconnected: false };
      mutationCallbacks.push(entry);
      return {
        observe() {},
        disconnect() {
          entry.disconnected = true;
        },
      };
    },
    createResizeObserver: (cb): ResizeObserverLike => {
      const entry = { cb, disconnected: false };
      resizeCallbacks.push(entry);
      return {
        observe() {},
        disconnect() {
          entry.disconnected = true;
        },
      };
    },
  };

  const ctl = createFullscreenPlayerRailController(deps);

  const triggerClassMutation = () => {
    for (const m of mutationCallbacks) if (!m.disconnected) m.cb();
  };
  const triggerResize = (newWidth: number) => {
    player.clientWidth = newWidth;
    for (const r of resizeCallbacks) if (!r.disconnected) r.cb();
  };
  const enterFullscreen = () => {
    player.classList.add('ytp-fullscreen');
    doc.fullscreenElement = player;
    doc.dispatchDocEvent('fullscreenchange');
  };
  const exitFullscreen = () => {
    player.classList.remove('ytp-fullscreen');
    doc.fullscreenElement = null;
    doc.dispatchDocEvent('fullscreenchange');
  };

  return {
    doc,
    player,
    ctl,
    onSeek,
    onPerformSkip,
    onUndoLastSkip,
    onToggleAutoSkip,
    onTriggerSnap,
    onOpenSidePanel,
    buildSpeedMenu,
    mutationCallbacks,
    resizeCallbacks,
    triggerClassMutation,
    triggerResize,
    enterFullscreen,
    exitFullscreen,
    setPathname: (p: string) => (pathname = p),
    setSettings: (s: Partial<ExtensionSettings>) => (currentSettings = { ...currentSettings, ...s }),
    setCurrentTime: (t: number) => (currentTimeSec = t),
    setLastSkip: (s: SkipHistoryRecord | null) => (lastSkip = s),
    setChapters: (c: Chapter[]) => (chapters = c),
  };
}

// ---------------------------------------------------------------- tests

describe('fullscreen player rail: Shadow DOM mount, gating & autohide', () => {
  it('stays unmounted in normal mode and mounts inside .html5-video-player on fullscreen', () => {
    const h = createHarness();
    h.ctl.init();
    expect(h.ctl.getHost()).toBeNull();
    expect(h.doc.getElementById(PLAYER_RAIL_HOST_ID)).toBeNull();

    h.enterFullscreen();
    const host = h.ctl.getHost() as unknown as FakeEl;
    expect(host).not.toBeNull();
    expect(host.id).toBe(PLAYER_RAIL_HOST_ID);
    expect(host.parentElement).toBe(h.player);
    expect(host.shadowRoot).not.toBeNull();
    // Bottom offset clears .ytp-chrome-bottom (72 + 12 = 84px)
    expect(host.style['--cm-rail-bottom']).toBe('84px');

    const toolbar = host.shadowRoot!.querySelector('[role="toolbar"]')!;
    expect(toolbar).not.toBeNull();
    expect(toolbar.getAttribute('aria-label')).toContain('ChapterMind');

    // Crisp inline SVG glyphs rendered inside buttons
    expect(host.shadowRoot!.querySelectorAll('svg').length).toBeGreaterThanOrEqual(4);

    h.exitFullscreen();
    expect(h.ctl.getHost()).toBeNull();
    expect(h.doc.getElementById(PLAYER_RAIL_HOST_ID)).toBeNull();
  });

  it('unmounts on ads, Shorts, miniplayer, and when the toolbar is disabled', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    expect(h.ctl.getHost()).not.toBeNull();

    // Ad showing -> unmounts
    h.player.classList.add('ad-showing');
    h.triggerClassMutation();
    expect(h.ctl.getHost()).toBeNull();

    // Ad ends -> remounts automatically
    h.player.classList.remove('ad-showing');
    h.triggerClassMutation();
    expect(h.ctl.getHost()).not.toBeNull();

    // Miniplayer -> unmounts
    h.player.classList.add('ytp-miniplayer-active');
    h.triggerClassMutation();
    expect(h.ctl.getHost()).toBeNull();
    h.player.classList.remove('ytp-miniplayer-active');
    h.triggerClassMutation();
    expect(h.ctl.getHost()).not.toBeNull();

    // Shorts SPA navigation -> unmounts
    h.setPathname('/shorts/xyz12345');
    h.ctl.handleNavigation();
    expect(h.ctl.getHost()).toBeNull();
    h.setPathname('/watch');
    h.ctl.handleNavigation();
    expect(h.ctl.getHost()).not.toBeNull();

    h.setSettings({ inPageHudEnabled: false });
    h.ctl.render();
    expect(h.ctl.getHost()).not.toBeNull();
    h.setSettings({ playerToolbarMode: 'off' });
    h.ctl.render();
    expect(h.ctl.getHost()).toBeNull();
  });

  it('supports mouse movement and always-visible modes outside fullscreen', () => {
    vi.useFakeTimers();
    const h = createHarness({ settings: { playerToolbarMode: 'all', playerToolbarVisibility: 'movement' } });
    try {
      h.ctl.init();
      const host = h.ctl.getHost()!;
      expect(host.dataset.autohide).toBe('true');
      h.player.dispatch('mousemove');
      expect(host.dataset.autohide).toBe('false');
      vi.advanceTimersByTime(2000);
      h.player.dispatch('mousemove');
      vi.advanceTimersByTime(2000);
      expect(host.dataset.autohide).toBe('false');
      vi.advanceTimersByTime(1000);
      expect(host.dataset.autohide).toBe('true');
      h.player.classList.add('ytp-autohide');
      h.setSettings({ playerToolbarVisibility: 'always' });
      h.ctl.render();
      expect(host.dataset.autohide).toBe('false');
    } finally {
      h.ctl.dispose();
      vi.useRealTimers();
    }
  });

  it('fades with .ytp-autohide when idle, but stays visible while a popover is open', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    const host = h.ctl.getHost() as unknown as FakeEl;
    expect(host.dataset.autohide).toBe('false');

    // YouTube auto-hides controls
    h.player.classList.add('ytp-autohide');
    h.triggerClassMutation();
    expect(host.dataset.autohide).toBe('true');
    expect(host.getAttribute('aria-hidden')).toBe('true');

    // Open Chapters popover -> must stay visible even while .ytp-autohide is set
    const chaptersBtn = host.shadowRoot!.querySelector('[data-cm-rail-id="chapters"]')!;
    chaptersBtn.click();
    expect(h.ctl.getOpenPopover()).toBe('chapters');
    expect(host.dataset.autohide).toBe('false');
    expect(host.getAttribute('aria-hidden')).toBeNull();

    // Close popover with Escape -> re-syncs to autohide=true
    h.doc.dispatchDocEvent('keydown', { key: 'Escape' });
    expect(h.ctl.getOpenPopover()).toBeNull();
    expect(host.dataset.autohide).toBe('true');
  });
});

describe('fullscreen player rail: popovers, actions & resize', () => {
  it('opens Chapters popover with active highlight, priority/skip badges, and seeks on click', () => {
    const h = createHarness({ currentTimeSec: 70 });
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    const chaptersBtn = shadow.querySelector('[data-cm-rail-id="chapters"]')!;
    expect(chaptersBtn.classList.contains('cm-rail-btn--mint')).toBe(true);
    expect(chaptersBtn.title).toContain('Core Architecture');
    expect(chaptersBtn.getAttribute('aria-expanded')).toBe('false');

    chaptersBtn.click();
    expect(h.ctl.getOpenPopover()).toBe('chapters');
    expect(shadow.querySelector('[data-cm-rail-id="chapters"]')!.getAttribute('aria-expanded')).toBe('true');

    const rows = shadow.querySelectorAll('.cm-ch-row');
    expect(rows).toHaveLength(4);
    expect(rows[1]!.classList.contains('active')).toBe(true);
    expect(rows[1]!.getAttribute('aria-current')).toBe('true');
    expect(rows[1]!.textContent).toContain('Priority');
    expect(rows[2]!.classList.contains('is-skip')).toBe(true);
    expect(rows[2]!.textContent).toContain('Skip');

    // Click chapter 4 -> seeks & closes popover
    rows[3]!.click();
    expect(h.onSeek).toHaveBeenCalledWith(240);
    expect(h.ctl.getOpenPopover()).toBeNull();
  });

  it('opens Speed popover reusing buildSpeedMenuContent and closes cleanly on selection', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    shadow.querySelector('[data-cm-rail-id="speed"]')!.click();
    expect(h.ctl.getOpenPopover()).toBe('speed');
    expect(h.buildSpeedMenu).toHaveBeenCalledTimes(1);

    const rollingItem = shadow.querySelector('[data-cm-rail-id="speed:window"]')!;
    rollingItem.click();
    expect(h.ctl.getOpenPopover()).toBeNull();
    // Updated badge reflects Smart Pace Rolling mode
    expect(shadow.querySelector('[data-cm-rail-id="speed"]')!.textContent).toContain('Roll');
  });

  it('opens Skips popover to toggle auto-skip and skip upcoming or jump passed segments', () => {
    const h = createHarness({ currentTimeSec: 70 });
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    const skipsBtn = shadow.querySelector('[data-cm-rail-id="skips"]')!;
    expect(skipsBtn.textContent).toContain('2');
    skipsBtn.click();
    expect(h.ctl.getOpenPopover()).toBe('skips');

    // Toggle auto-skip ignored chapters
    const toggle = shadow.querySelector('[data-cm-rail-id="skips:autoskip"]')!;
    toggle.click();
    expect(h.onToggleAutoSkip).toHaveBeenCalledTimes(1);

    // Upcoming segment -> performSkip to endTime
    const upcomingRow = shadow.querySelector('[data-cm-rail-id="seg:seg-upcoming"]')!;
    expect(upcomingRow.textContent).toContain('AI Sponsor');
    expect(upcomingRow.textContent).toContain('Skip');
    upcomingRow.click();
    expect(h.onPerformSkip).toHaveBeenCalledWith(70, 225, 'Skipped AI Sponsor', 'segment', 'seg-upcoming');
    expect(h.ctl.getOpenPopover()).toBeNull();

    // Passed segment -> seeks to startTime
    shadow.querySelector('[data-cm-rail-id="skips"]')!.click();
    const pastRow = shadow.querySelector('[data-cm-rail-id="seg:seg-past"]')!;
    pastRow.click();
    expect(h.onSeek).toHaveBeenCalledWith(5);
  });

  it('executes 1-click Skip chapter and 1-click Undo', () => {
    const h = createHarness({ currentTimeSec: 70 });
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    // Skip chapter
    shadow.querySelector('[data-cm-rail-id="next"]')!.click();
    expect(h.onPerformSkip).toHaveBeenCalledWith(70, 180, 'Skipped "Core Architecture"', 'chapter', 'c2');

    // Re-render now shows gold Undo button
    h.ctl.render();
    const undoBtn = shadow.querySelector('[data-cm-rail-id="undo"]')!;
    expect(undoBtn).not.toBeNull();
    expect(undoBtn.classList.contains('cm-rail-btn--gold')).toBe(true);
    undoBtn.click();
    expect(h.onUndoLastSkip).toHaveBeenCalledTimes(1);
  });

  it('opens Snap mode menu and triggers selected capture mode', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    shadow.querySelector('[data-cm-rail-id="snap"]')!.click();
    expect(h.ctl.getOpenPopover()).toBe('snap');
    const ocrBtn = shadow.querySelector('[data-cm-rail-id="snap:ocr"]')!;
    expect(ocrBtn.textContent).toContain('OCR');
    ocrBtn.click();
    expect(h.onTriggerSnap).toHaveBeenCalledWith('ocr');
    expect(h.ctl.getOpenPopover()).toBeNull();
  });

  it('handles More menu items (highlight, peak, panel, collapse/expand) and ResizeObserver truncation', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    // Narrow player via ResizeObserver -> Snap moves into More overflow
    h.triggerResize(500);
    expect(shadow.querySelector('[data-cm-rail-id="snap"]')).toBeNull();

    shadow.querySelector('[data-cm-rail-id="more"]')!.click();
    expect(shadow.querySelector('[data-cm-rail-id="more:snap"]')).not.toBeNull();
    expect(shadow.querySelector('[data-cm-rail-id="more:highlight"]')).not.toBeNull();
    expect(shadow.querySelector('[data-cm-rail-id="more:peak"]')).not.toBeNull();

    // Open side panel
    shadow.querySelector('[data-cm-rail-id="more:panel"]')!.click();
    expect(h.onOpenSidePanel).toHaveBeenCalledTimes(1);

    // Collapse toolbar -> shrinks to single expand button
    shadow.querySelector('[data-cm-rail-id="more"]')!.click();
    shadow.querySelector('[data-cm-rail-id="more:collapse"]')!.click();
    expect(h.ctl.isCollapsed()).toBe(true);
    const expandBtn = shadow.querySelector('[data-cm-rail-id="expand"]')!;
    expect(expandBtn).not.toBeNull();

    // Expand restores full pill
    expandBtn.click();
    expect(h.ctl.isCollapsed()).toBe(false);
    expect(shadow.querySelector('[data-cm-rail-id="chapters"]')).not.toBeNull();
  });

  it('updates active chapter in place on playback tick without closing open Chapters popover', () => {
    const h = createHarness({ currentTimeSec: 10 });
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    shadow.querySelector('[data-cm-rail-id="chapters"]')!.click();
    expect(h.ctl.getOpenPopover()).toBe('chapters');
    expect(shadow.querySelectorAll('.cm-ch-row')[0]!.classList.contains('active')).toBe(true);

    h.setCurrentTime(95);
    h.ctl.updateActiveOnly();
    expect(h.ctl.getOpenPopover()).toBe('chapters');
    expect(shadow.querySelectorAll('.cm-ch-row')[0]!.classList.contains('active')).toBe(false);
    expect(shadow.querySelectorAll('.cm-ch-row')[1]!.classList.contains('active')).toBe(true);
    expect(shadow.querySelector('[data-cm-rail-id="chapters"]')!.title).toContain('Core Architecture');
  });
});

describe('fullscreen player rail: event isolation, Escape & cleanup', () => {
  it('stops propagation of clicks, double-clicks, pointer and shortcut keys so YouTube player never fires', () => {
    const h = createHarness();
    const playerClick = vi.fn();
    const playerDblClick = vi.fn();
    const playerPointerDown = vi.fn();
    const docKeydown = vi.fn();
    h.player.addEventListener('click', playerClick);
    h.player.addEventListener('dblclick', playerDblClick);
    h.player.addEventListener('pointerdown', playerPointerDown);
    h.doc.addEventListener('keydown', docKeydown);

    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;
    const chaptersBtn = shadow.querySelector('[data-cm-rail-id="chapters"]')!;

    chaptersBtn.click();
    chaptersBtn.dispatch('dblclick');
    chaptersBtn.dispatch('pointerdown');
    chaptersBtn.dispatch('keydown', { key: ' ' });
    chaptersBtn.dispatch('keydown', { key: 'k' });
    chaptersBtn.dispatch('keydown', { key: 'f' });

    expect(playerClick).not.toHaveBeenCalled();
    expect(playerDblClick).not.toHaveBeenCalled();
    expect(playerPointerDown).not.toHaveBeenCalled();
    expect(docKeydown).not.toHaveBeenCalled();
  });

  it('closes popover and restores focus on Escape without leaking to fullscreen exit, and passes Escape through when closed', () => {
    const h = createHarness();
    const playerKeydown = vi.fn();
    h.player.addEventListener('keydown', playerKeydown);

    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    // Open Chapters popover
    shadow.querySelector('[data-cm-rail-id="chapters"]')!.click();
    expect(h.ctl.getOpenPopover()).toBe('chapters');

    // Escape inside popover -> closes, restores focus to trigger, stops propagation
    const popover = shadow.querySelector('[data-rail-popover="chapters"]')!;
    const escEv = popover.dispatch('keydown', { key: 'Escape' });
    expect(escEv.defaultPrevented).toBe(true);
    expect(escEv.propagationStopped).toBe(true);
    expect(h.ctl.getOpenPopover()).toBeNull();
    expect(shadow.activeElement?.dataset.cmRailId).toBe('chapters');
    expect(playerKeydown).not.toHaveBeenCalled();

    // Escape when no popover is open -> not blocked so user can exit fullscreen
    const chaptersBtn = shadow.querySelector('[data-cm-rail-id="chapters"]')!;
    const escClosed = chaptersBtn.dispatch('keydown', { key: 'Escape' });
    expect(escClosed.defaultPrevented).toBe(false);
    expect(playerKeydown).toHaveBeenCalledTimes(1);
  });

  it('closes open popover on outside pointerdown', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    const shadow = h.ctl.getShadow() as unknown as FakeShadowRoot;

    shadow.querySelector('[data-cm-rail-id="more"]')!.click();
    expect(h.ctl.getOpenPopover()).toBe('more');

    // Outside click on player closes popover
    h.player.dispatch('pointerdown');
    expect(h.ctl.getOpenPopover()).toBeNull();
  });

  it('cleans up observers, listeners and host on dispose()', () => {
    const h = createHarness();
    h.ctl.init();
    h.enterFullscreen();
    expect(h.ctl.getHost()).not.toBeNull();

    h.ctl.dispose();
    expect(h.ctl.getHost()).toBeNull();
    expect(h.mutationCallbacks.every((m) => m.disconnected)).toBe(true);
    expect(h.resizeCallbacks.every((r) => r.disconnected)).toBe(true);

    // Subsequent fullscreenchange after dispose does nothing
    h.enterFullscreen();
    expect(h.ctl.getHost()).toBeNull();
  });

  it('is wired into youtube-content lifecycle and teardown', () => {
    const src = readFileSync(new URL('../src/content/youtube-content.ts', import.meta.url), 'utf8') as string;
    expect(src).toContain('initFullscreenPlayerRail()');
    expect(src).toContain('handleFullscreenRailNavigation()');
    expect(src).toContain('syncFullscreenPlayerRail()');
    const stop = src.slice(src.indexOf('contentLifecycle.onStop('));
    expect(stop).toContain('disposeFullscreenPlayerRail()');
  });
});
