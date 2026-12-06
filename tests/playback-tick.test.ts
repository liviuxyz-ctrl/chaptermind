import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FULL_BROADCAST_SAFETY_MS,
  PLAYBACK_PORT_NAME,
  TICK_HEARTBEAT_MS,
  TICK_MIN_INTERVAL_MS,
  activePlanSegmentId,
  buildPlaybackTick,
  createTickGate,
  gateTick,
  parsePlaybackTick,
  shouldSendPeriodicFullBroadcast,
  tickChanged,
  type PlaybackTick,
} from '../src/shared/playback-tick';
import { createTickPortHub, offerPlaybackTick, playbackTickHub } from '../src/content/playback/tick-port';
import { connectPlaybackPort } from '../src/sidepanel/playback-port';
import type { WatchPlan } from '../src/shared/watch-plan';

function tick(over: Partial<PlaybackTick> = {}): PlaybackTick {
  return {
    type: 'PLAYBACK_TICK',
    videoId: 'v1',
    currentTimeSec: 10,
    playbackRate: 1,
    paused: false,
    userBaseRate: 1,
    activePlanSegmentId: null,
    ...over,
  };
}

type Fn = (...a: unknown[]) => void;
function fakePort(name = PLAYBACK_PORT_NAME, senderId = 'ext') {
  const msgListeners: Fn[] = [];
  const discListeners: Fn[] = [];
  const port = {
    name,
    sender: { id: senderId },
    posted: [] as unknown[],
    disconnected: false,
    postMessage: vi.fn((m: unknown) => port.posted.push(m)),
    disconnect: vi.fn(() => {
      port.disconnected = true;
    }),
    onMessage: { addListener: (f: Fn) => msgListeners.push(f) },
    onDisconnect: { addListener: (f: Fn) => discListeners.push(f) },
    /** Simulate the other side. */
    emitMessage: (m: unknown) => msgListeners.forEach((f) => f(m)),
    emitDisconnect: () => discListeners.forEach((f) => f()),
  };
  return port;
}

beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: { lastError: undefined } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('pure tick helpers', () => {
  it('finds the active plan segment for the same video only', () => {
    const plan = {
      videoId: 'v1',
      segments: [
        { id: 'a', startSec: 0, endSec: 30 },
        { id: 'b', startSec: 30, endSec: 60 },
      ],
    } as unknown as WatchPlan;
    expect(activePlanSegmentId(plan, 'v1', 30)).toBe('b');
    expect(activePlanSegmentId(plan, 'v1', 99)).toBeNull();
    expect(activePlanSegmentId(plan, 'v2', 10)).toBeNull();
    expect(
      buildPlaybackTick({ meta: { videoId: 'v1' } as never, currentTimeSec: 5, paused: true, playbackRate: 1.5, userBaseRate: 1.25, activeWatchPlan: plan })
    ).toEqual(tick({ currentTimeSec: 5, paused: true, playbackRate: 1.5, userBaseRate: 1.25, activePlanSegmentId: 'a' }));
  });

  it('diffs ticks', () => {
    expect(tickChanged(null, tick())).toBe(true);
    expect(tickChanged(tick(), tick({ currentTimeSec: 10.01 }))).toBe(false);
    expect(tickChanged(tick(), tick({ currentTimeSec: 10.3 }))).toBe(true);
    expect(tickChanged(tick(), tick({ paused: true }))).toBe(true);
    expect(tickChanged(tick(), tick({ activePlanSegmentId: 'x' }))).toBe(true);
  });

  it('gate: at most 4/s, nothing when unchanged until the 1 s heartbeat', () => {
    const g = createTickGate();
    expect(gateTick(g, tick({ currentTimeSec: 0 }), 0)).toBe(true);
    expect(gateTick(g, tick({ currentTimeSec: 0.1 }), 100)).toBe(false); // throttled
    expect(gateTick(g, tick({ currentTimeSec: 0.25 }), TICK_MIN_INTERVAL_MS)).toBe(true);
    // paused: unchanged → silent until heartbeat
    expect(gateTick(g, tick({ currentTimeSec: 0.25 }), 600)).toBe(false);
    expect(gateTick(g, tick({ currentTimeSec: 0.25 }), TICK_MIN_INTERVAL_MS + TICK_HEARTBEAT_MS)).toBe(true);
    // video change bypasses the throttle
    expect(gateTick(g, tick({ videoId: 'v2' }), TICK_MIN_INTERVAL_MS + TICK_HEARTBEAT_MS + 1)).toBe(true);
  });

  it('parses only well-formed ticks', () => {
    expect(parsePlaybackTick(tick())).toEqual(tick());
    expect(parsePlaybackTick({ ...tick(), currentTimeSec: 'x' })).toBeNull();
    expect(parsePlaybackTick({ type: 'VIDEO_STATE_CHANGED' })).toBeNull();
    expect(parsePlaybackTick(null)).toBeNull();
  });
});

describe('periodic full broadcast decision', () => {
  it('without a port it is exactly the legacy >900 ms rule (unchanged behaviour)', () => {
    for (const [now, last, expected] of [
      [900, 0, false],
      [901, 0, true],
      [5000, 4500, false],
      [5000, 4000, true],
    ] as const) {
      expect(shouldSendPeriodicFullBroadcast({ portConnected: false, now, lastBroadcastAt: last })).toBe(expected);
      // signatures are ignored without a port
      expect(
        shouldSendPeriodicFullBroadcast({ portConnected: false, now, lastBroadcastAt: last, signature: 'a', lastSignature: 'b' })
      ).toBe(expected);
    }
  });

  it('with a port: skips pure time advances, sends on non-tick changes and the safety net', () => {
    const base = { portConnected: true, lastBroadcastAt: 0, signature: 's', lastSignature: 's' };
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: 5000 })).toBe(false);
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: 5000, signature: 's2' })).toBe(true);
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: 500, signature: 's2' })).toBe(false);
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: FULL_BROADCAST_SAFETY_MS })).toBe(true);
  });
});

describe('content-side port hub', () => {
  it('before any panel connects the tick loop singleton reports no port (full broadcasts as today)', () => {
    expect(playbackTickHub()).toBeNull();
    expect(offerPlaybackTick(tick(), 0)).toBe(false);
  });

  it('no port connected → offer returns false and sends nothing (legacy broadcasts keep running)', () => {
    const hub = createTickPortHub('ext');
    expect(hub.hasPort()).toBe(false);
    expect(hub.offer(tick(), 0)).toBe(false);
  });

  it('sends throttled ticks while connected and stops after disconnect', () => {
    const hub = createTickPortHub('ext');
    const port = fakePort();
    expect(hub.accept(port as never)).toBe(true);
    expect(hub.offer(tick({ currentTimeSec: 1 }), 1000)).toBe(true);
    expect(hub.offer(tick({ currentTimeSec: 1.1 }), 1100)).toBe(true); // throttled but port open
    expect(hub.offer(tick({ currentTimeSec: 1.3 }), 1250)).toBe(true);
    expect(port.posted).toHaveLength(2);
    port.emitDisconnect();
    expect(hub.hasPort()).toBe(false);
    expect(hub.offer(tick({ currentTimeSec: 5 }), 5000)).toBe(false);
    expect(port.posted).toHaveLength(2);
  });

  it('ignores other port names and foreign extension senders; closeAll disconnects', () => {
    const hub = createTickPortHub('ext');
    expect(hub.accept(fakePort('other') as never)).toBe(false);
    const foreign = fakePort(PLAYBACK_PORT_NAME, 'evil');
    expect(hub.accept(foreign as never)).toBe(false);
    expect(foreign.disconnected).toBe(true);
    const p = fakePort();
    hub.accept(p as never);
    hub.closeAll();
    expect(p.disconnected).toBe(true);
    expect(hub.hasPort()).toBe(false);
  });

  it('drops a port whose postMessage throws', () => {
    const hub = createTickPortHub('ext');
    const p = fakePort();
    p.postMessage.mockImplementation(() => {
      throw new Error('closed');
    });
    hub.accept(p as never);
    hub.offer(tick(), 0);
    expect(hub.hasPort()).toBe(false);
  });

  it('with fake timers: ~4 ticks per second while playing', () => {
    vi.useFakeTimers();
    const hub = createTickPortHub('ext');
    const p = fakePort();
    hub.accept(p as never);
    let t = 0;
    // timeupdate-ish every 100 ms for 2 s
    for (let i = 0; i <= 20; i++) {
      hub.offer(tick({ currentTimeSec: t }), Date.now());
      vi.advanceTimersByTime(100);
      t += 0.1;
    }
    expect(p.posted.length).toBeGreaterThanOrEqual(7);
    expect(p.posted.length).toBeLessThanOrEqual(9);
  });
});

describe('panel-side connectPlaybackPort', () => {
  it('connects with the port name, forwards valid ticks, and disconnects idempotently', () => {
    const port = fakePort();
    const tabs = { connect: vi.fn(() => port) };
    const onTick = vi.fn();
    const stop = connectPlaybackPort(42, onTick, { tabs: tabs as never });
    expect(tabs.connect).toHaveBeenCalledWith(42, { name: PLAYBACK_PORT_NAME });
    port.emitMessage(tick());
    port.emitMessage({ junk: true });
    expect(onTick).toHaveBeenCalledTimes(1);
    stop();
    stop();
    expect(port.disconnect).toHaveBeenCalledTimes(1);
    port.emitMessage(tick());
    expect(onTick).toHaveBeenCalledTimes(1);
  });

  it('reports remote disconnect once and survives connect throwing', () => {
    const port = fakePort();
    const onDisconnect = vi.fn();
    connectPlaybackPort(1, () => {}, { tabs: { connect: () => port } as never, onDisconnect });
    port.emitDisconnect();
    port.emitDisconnect();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    const stop = connectPlaybackPort(1, () => {}, {
      tabs: {
        connect: () => {
          throw new Error('no receiver');
        },
      } as never,
    });
    expect(() => stop()).not.toThrow();
  });
});
