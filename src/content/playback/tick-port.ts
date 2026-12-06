/**
 * Content side of the `cm-playback` port (#26, A-4). The side panel opens it with
 * `chrome.tabs.connect(tabId, { name: 'cm-playback' })`. Every accepted port gets small
 * PlaybackTick messages. The periodic full-state broadcast is only thinned out while a port from
 * this extension's side panel page is open (see isSidePanelSender); a port from any other page
 * gets ticks but never suppresses broadcasts. With no port open nothing is sent over ports and
 * the legacy broadcasts run unchanged.
 */
import {
  PLAYBACK_PORT_NAME,
  SIDE_PANEL_PATH,
  createTickGate,
  gateTick,
  type PlaybackTick,
} from '../../shared/playback-tick';

type Port = chrome.runtime.Port;

export interface TickPortHub {
  /** Register a port from runtime.onConnect; ignores other names / foreign senders. Returns true if accepted. */
  accept(port: Port): boolean;
  hasPort(): boolean;
  /** True while at least one accepted port comes from the side panel page. */
  hasPanelPort(): boolean;
  /**
   * Offer a tick (throttled/diffed internally, sent to every port). Returns true only when a
   * side-panel port is open, i.e. the caller may thin out the time-only full broadcast; false
   * otherwise (caller must broadcast as before).
   */
  offer(tick: PlaybackTick, now: number): boolean;
  /** Forget throttle state, e.g. after a video change, so the next tick goes out at once. */
  reset(): void;
  /** Disconnect and drop every port (navigation away / teardown). */
  closeAll(): void;
}

export interface TickPortHubOptions {
  /** chrome.runtime.getURL(SIDE_PANEL_PATH); without it no port counts as the side panel. */
  panelUrl?: string;
  /** Called after each accepted port (the caller sends one full broadcast so the new panel is current). */
  onPortConnected?: (port: Port) => void;
}

/**
 * Is this port's sender the extension's side panel page? It must be this extension, have no tab
 * (the same page opened in a normal tab is not the side panel) and load exactly the panel URL.
 * Which window's panel it is cannot be told from here: see FULL_BROADCAST_SAFETY_MS.
 */
export function isSidePanelSender(
  sender: chrome.runtime.MessageSender | undefined,
  extensionId: string | undefined,
  panelUrl: string | undefined
): boolean {
  if (!sender || !extensionId || !panelUrl) return false;
  if (sender.id !== extensionId || sender.tab) return false;
  return (sender.url ?? '').split(/[?#]/)[0] === panelUrl;
}

export function createTickPortHub(extensionId: string | undefined, options: TickPortHubOptions = {}): TickPortHub {
  const ports = new Set<Port>();
  const panelPorts = new Set<Port>();
  let gate = createTickGate();

  function drop(port: Port) {
    ports.delete(port);
    panelPorts.delete(port);
    if (ports.size === 0) gate = createTickGate();
  }

  return {
    accept(port) {
      if (port.name !== PLAYBACK_PORT_NAME) return false;
      if (extensionId && port.sender?.id && port.sender.id !== extensionId) {
        port.disconnect();
        return false;
      }
      ports.add(port);
      if (isSidePanelSender(port.sender, extensionId, options.panelUrl)) panelPorts.add(port);
      gate = createTickGate(); // a new listener gets the next tick immediately
      port.onDisconnect.addListener(() => {
        void chrome.runtime?.lastError; // read to silence "unchecked lastError"
        drop(port);
      });
      try {
        options.onPortConnected?.(port);
      } catch {
        /* a failed broadcast must not reject the port */
      }
      return true;
    },
    hasPort() {
      return ports.size > 0;
    },
    hasPanelPort() {
      return panelPorts.size > 0;
    },
    offer(tick, now) {
      if (ports.size === 0) return false;
      if (gateTick(gate, tick, now)) {
        for (const port of [...ports]) {
          try {
            port.postMessage(tick);
          } catch {
            drop(port); // port closed under us
          }
        }
      }
      return panelPorts.size > 0;
    },
    reset() {
      gate = createTickGate();
    },
    closeAll() {
      for (const port of [...ports]) {
        try {
          port.disconnect();
        } catch {
          /* already gone */
        }
      }
      ports.clear();
      panelPorts.clear();
      gate = createTickGate();
    },
  };
}

let hub: TickPortHub | null = null;

/** Module singleton used by the tick loop (null until initPlaybackTickPort runs). */
export function playbackTickHub(): TickPortHub | null {
  return hub;
}

/**
 * Register the onConnect listener once (call from youtube-content.ts, not in headless tabs).
 * `onPortConnected` should send one full state broadcast.
 */
export function initPlaybackTickPort(
  runtime: Pick<typeof chrome.runtime, 'onConnect' | 'id' | 'getURL'> = chrome.runtime,
  onPortConnected?: () => void
) {
  if (hub) return hub;
  let panelUrl: string | undefined;
  try {
    panelUrl = runtime.getURL(SIDE_PANEL_PATH);
  } catch {
    panelUrl = undefined;
  }
  const h = createTickPortHub(runtime.id, { panelUrl, onPortConnected: onPortConnected ? () => onPortConnected() : undefined });
  hub = h;
  runtime.onConnect.addListener((port) => {
    h.accept(port);
  });
  window.addEventListener('pagehide', () => h.closeAll());
  return h;
}

/** Offer a tick through the singleton; false unless a side-panel port is open (legacy path). */
export function offerPlaybackTick(tick: PlaybackTick, now = Date.now()): boolean {
  return hub ? hub.offer(tick, now) : false;
}
