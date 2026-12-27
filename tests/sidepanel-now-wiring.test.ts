/**
 * Now-tab wiring helpers: job ids and cancel detection (item 23), the playback port manager
 * (#26), the "Not saved" bar's sequence token and reply check (F4), the Ask reply classifier (F1)
 * and the novelty method / "known from" strings.
 */
import { describe, expect, it, vi } from 'vitest';
import { JobCancelled, PanelWaitTimeout, isJobCancelled, newJobId } from '../src/sidepanel/components/job-row';
import {
  MAX_RECONNECT_ATTEMPTS,
  createPlaybackPortManager,
  reconnectDelayMs,
} from '../src/sidepanel/playback-port';
import { createSequence, ephemeralFromResponse } from '../src/sidepanel/components/ephemeral-bar';
import { classifyAskVideoResponse } from '../src/sidepanel/components/ask-video';
import { S } from '../src/sidepanel/strings';
import type { PlaybackTick } from '../src/shared/playback-tick';

describe('job ids and cancel detection (item 23)', () => {
  it('makes unique ids that fit the 128-character limit', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newJobId('analyze')));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(128);
      expect(id).toMatch(/^analyze-[a-z0-9-]+$/);
    }
  });

  it('keeps the prefix safe', () => {
    expect(newJobId('pl an/<x>', 0, () => 0)).toMatch(/^planx-0-/);
    expect(newJobId('', 0, () => 0)).toMatch(/^job-0-/);
  });

  it('recognises a cancel from the panel or from the service worker, nothing else', () => {
    expect(isJobCancelled(new JobCancelled('Analyze'))).toBe(true);
    expect(isJobCancelled(new Error('Cancelled by user.'))).toBe(true);
    expect(isJobCancelled('Cancelled by user')).toBe(true);
    expect(isJobCancelled({ cancelled: true })).toBe(true);
    expect(isJobCancelled(new Error('No API key configured for openrouter'))).toBe(false);
    expect(isJobCancelled(new PanelWaitTimeout('Analyze', 1000))).toBe(false);
    expect(isJobCancelled(undefined)).toBe(false);
  });
});

function tick(videoId = 'vid00000001', t = 1): PlaybackTick {
  return {
    type: 'PLAYBACK_TICK',
    videoId,
    currentTimeSec: t,
    playbackRate: 1,
    paused: false,
    userBaseRate: null,
    activePlanSegmentId: null,
  };
}

/** A fake connect: records connections; each can deliver ticks or drop. */
function harness() {
  const conns: Array<{ tabId: number; onTick: (t: PlaybackTick) => void; drop: () => void; closed: boolean }> = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const onTick = vi.fn();
  const onStatus = vi.fn();
  const mgr = createPlaybackPortManager({
    connect: (tabId, tickCb, onDisconnect) => {
      const c = { tabId, onTick: tickCb, drop: onDisconnect, closed: false };
      conns.push(c);
      return () => {
        c.closed = true;
      };
    },
    onTick,
    onStatus,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const runTimers = () => {
    for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  };
  return { mgr, conns, timers, onTick, onStatus, runTimers };
}

describe('playback port manager (#26)', () => {
  it('connects to the target tab once and forwards ticks', () => {
    const h = harness();
    h.mgr.setTarget(7);
    h.mgr.setTarget(7);
    expect(h.conns.map((c) => c.tabId)).toEqual([7]);
    h.conns[0]!.onTick(tick());
    expect(h.onTick).toHaveBeenCalledTimes(1);
    expect(h.onStatus).toHaveBeenLastCalledWith(true);
    expect(h.mgr.connectedTabId()).toBe(7);
  });

  it('switches tabs: closes the old port, opens the new one, ignores late ticks from the old', () => {
    const h = harness();
    h.mgr.setTarget(1);
    h.mgr.setTarget(2);
    expect(h.conns[0]!.closed).toBe(true);
    expect(h.conns[1]!.tabId).toBe(2);
    h.conns[0]!.onTick(tick());
    expect(h.onTick).not.toHaveBeenCalled();
  });

  it('no YouTube tab (null) disconnects and does not reconnect', () => {
    const h = harness();
    h.mgr.setTarget(3);
    h.conns[0]!.onTick(tick());
    h.mgr.setTarget(null);
    expect(h.conns[0]!.closed).toBe(true);
    expect(h.onStatus).toHaveBeenLastCalledWith(false);
    h.runTimers();
    expect(h.conns).toHaveLength(1);
  });

  it('reconnects with back-off after a drop while the tab is still the target', () => {
    const h = harness();
    h.mgr.setTarget(5);
    h.conns[0]!.drop();
    expect(h.mgr.connectedTabId()).toBeNull();
    expect(h.timers[0]!.ms).toBe(reconnectDelayMs(1));
    h.runTimers();
    expect(h.conns).toHaveLength(2);
    expect(h.conns[1]!.tabId).toBe(5);
    // A tick resets the back-off.
    h.conns[1]!.onTick(tick());
    h.conns[1]!.drop();
    expect(h.timers[0]!.ms).toBe(reconnectDelayMs(1));
  });

  it('gives up after repeated failures until a broadcast from the tab nudges it', () => {
    const h = harness();
    h.mgr.setTarget(9);
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS + 2; i++) {
      h.conns[h.conns.length - 1]!.drop();
      h.runTimers();
    }
    const count = h.conns.length;
    expect(count).toBe(MAX_RECONNECT_ATTEMPTS + 1);
    h.mgr.nudge(4); // another tab: ignored
    expect(h.conns).toHaveLength(count);
    h.mgr.nudge(9);
    expect(h.conns).toHaveLength(count + 1);
  });

  it('a drop after the target moved does not reconnect to the old tab', () => {
    const h = harness();
    h.mgr.setTarget(1);
    const old = h.conns[0]!;
    h.mgr.setTarget(2);
    old.drop();
    h.runTimers();
    expect(h.conns.map((c) => c.tabId)).toEqual([1, 2]);
  });

  it('close() (pagehide) disconnects and cancels a pending reconnect', () => {
    const h = harness();
    h.mgr.setTarget(4);
    h.conns[0]!.drop();
    h.mgr.close();
    h.runTimers();
    expect(h.conns).toHaveLength(1);
  });

  it('a connect that fails synchronously schedules a retry instead of looping', () => {
    const timers: Array<() => void> = [];
    let calls = 0;
    const mgr = createPlaybackPortManager({
      connect: (_tabId, _tick, onDisconnect) => {
        calls++;
        onDisconnect();
        return () => {};
      },
      onTick: () => {},
      setTimer: (fn) => timers.push(fn),
      clearTimer: () => {},
    });
    mgr.setTarget(1);
    expect(calls).toBe(1);
    expect(timers).toHaveLength(1);
    expect(mgr.connectedTabId()).toBeNull();
  });

  it('back-off grows and caps at 8 s', () => {
    expect([1, 2, 3, 4, 5, 6, 10].map(reconnectDelayMs)).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
  });
});

describe('"Not saved" bar helpers (F4)', () => {
  it('only the newest request is current', () => {
    const seq = createSequence();
    const a = seq.next();
    const b = seq.next();
    expect(seq.isCurrent(a)).toBe(false);
    expect(seq.isCurrent(b)).toBe(true);
    seq.next(); // a manual show/hide
    expect(seq.isCurrent(b)).toBe(false);
  });

  it('accepts only an unsaved entry for the asked video', () => {
    const entry = { videoId: 'A', ephemeral: true, title: 't' };
    expect(ephemeralFromResponse({ ok: true, entry }, 'A')).toBe(entry);
    expect(ephemeralFromResponse({ ok: true, entry }, 'B')).toBeNull();
    expect(ephemeralFromResponse({ ok: true, entry: { videoId: 'A', title: 't' } }, 'A')).toBeNull();
    expect(ephemeralFromResponse({ ok: true, entry: null }, 'A')).toBeNull();
    expect(ephemeralFromResponse(undefined, 'A')).toBeNull();
  });
});

describe('Ask this video replies (F1)', () => {
  it('routes NO_AI_ENGINE to the set-up guidance, not to an error', () => {
    expect(classifyAskVideoResponse({ ok: false, code: 'NO_AI_ENGINE', error: 'needs an engine' })).toBe('no-engine');
    expect(classifyAskVideoResponse({ ok: true, answer: { text: 'x', citations: [] } })).toBe('answer');
    expect(classifyAskVideoResponse({ ok: false, error: 'boom' })).toBe('error');
    expect(classifyAskVideoResponse({ ok: true })).toBe('error');
    expect(classifyAskVideoResponse(undefined)).toBe('error');
  });
});

describe('novelty method line and "known from" link text', () => {
  it('names the search index, or says why the check ran on this device', () => {
    expect(S.noveltyMethod('search-index', undefined)).toMatch(/search index/);
    expect(S.noveltyMethod('provider', 'rag-disabled')).toMatch(/selected AI provider/);
    expect(S.noveltyMethod('local', 'provider-unverified')).toMatch(/No verified AI result/);
    expect(S.noveltyMethod('local', 'rag-disabled')).toBe(
      'Checked on this device, because the search index is turned off in Settings.'
    );
    expect(S.noveltyMethod('local', 'timeout')).toMatch(/did not answer in time/);
    expect(S.noveltyMethod('local', 'worker-too-old')).toMatch(/needs an update/);
    expect(S.noveltyMethod(undefined, undefined)).toBe('Checked on this device against your Library.');
    expect(S.noveltyMethod('local', 'something-new')).toBe('Checked on this device against your Library.');
  });

  it('every fallback reason is plain words (no internal names)', () => {
    for (const text of Object.values(S.noveltyFallbackReasons)) {
      expect(text).not.toMatch(/\bRAG\b|rag-|worker-too-old|_/);
    }
  });

  it('formats the known-from row', () => {
    expect(S.knownFrom('Old video', '1:05', 82)).toBe('Known from "Old video" at 1:05 · 82% similar');
    expect(S.knownFrom('Old video', '1:05')).toBe('Known from "Old video" at 1:05');
  });
});
