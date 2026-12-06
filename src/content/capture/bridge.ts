import type { IsolatedWorldMessage } from '../../shared/bridge-validate';
import { IsolatedBridgeEndpoint, buildHandshakeOffer } from '../bridge-channel';
import { IS_HEADLESS_TAB, state } from '../state';
import { broadcastStateToPanel } from '../runtime';
import { renderInPageStrip } from '../hud/strip';
import { maybeReportHeadlessCapture } from './headless';
import { handleMainWorldMessage } from './main-world-messages';

// S-2 handshake: the only window.postMessage left hands port2 to the MAIN-world script, which
// claims it at its document_start listener and answers on the port. See bridge-channel.ts.
const BRIDGE_ACK_TIMEOUT_MS = 5000;
const bridgeChannel = new MessageChannel();
export const mainBridge = new IsolatedBridgeEndpoint(bridgeChannel.port1, handleMainWorldMessage);

/** Posts the handshake offer and starts waiting for the ACK. Called once by youtube-content.ts. */
export function startBridgeHandshake() {
  bridgeChannel.port1.onmessage = (e: MessageEvent) => {
    mainBridge.handlePortMessage(e.data);
  };
  window.postMessage(buildHandshakeOffer(), window.location.origin, [bridgeChannel.port2]);
  armBridgeAckTimeout();
}

/** No ACK in time: say "unavailable", but keep waiting for a late ACK (see bridge-channel.ts). */
export function armBridgeAckTimeout() {
  window.setTimeout(() => {
    if (mainBridge.timeOut()) markBridgeUnavailable();
  }, BRIDGE_ACK_TIMEOUT_MS);
}

export function sendToMainWorld(msg: IsolatedWorldMessage) {
  mainBridge.send(msg);
}

/** No MAIN-world answer: say so instead of showing "loading" forever. */
export function markBridgeUnavailable() {
  if (state.transcriptStatus !== 'loading') return;
  state.transcriptStatus = 'unavailable';
  state.transcriptError = 'ChapterMind could not connect to this page. Reload the tab and try again.';
  if (IS_HEADLESS_TAB) {
    maybeReportHeadlessCapture();
    return;
  }
  renderInPageStrip();
  broadcastStateToPanel(true);
}
