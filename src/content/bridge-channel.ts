/**
 * S-2: private channel between the MAIN-world script (main-world.ts, document_start) and the
 * isolated content script (youtube-content.ts, document_idle).
 *
 * Handshake:
 *  1. The isolated script creates a MessageChannel, keeps port1 and sends port2 to the page with
 *     ONE window.postMessage({ source: 'chaptermind-isolated', type: HANDSHAKE_TYPE, v }).
 *  2. The MAIN script registered a capture-phase window 'message' listener at document_start,
 *     before any page script could register one. It claims the FIRST valid offer, calls
 *     stopImmediatePropagation() so later page listeners never see the event (or its port),
 *     and answers HANDSHAKE_ACK on the private port.
 *  3. All further traffic runs over the two ports. Plain window 'message' events are no longer
 *     trusted by either side. Every message is still shape/size-validated (bridge-validate.ts).
 *
 * This file holds the two endpoint state machines with no DOM access so they can be unit-tested
 * with fake ports. The DOM wiring lives in main-world.ts and youtube-content.ts.
 */
import {
  BRIDGE_PROTOCOL_VERSION,
  HANDSHAKE_ACK_TYPE,
  HANDSHAKE_TYPE,
  isHandshakeAck,
  isHandshakeOffer,
  validateIsolatedWorldMessage,
  validateMainWorldMessage,
  type IsolatedWorldMessage,
  type MainWorldMessage,
} from '../shared/bridge-validate';

/** The part of MessagePort the endpoints use. */
export interface PortLike {
  postMessage(message: unknown): void;
  close?(): void;
}

export function buildHandshakeOffer() {
  return { source: 'chaptermind-isolated', type: HANDSHAKE_TYPE, v: BRIDGE_PROTOCOL_VERSION } as const;
}

type OutgoingIsolated = IsolatedWorldMessage & { source: 'chaptermind-isolated' };
type OutgoingMain =
  | { source: 'chaptermind-main'; type: 'CHAPTERMIND_VIDEO_DATA'; payload: unknown }
  | { source: 'chaptermind-main'; type: 'CHAPTERMIND_TRANSCRIPT_RESULT'; payload: unknown };

export type IsolatedEndpointState = 'pending' | 'open' | 'failed';

/** Max messages buffered before the ACK; older ones are dropped first. */
export const MAX_PENDING_MESSAGES = 32;

/**
 * Isolated side. Owns port1. Buffers requests until the MAIN script acknowledges, then flushes
 * them in order. Never accepts data before the ACK.
 */
export class IsolatedBridgeEndpoint {
  state: IsolatedEndpointState = 'pending';
  private queue: OutgoingIsolated[] = [];

  constructor(
    private readonly port: PortLike,
    private readonly onMessage: (msg: MainWorldMessage) => void
  ) {}

  send(msg: IsolatedWorldMessage): void {
    if (this.state === 'failed') return;
    const out = { ...msg, source: 'chaptermind-isolated' } as OutgoingIsolated;
    if (this.state === 'pending') {
      this.queue.push(out);
      if (this.queue.length > MAX_PENDING_MESSAGES) this.queue.shift();
      return;
    }
    this.port.postMessage(out);
  }

  /** Feed every message that arrives on port1. Returns the validated message, if any. */
  handlePortMessage(data: unknown): MainWorldMessage | null {
    if (this.state === 'failed') return null;
    if (this.state === 'pending') {
      if (!isHandshakeAck(data)) return null;
      this.state = 'open';
      const queued = this.queue;
      this.queue = [];
      for (const msg of queued) this.port.postMessage(msg);
      return null;
    }
    const valid = validateMainWorldMessage(data);
    if (valid) this.onMessage(valid);
    return valid;
  }

  /** No ACK in time (MAIN script missing, or a page script claimed the handshake first). */
  fail(): void {
    if (this.state !== 'pending') return;
    this.state = 'failed';
    this.queue = [];
    this.port.close?.();
  }
}

export type MainEndpointState = 'waiting' | 'claimed';
export type OfferResult = 'claimed' | 'ignored' | 'already-claimed';

/**
 * MAIN side. Claims the first valid handshake offer that carries exactly one port, then talks
 * only over that port. Later offers are refused (their port is closed).
 */
export class MainBridgeEndpoint {
  state: MainEndpointState = 'waiting';
  private port: PortLike | null = null;

  /**
   * Feed a window 'message' event that already passed the source/origin check.
   * 'ignored' means the event is not a handshake at all; the caller should leave it alone.
   * For 'claimed' and 'already-claimed' the caller should stop the event's propagation.
   */
  offer(data: unknown, ports: readonly PortLike[]): OfferResult {
    if (!isHandshakeOffer(data) || ports.length !== 1) return 'ignored';
    const port = ports[0] as PortLike;
    if (this.state === 'claimed') {
      port.close?.();
      return 'already-claimed';
    }
    this.state = 'claimed';
    this.port = port;
    port.postMessage({ source: 'chaptermind-main', type: HANDSHAKE_ACK_TYPE, v: BRIDGE_PROTOCOL_VERSION });
    return 'claimed';
  }

  /** Feed every message that arrives on the claimed port. */
  handlePortMessage(data: unknown): IsolatedWorldMessage | null {
    if (this.state !== 'claimed') return null;
    return validateIsolatedWorldMessage(data);
  }

  /** Returns false (and drops the message) before the handshake. */
  send(msg: OutgoingMain): boolean {
    if (!this.port) return false;
    this.port.postMessage(msg);
    return true;
  }
}
