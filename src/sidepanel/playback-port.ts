/**
 * Side-panel client for the `cm-playback` port (#26, A-4). Opens a port to the YouTube tab's
 * content script and forwards validated PlaybackTick messages. Reconnecting on tab change is the
 * caller's job: call the returned function, then connect to the new tab.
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
