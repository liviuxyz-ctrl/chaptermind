import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FULL_BROADCAST_SAFETY_MS,
  PLAYBACK_PORT_NAME,
  SIDE_PANEL_PATH,
  nonTickStateSignature,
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
import {
  createTickPortHub,
  initPlaybackTickPort,
  isSidePanelSender,
  offerPlaybackTick,
  playbackTickHub,
} from '../src/content/playback/tick-port';
import { connectPlaybackPort } from '../src/sidepanel/playback-port';
import type { WatchPlan } from '../src/shared/watch-plan';
import type { ActiveVideoState } from '../src/shared/types';
// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';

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
const PANEL_URL = 'chrome-extension://ext/sidepanel.html';
function fakePort(name = PLAYBACK_PORT_NAME, senderId = 'ext', sender: Record<string, unknown> = { url: PANEL_URL }) {
  const msgListeners: Fn[] = [];
  const discListeners: Fn[] = [];
  const port = {
    name,
    sender: { id: senderId, ...sender },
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
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: 3000 })).toBe(false);
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: 3000, signature: 's2' })).toBe(true);
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: 500, signature: 's2' })).toBe(false);
    expect(shouldSendPeriodicFullBroadcast({ ...base, now: FULL_BROADCAST_SAFETY_MS })).toBe(true);
  });

  it('the safety broadcast is at most 5 s (a panel in another window may hold no port of its own)', () => {
    expect(FULL_BROADCAST_SAFETY_MS).toBeLessThanOrEqual(5000);
  });
});

describe('non-tick state signature', () => {
  const baseState = (): ActiveVideoState =>
    ({
      meta: { videoId: 'v1', durationSec: 600 },
      currentTimeSec: 0,
      paused: false,
      youtubeChapters: [
        { id: 'c1', title: 'Intro', startTime: 0, endTime: 60 },
        { id: 'c2', title: 'Main', startTime: 60, endTime: 600 },
      ],
      sponsorSegments: [{ uuid: 's1', startTime: 10, endTime: 20, disabled: false }],
      aiSponsors: [],
      transcript: [],
      transcriptStatus: 'ready',
      transcriptVerification: { ok: true, confidence: 'verified', overlapRatio: 1 },
      protectedSpans: [{ id: 'p1', startSec: 100, endSec: 160 }],
      activeWatchPlan: {
        videoId: 'v1',
        budgetSec: 300,
        segments: [
          { id: 'g1', startSec: 0, endSec: 100, action: 'focus', protected: false },
          { id: 'g2', startSec: 100, endSec: 600, action: 'normal', protected: false },
        ],
      },
      kbEntry: null,
    }) as unknown as ActiveVideoState;

  it('changes for same-count edits and for transcriptError / verification.ok', () => {
    const sig = nonTickStateSignature(baseState());
    expect(nonTickStateSignature(baseState())).toBe(sig);
    const edits: Array<[string, (s: any) => void]> = [
      ['protected span moved', (s) => (s.protectedSpans[0].startSec = 110)],
      ['plan segment retimed', (s) => (s.activeWatchPlan.segments[0].endSec = 90)],
      ['plan segment action changed', (s) => (s.activeWatchPlan.segments[1].action = 'skip')],
      ['chapter retimed', (s) => (s.youtubeChapters[1].startTime = 61)],
      ['chapter renamed', (s) => (s.youtubeChapters[0].title = 'Opening')],
      ['sponsor segment retimed', (s) => (s.sponsorSegments[0].endTime = 25)],
      ['transcriptError set', (s) => (s.transcriptError = 'Transcript capture failed: boom')],
      ['verification.ok flipped', (s) => (s.transcriptVerification.ok = false)],
    ];
    for (const [name, edit] of edits) {
      const s = baseState();
      edit(s);
      expect(nonTickStateSignature(s), name).not.toBe(sig);
    }
    // a pure time advance is not a change
    expect(nonTickStateSignature({ ...baseState(), currentTimeSec: 99 })).toBe(sig);
  });
});

describe('content-side port hub', () => {
  it('before any panel connects the tick loop singleton reports no port (full broadcasts as today)', () => {
    expect(playbackTickHub()).toBeNull();
    expect(offerPlaybackTick(tick(), 0)).toBe(false);
  });

  it('no port connected → offer returns false and sends nothing (legacy broadcasts keep running)', () => {
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
    expect(hub.hasPort()).toBe(false);
    expect(hub.offer(tick(), 0)).toBe(false);
  });

  it('sends throttled ticks while connected and stops after disconnect', () => {
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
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
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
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
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
    const p = fakePort();
    p.postMessage.mockImplementation(() => {
      throw new Error('closed');
    });
    hub.accept(p as never);
    hub.offer(tick(), 0);
    expect(hub.hasPort()).toBe(false);
  });

  it('only a port from this extension’s side panel page (no tab) suppresses broadcasts; others still get ticks', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['no url', {}],
      ['options page', { url: 'chrome-extension://ext/options.html' }],
      ['panel page opened in a normal tab', { url: PANEL_URL, tab: { id: 7 } }],
      ['other extension origin with the same path', { url: 'chrome-extension://other/sidepanel.html' }],
    ];
    for (const [name, sender] of cases) {
      const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
      const p = fakePort(PLAYBACK_PORT_NAME, 'ext', sender);
      expect(hub.accept(p as never), name).toBe(true);
      expect(hub.offer(tick(), 0), name).toBe(false); // caller keeps the legacy broadcasts
      expect(p.posted, name).toHaveLength(1);
      expect(hub.hasPanelPort(), name).toBe(false);
    }
    expect(isSidePanelSender({ id: 'ext', url: `${PANEL_URL}?tab=3` }, 'ext', PANEL_URL)).toBe(true);
    expect(isSidePanelSender({ id: 'ext', url: PANEL_URL }, 'ext', undefined)).toBe(false);
    // Once the side panel connects too, broadcasts may be thinned; when it leaves, they resume.
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
    hub.accept(fakePort(PLAYBACK_PORT_NAME, 'ext', { url: 'chrome-extension://ext/options.html' }) as never);
    const panel = fakePort();
    hub.accept(panel as never);
    expect(hub.offer(tick(), 0)).toBe(true);
    panel.emitDisconnect();
    expect(hub.offer(tick({ currentTimeSec: 20 }), 2000)).toBe(false);
  });

  it('calls onPortConnected once per accepted port (one full broadcast on connect)', () => {
    const onPortConnected = vi.fn();
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL, onPortConnected });
    hub.accept(fakePort('other') as never);
    hub.accept(fakePort(PLAYBACK_PORT_NAME, 'evil') as never);
    expect(onPortConnected).not.toHaveBeenCalled();
    hub.accept(fakePort() as never);
    hub.accept(fakePort() as never);
    expect(onPortConnected).toHaveBeenCalledTimes(2);
  });

  it('with fake timers: ~4 ticks per second while playing', () => {
    vi.useFakeTimers();
    const hub = createTickPortHub('ext', { panelUrl: PANEL_URL });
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

describe('initPlaybackTickPort (runs last: it sets the module singleton)', () => {
  it('derives the side panel URL from manifest side_panel.default_path and broadcasts once per new port', () => {
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8') as string);
    expect(manifest.side_panel.default_path).toBe(SIDE_PANEL_PATH);
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    let onConnect: ((p: unknown) => void) | null = null;
    const runtime = {
      id: 'ext',
      getURL: (p: string) => `chrome-extension://ext/${p}`,
      onConnect: { addListener: (f: (p: unknown) => void) => (onConnect = f) },
    };
    const broadcast = vi.fn();
    const hub = initPlaybackTickPort(runtime as never, broadcast);
    const panel = fakePort();
    onConnect!(panel);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(hub.hasPanelPort()).toBe(true);
    expect(offerPlaybackTick(tick(), 0)).toBe(true);
    expect(panel.posted).toHaveLength(1);
  });
});
