import { describe, expect, it } from 'vitest';
import {
  MAX_PROTECTED_VIDEOS,
  MAX_SPANS_PER_VIDEO,
  clipSkipTargetToProtected,
  getVideoProtectedSpans,
  isSpanProtected,
  isTimeProtected,
  normalizeProtectedSpan,
  rangeOverlapsProtected,
  sanitizeProtectedStore,
  setSpanProtected,
  type ProtectedSpanStore,
} from '../src/shared/protected-spans';

const span = (id: string, startSec: number, endSec: number) => ({ id, startSec, endSec });

describe('protected spans store (#21)', () => {
  it('pins and unpins per video without mutating the input', () => {
    const empty: ProtectedSpanStore = {};
    const one = setSpanProtected(empty, 'vid', span('c1', 0, 60), true, 1);
    expect(empty).toEqual({});
    expect(getVideoProtectedSpans(one, 'vid')).toEqual([span('c1', 0, 60)]);
    const two = setSpanProtected(one, 'vid', { ...span('c2', 60, 120), title: 'Demo' }, true, 2);
    expect(getVideoProtectedSpans(two, 'vid').map((s) => s.id)).toEqual(['c1', 'c2']);
    // Re-pinning replaces instead of duplicating.
    expect(getVideoProtectedSpans(setSpanProtected(two, 'vid', span('c1', 0, 60), true, 3), 'vid')).toHaveLength(2);
    // Unpin by id, or by the same time range under another id.
    const unpinned = setSpanProtected(two, 'vid', span('other', 60, 120), false, 4);
    expect(getVideoProtectedSpans(unpinned, 'vid').map((s) => s.id)).toEqual(['c1']);
    expect(setSpanProtected(unpinned, 'vid', span('c1', 0, 60), false, 5)).toEqual({});
    expect(getVideoProtectedSpans(two, null)).toEqual([]);
  });

  it('caps spans per video and drops the least recently changed video', () => {
    let store: ProtectedSpanStore = {};
    for (let i = 0; i < MAX_SPANS_PER_VIDEO + 5; i++) store = setSpanProtected(store, 'v', span(`s${i}`, i * 10, i * 10 + 5), true, i);
    expect(getVideoProtectedSpans(store, 'v')).toHaveLength(MAX_SPANS_PER_VIDEO);
    expect(getVideoProtectedSpans(store, 'v')[0]!.id).toBe('s5');

    store = {};
    for (let i = 0; i < MAX_PROTECTED_VIDEOS + 3; i++) store = setSpanProtected(store, `v${i}`, span('a', 0, 5), true, i + 1);
    expect(Object.keys(store)).toHaveLength(MAX_PROTECTED_VIDEOS);
    expect(store.v0).toBeUndefined();
    expect(store[`v${MAX_PROTECTED_VIDEOS + 2}`]).toBeDefined();
  });

  it('sanitises stored and incoming data', () => {
    expect(sanitizeProtectedStore(null)).toEqual({});
    expect(sanitizeProtectedStore([1, 2])).toEqual({});
    const store = sanitizeProtectedStore({
      good: { updatedAt: 5, spans: [span('a', 0, 10), { id: '', startSec: 0, endSec: 1 }, span('b', 10, 5), 'x'] },
      empty: { updatedAt: 1, spans: [] },
      ['x'.repeat(40)]: { spans: [span('a', 0, 1)] },
    });
    expect(store).toEqual({ good: { updatedAt: 5, spans: [span('a', 0, 10)] } });
    expect(normalizeProtectedSpan({ id: 'a', startSec: -1, endSec: 3 })).toBeNull();
    expect(normalizeProtectedSpan({ id: 'a', startSec: 1, endSec: 3, title: '  T  ' })).toEqual({ id: 'a', startSec: 1, endSec: 3, title: 'T' });
  });
});

describe('protected span checks used by every skip loop', () => {
  const spans = [span('pin', 100, 200)];

  it('isSpanProtected matches by id or by covering at least half of the range', () => {
    expect(isSpanProtected(spans, 'pin', 0, 10)).toBe(true);
    expect(isSpanProtected(spans, 'x', 100, 200)).toBe(true);
    expect(isSpanProtected(spans, 'x', 150, 250)).toBe(true); // 50 of 100 s covered
    expect(isSpanProtected(spans, 'x', 150, 260)).toBe(false); // 50 of 110 s covered
  });

  it('isSpanProtected rejects small overlaps', () => {
    expect(isSpanProtected(spans, 'x', 180, 300)).toBe(false);
  });

  it('time and range checks', () => {
    expect(isTimeProtected(spans, 100)).toBe(true);
    expect(isTimeProtected(spans, 200)).toBe(false);
    expect(rangeOverlapsProtected(spans, 0, 100)).toBe(false);
    expect(rangeOverlapsProtected(spans, 0, 101)).toBe(true);
    expect(rangeOverlapsProtected(spans, 199.8, 300)).toBe(false);
  });

  it('a skip never lands inside or jumps over a pinned span', () => {
    expect(clipSkipTargetToProtected(spans, 120, 300)).toBe(120); // already inside: no skip
    expect(clipSkipTargetToProtected(spans, 50, 300)).toBe(100); // stops at the pinned start
    expect(clipSkipTargetToProtected(spans, 210, 300)).toBe(300);
    expect(clipSkipTargetToProtected([], 0, 50)).toBe(50);
    expect(clipSkipTargetToProtected(spans, 50, 40)).toBe(40);
  });
});
