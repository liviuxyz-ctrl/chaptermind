/**
 * Playback ticks over a long-lived port (roadmap #26, finding A-4).
 *
 * Full `VIDEO_STATE_CHANGED` broadcasts (whole state, transcript included) stay for real state
 * changes. The per-tick numbers below go over a `cm-playback` port from the YouTube content script
 * to the side panel, and only while a panel holds such a port open. Pure helpers live here.
 */
import type { ActiveVideoState } from './types';
import type { WatchPlan } from './watch-plan';

export const PLAYBACK_PORT_NAME = 'cm-playback';
/** Never more than ~4 ticks per second. */
export const TICK_MIN_INTERVAL_MS = 250;
/** Send even an unchanged tick after this long, so the panel knows the port is alive. */
export const TICK_HEARTBEAT_MS = 1000;
/** Time moves less than this → not a change on its own (e.g. paused, or a duplicate timeupdate). */
export const TICK_TIME_EPSILON_SEC = 0.05;
/** Legacy periodic full broadcast interval (unchanged when no port is open). */
export const FULL_BROADCAST_INTERVAL_MS = 900;
/**
 * With a side-panel port open, still send a full broadcast this often. Full broadcasts go to every
 * extension page, ticks only to panels that hold a port. The content script cannot tell which
 * window's side panel opened a port (the sender has no tab / window id, and the content script
 * does not know its own window), so a panel in another window that tracks this tab without a port
 * of its own would see the playhead only through these broadcasts. 5 s bounds how stale it gets
 * (it was 15 s) while still cutting the 900 ms legacy rate by more than 5x.
 */
export const FULL_BROADCAST_SAFETY_MS = 5_000;
/** manifest.json side_panel.default_path: ports from this page (and no tab) are the side panel. */
export const SIDE_PANEL_PATH = 'sidepanel.html';

export interface PlaybackTick {
  type: 'PLAYBACK_TICK';
  videoId: string | null;
  currentTimeSec: number;
  playbackRate: number;
  paused: boolean;
  userBaseRate: number | null;
  /** Plan segment the playhead is in (null without a plan for this video). */
  activePlanSegmentId: string | null;
}

export function activePlanSegmentId(
  plan: WatchPlan | null | undefined,
  videoId: string | null,
  timeSec: number
): string | null {
  if (!plan || !videoId || plan.videoId !== videoId) return null;
  for (const seg of plan.segments) {
    if (timeSec >= seg.startSec && timeSec < seg.endSec) return seg.id;
  }
  return null;
}

export function buildPlaybackTick(
  state: Pick<ActiveVideoState, 'meta' | 'currentTimeSec' | 'paused' | 'playbackRate' | 'userBaseRate' | 'activeWatchPlan'>
): PlaybackTick {
  const videoId = state.meta?.videoId ?? null;
  const t = Number.isFinite(state.currentTimeSec) ? state.currentTimeSec : 0;
  return {
    type: 'PLAYBACK_TICK',
    videoId,
    currentTimeSec: t,
    playbackRate: Number.isFinite(state.playbackRate) ? (state.playbackRate as number) : 1,
    paused: Boolean(state.paused),
    userBaseRate: Number.isFinite(state.userBaseRate) ? (state.userBaseRate as number) : null,
    activePlanSegmentId: activePlanSegmentId(state.activeWatchPlan ?? null, videoId, t),
  };
}

/** True when anything the panel shows differs between two ticks. */
export function tickChanged(prev: PlaybackTick | null, next: PlaybackTick): boolean {
  if (!prev) return true;
  return (
    prev.videoId !== next.videoId ||
    prev.paused !== next.paused ||
    Math.abs(prev.playbackRate - next.playbackRate) > 0.001 ||
    prev.userBaseRate !== next.userBaseRate ||
    prev.activePlanSegmentId !== next.activePlanSegmentId ||
    Math.abs(prev.currentTimeSec - next.currentTimeSec) >= TICK_TIME_EPSILON_SEC
  );
}

export interface TickGate {
  last: PlaybackTick | null;
  lastSentAt: number;
}

export function createTickGate(): TickGate {
  return { last: null, lastSentAt: -Infinity };
}

/**
 * Throttle + diff: send when something changed and ≥ TICK_MIN_INTERVAL_MS passed, or when
 * TICK_HEARTBEAT_MS passed regardless. A video change bypasses the throttle. Mutates `gate` on send.
 */
export function gateTick(gate: TickGate, next: PlaybackTick, now: number): boolean {
  const elapsed = now - gate.lastSentAt;
  const videoChanged = gate.last !== null && gate.last.videoId !== next.videoId;
  const send =
    videoChanged ||
    elapsed >= TICK_HEARTBEAT_MS ||
    (elapsed >= TICK_MIN_INTERVAL_MS && tickChanged(gate.last, next));
  if (send) {
    gate.last = next;
    gate.lastSentAt = now;
  }
  return send;
}

/** 32-bit FNV-1a, hex. Keeps the signature short however many spans / segments there are. */
function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/**
 * Cheap signature of the non-tick parts of the state. If it changes while a port is open, the
 * periodic full broadcast still goes out (it is not a pure time advance). Span / segment / chapter
 * bounds are hashed, not just counted, so an edit that keeps the count (move a pinned span, retime
 * a plan segment, rename a chapter) still counts as a change.
 */
export function nonTickStateSignature(s: ActiveVideoState): string {
  const plan = s.activeWatchPlan;
  const bounds = [
    (s.youtubeChapters ?? []).map((c) => `${c.id}@${c.startTime}-${c.endTime}:${c.title}`).join(','),
    (s.protectedSpans ?? []).map((p) => `${p.id}@${p.startSec}-${p.endSec}`).join(','),
    plan
      ? `${plan.videoId}:${plan.budgetSec}:` +
        plan.segments.map((g) => `${g.id}@${g.startSec}-${g.endSec}:${g.action}:${g.protected ? 1 : 0}`).join(',')
      : '',
    [...(s.sponsorSegments ?? []), ...(s.aiSponsors ?? [])]
      .map((x) => `${x.uuid}@${x.startTime}-${x.endTime}:${x.disabled ? 1 : 0}`)
      .join(','),
  ].join('#');
  const v = s.transcriptVerification;
  return [
    s.meta?.videoId ?? '',
    s.meta?.durationSec ?? 0,
    s.transcriptStatus,
    s.transcriptError ?? '',
    s.transcript?.length ?? 0,
    s.heatmapPeaks?.length ?? 0,
    s.storyboardSpec ? 1 : 0,
    s.heatmapSponsorHints?.length ?? 0,
    s.peakReel?.active ? `reel:${s.peakReel.index}/${s.peakReel.total}` : '',
    s.lastSkipInfo ? `${s.lastSkipInfo.fromSec}>${s.lastSkipInfo.toSec}` : '',
    s.kbEntry?.updatedAt ?? 0,
    v ? `${v.ok ? 1 : 0}:${v.confidence}` : '',
    fnv1a(bounds),
  ].join('|');
}

/**
 * Should the tick loop send the periodic full `VIDEO_STATE_CHANGED` now?
 * - No port open: exactly the legacy rule (more than 900 ms since the last periodic broadcast).
 * - Side-panel port open: only if non-tick state changed since the last full broadcast, or the
 *   FULL_BROADCAST_SAFETY_MS safety net.
 */
export function shouldSendPeriodicFullBroadcast(input: {
  portConnected: boolean;
  now: number;
  lastBroadcastAt: number;
  signature?: string;
  lastSignature?: string | null;
}): boolean {
  const elapsed = input.now - input.lastBroadcastAt;
  if (!input.portConnected) return elapsed > FULL_BROADCAST_INTERVAL_MS;
  if (elapsed <= FULL_BROADCAST_INTERVAL_MS) return false;
  if (input.signature !== undefined && input.signature !== input.lastSignature) return true;
  return elapsed >= FULL_BROADCAST_SAFETY_MS;
}

/** Validate a message received on the port (the panel must not trust shapes blindly). */
export function parsePlaybackTick(raw: unknown): PlaybackTick | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.type !== 'PLAYBACK_TICK') return null;
  if (typeof m.currentTimeSec !== 'number' || !Number.isFinite(m.currentTimeSec)) return null;
  if (typeof m.playbackRate !== 'number' || !Number.isFinite(m.playbackRate)) return null;
  if (typeof m.paused !== 'boolean') return null;
  if (m.videoId !== null && typeof m.videoId !== 'string') return null;
  const ubr = m.userBaseRate;
  const seg = m.activePlanSegmentId;
  return {
    type: 'PLAYBACK_TICK',
    videoId: m.videoId as string | null,
    currentTimeSec: m.currentTimeSec,
    playbackRate: m.playbackRate,
    paused: m.paused,
    userBaseRate: typeof ubr === 'number' && Number.isFinite(ubr) ? ubr : null,
    activePlanSegmentId: typeof seg === 'string' ? seg : null,
  };
}
