/**
 * #21 / G-5: protected ("pinned") spans. A span the viewer pinned (chapter row 📌, plan row Pin)
 * or chose "Keep watching" / "Watch Anyway" on is never skipped or suggested for skipping by
 * the plan, the "Don't Care" topic auto-skip, or AI-detected (Deep Scan / fluff) segments.
 *
 * Persisted per video in chrome.storage.local by the service worker (one small, capped map).
 * Pure functions only, so every rule here is unit-tested without chrome.*.
 */

export interface ProtectedSpan {
  /** Chapter id, plan segment id or AI segment uuid the span came from. */
  id: string;
  startSec: number;
  endSec: number;
  title?: string;
}

export interface ProtectedVideoEntry {
  updatedAt: number;
  spans: ProtectedSpan[];
}

export type ProtectedSpanStore = Record<string, ProtectedVideoEntry>;

export const PROTECTED_SPANS_STORAGE_KEY = 'chaptermind_protected_spans';
/** Videos kept in the map; the least recently changed video is dropped first. */
export const MAX_PROTECTED_VIDEOS = 200;
/** Spans kept per video; the oldest pin is dropped first. */
export const MAX_SPANS_PER_VIDEO = 60;
const MAX_ID_LEN = 120;
const MAX_TITLE_LEN = 160;

function sanitizeSpan(raw: unknown): ProtectedSpan | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.slice(0, MAX_ID_LEN) : '';
  const startSec = Number(r.startSec);
  const endSec = Number(r.endSec);
  if (!id || !Number.isFinite(startSec) || !Number.isFinite(endSec)) return null;
  if (startSec < 0 || endSec <= startSec) return null;
  const span: ProtectedSpan = { id, startSec, endSec };
  if (typeof r.title === 'string' && r.title.trim()) span.title = r.title.trim().slice(0, MAX_TITLE_LEN);
  return span;
}

/** Validates a span coming from a message or storage. Returns null when it is unusable. */
export function normalizeProtectedSpan(raw: unknown): ProtectedSpan | null {
  return sanitizeSpan(raw);
}

/** Drops anything malformed from a stored map (storage is not trusted to have the current shape). */
export function sanitizeProtectedStore(raw: unknown): ProtectedSpanStore {
  const out: ProtectedSpanStore = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [videoId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!videoId || videoId.length > 32 || !entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const spans = Array.isArray(e.spans)
      ? e.spans.map(sanitizeSpan).filter((s): s is ProtectedSpan => s !== null).slice(-MAX_SPANS_PER_VIDEO)
      : [];
    if (spans.length === 0) continue;
    out[videoId] = { updatedAt: Number(e.updatedAt) || 0, spans };
  }
  return out;
}

export function getVideoProtectedSpans(store: ProtectedSpanStore, videoId: string | null | undefined): ProtectedSpan[] {
  if (!videoId) return [];
  return store[videoId]?.spans ?? [];
}

/**
 * Pins (`on = true`) or unpins a span for a video. Unpinning removes by id and also any span with
 * the same time range. Returns a new store; never mutates the input. Caps both dimensions.
 */
export function setSpanProtected(
  store: ProtectedSpanStore,
  videoId: string,
  span: ProtectedSpan,
  on: boolean,
  now = Date.now()
): ProtectedSpanStore {
  const next: ProtectedSpanStore = { ...store };
  const current = store[videoId]?.spans ?? [];
  const sameRange = (s: ProtectedSpan) =>
    Math.abs(s.startSec - span.startSec) < 0.5 && Math.abs(s.endSec - span.endSec) < 0.5;
  let spans = current.filter((s) => s.id !== span.id && !sameRange(s));
  if (on) spans = [...spans, { ...span }].slice(-MAX_SPANS_PER_VIDEO);

  if (spans.length === 0) {
    delete next[videoId];
    return next;
  }
  next[videoId] = { updatedAt: now, spans };

  const ids = Object.keys(next);
  if (ids.length > MAX_PROTECTED_VIDEOS) {
    ids
      .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0))
      .slice(0, ids.length - MAX_PROTECTED_VIDEOS)
      .forEach((id) => {
        if (id !== videoId) delete next[id];
      });
  }
  return next;
}

/** True when `id` is pinned, or when a pinned span covers at least half of [startSec, endSec). */
export function isSpanProtected(
  spans: readonly ProtectedSpan[],
  id: string,
  startSec: number,
  endSec: number
): boolean {
  const len = Math.max(0.001, endSec - startSec);
  return spans.some((s) => {
    if (s.id === id) return true;
    const overlap = Math.min(s.endSec, endSec) - Math.max(s.startSec, startSec);
    return overlap >= len * 0.5;
  });
}

export function isTimeProtected(spans: readonly ProtectedSpan[], timeSec: number): boolean {
  return spans.some((s) => timeSec >= s.startSec && timeSec < s.endSec);
}

/** True when [fromSec, toSec) overlaps any pinned span by more than `minOverlapSec`. */
export function rangeOverlapsProtected(
  spans: readonly ProtectedSpan[],
  fromSec: number,
  toSec: number,
  minOverlapSec = 0.5
): boolean {
  return spans.some((s) => Math.min(s.endSec, toSec) - Math.max(s.startSec, fromSec) > minOverlapSec);
}

/**
 * Where a forward skip from `fromSec` to `toSec` may land without jumping over a pinned span.
 * Returns `fromSec` (no skip) when playback is already inside a pinned span, otherwise the start
 * of the first pinned span after `fromSec`, or `toSec` when nothing pinned is in the way.
 */
export function clipSkipTargetToProtected(
  spans: readonly ProtectedSpan[],
  fromSec: number,
  toSec: number
): number {
  if (toSec <= fromSec) return toSec;
  if (isTimeProtected(spans, fromSec)) return fromSec;
  let target = toSec;
  for (const s of spans) {
    if (s.startSec > fromSec && s.startSec < target) target = s.startSec;
  }
  return target;
}
