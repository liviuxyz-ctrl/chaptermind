/**
 * Side-panel client for the `cm-playback` port (#26, A-4). Opens a port to the YouTube tab's
 * content script and forwards validated PlaybackTick messages. `connectPlaybackPort` is one
 * connection; `createPlaybackPortManager` keeps one open to whichever tab the panel follows
 * (switching on tab change, reconnecting after a drop while the tab is still the active one).
 */
import { PLAYBACK_PORT_NAME, parsePlaybackTick, type PlaybackTick } from '../shared/playback-tick';

export interface PlaybackPortOptions {
  /** Called once when the port closes from the other side (tab closed, navigated, reloaded). */
  onDisconnect?: () => void;
  /** Injectable for tests; defaults to chrome.tabs. */
  tabs?: Pick<typeof chrome.tabs, 'connect'>;
}

export function connectPlaybackPort(
  tabId: number,
  onTick: (tick: PlaybackTick) => void,
  options: PlaybackPortOptions = {}
): () => void {
  const tabs = options.tabs ?? chrome.tabs;
  let port: chrome.runtime.Port | null = null;
  let closed = false;
  try {
    port = tabs.connect(tabId, { name: PLAYBACK_PORT_NAME });
  } catch {
    // No content script in that tab (not YouTube, or not yet injected): stay on full broadcasts.
    options.onDisconnect?.();
    return () => {};
  }

  port.onMessage.addListener((raw: unknown) => {
    if (closed) return;
    const tick = parsePlaybackTick(raw);
    if (tick) onTick(tick);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime?.lastError; // "Could not establish connection" when no receiver
    if (closed) return;
    closed = true;
    port = null;
    options.onDisconnect?.();
  });

  return () => {
    if (closed) return;
    closed = true;
    try {
      port?.disconnect();
    } catch {
      /* already gone */
    }
    port = null;
  };
}

/** Delay before reconnect attempt `n` (1-based): 0.5 s, 1 s, 2 s, 4 s, then 8 s. */
export function reconnectDelayMs(attempt: number): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(8000, 500 * 2 ** (n - 1));
}

/** Attempts in a row without a single tick before the manager waits for a nudge instead. */
export const MAX_RECONNECT_ATTEMPTS = 6;

export interface PlaybackPortManagerDeps {
  connect: (tabId: number, onTick: (tick: PlaybackTick) => void, onDisconnect: () => void) => () => void;
  onTick: (tick: PlaybackTick) => void;
  /** Called with true when a port delivered its first tick, false when it closed. */
  onStatus?: (open: boolean) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface PlaybackPortManager {
  /** The tab the panel follows (null: no YouTube tab). Reconnects only when it changes. */
  setTarget(tabId: number | null): void;
  /** A full broadcast arrived from `tabId`: if that is the target and no port is open, try again now. */
  nudge(tabId: number): void;
  /** Disconnects and stops reconnecting (pagehide). */
  close(): void;
  /** Tab the open port goes to, or null. */
  connectedTabId(): number | null;
}

export function createPlaybackPortManager(deps: PlaybackPortManagerDeps): PlaybackPortManager {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let target: number | null = null;
  let connectedTo: number | null = null;
  let disconnect: (() => void) | null = null;
  let timer: unknown = null;
  let attempts = 0;
  let generation = 0;
  let live = false;

  const cancelTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const drop = () => {
    const d = disconnect;
    disconnect = null;
    connectedTo = null;
    d?.();
    if (live) {
      live = false;
      deps.onStatus?.(false);
    }
  };

  const open = () => {
    cancelTimer();
    if (target === null) return;
    const tabId = target;
    const gen = ++generation;
    connectedTo = tabId;
    let closedEarly = false;
    const d = deps.connect(
      tabId,
      (tick) => {
        if (gen !== generation) return;
        attempts = 0;
        if (!live) {
          live = true;
          deps.onStatus?.(true);
        }
        deps.onTick(tick);
      },
      () => {
        if (gen !== generation) return;
        closedEarly = true;
        disconnect = null;
        connectedTo = null;
        if (live) {
          live = false;
          deps.onStatus?.(false);
        }
        scheduleReconnect(tabId);
      }
    );
    if (!closedEarly && gen === generation) disconnect = d;
  };

  const scheduleReconnect = (tabId: number) => {
    if (target !== tabId) return;
    attempts += 1;
    if (attempts > MAX_RECONNECT_ATTEMPTS) return; // wait for nudge() or a new target
    cancelTimer();
    timer = setTimer(() => {
      timer = null;
      if (target === tabId && connectedTo === null) open();
    }, reconnectDelayMs(attempts));
  };

  return {
    setTarget(tabId) {
      if (tabId === target && (connectedTo !== null || timer !== null)) return;
      cancelTimer();
      generation++;
      drop();
      target = tabId;
      attempts = 0;
      if (tabId !== null) open();
    },
    nudge(tabId) {
      if (tabId !== target || connectedTo !== null || timer !== null) return;
      attempts = 0;
      open();
    },
    close() {
      cancelTimer();
      generation++;
      drop();
      target = null;
    },
    connectedTabId: () => connectedTo,
  };
}
