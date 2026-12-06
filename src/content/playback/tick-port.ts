/**
 * Content side of the `cm-playback` port (#26, A-4). The side panel opens it with
 * `chrome.tabs.connect(tabId, { name: 'cm-playback' })`; while at least one is open the tick loop
 * sends small PlaybackTick messages here instead of periodic full-state broadcasts. With no port
 * open nothing is sent over ports and the legacy broadcasts run unchanged.
 */
import { PLAYBACK_PORT_NAME, createTickGate, gateTick, type PlaybackTick } from '../../shared/playback-tick';

type Port = chrome.runtime.Port;

export interface TickPortHub {
  /** Register a port from runtime.onConnect; ignores other names / foreign senders. Returns true if accepted. */
  accept(port: Port): boolean;
  hasPort(): boolean;
  /**
   * Offer a tick. Returns true when a port is open (the caller may skip the time-only full
   * broadcast), false when none is (caller must broadcast as before). Throttled/diffed internally.
   */
  offer(tick: PlaybackTick, now: number): boolean;
  /** Forget throttle state, e.g. after a video change, so the next tick goes out at once. */
  reset(): void;
  /** Disconnect and drop every port (navigation away / teardown). */
  closeAll(): void;
}

export function createTickPortHub(extensionId: string | undefined): TickPortHub {
  const ports = new Set<Port>();
  let gate = createTickGate();

  function drop(port: Port) {
    ports.delete(port);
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
      gate = createTickGate(); // a new listener gets the next tick immediately
      port.onDisconnect.addListener(() => {
        void chrome.runtime?.lastError; // read to silence "unchecked lastError"
        drop(port);
      });
      return true;
    },
    hasPort() {
      return ports.size > 0;
    },
    offer(tick, now) {
      if (ports.size === 0) return false;
      if (!gateTick(gate, tick, now)) return true;
      for (const port of [...ports]) {
        try {
          port.postMessage(tick);
        } catch {
          drop(port); // port closed under us
        }
      }
      return true;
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
      gate = createTickGate();
    },
  };
}

let hub: TickPortHub | null = null;

/** Module singleton used by the tick loop (null until initPlaybackTickPort runs). */
export function playbackTickHub(): TickPortHub | null {
  return hub;
}

/** Register the onConnect listener once (call from youtube-content.ts, not in headless tabs). */
export function initPlaybackTickPort(runtime: Pick<typeof chrome.runtime, 'onConnect' | 'id'> = chrome.runtime) {
  if (hub) return hub;
  const h = createTickPortHub(runtime.id);
  hub = h;
  runtime.onConnect.addListener((port) => {
    h.accept(port);
  });
  window.addEventListener('pagehide', () => h.closeAll());
  return h;
}

/** Offer a tick through the singleton; false when no port is open (legacy path). */
export function offerPlaybackTick(tick: PlaybackTick, now = Date.now()): boolean {
  return hub ? hub.offer(tick, now) : false;
}
