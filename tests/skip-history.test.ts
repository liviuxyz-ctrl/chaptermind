import { describe, expect, it } from 'vitest';
import { DEFAULT_SKIP_HISTORY_CAP, SkipHistory, type SkipHistoryRecord } from '../src/shared/skip-history';

function rec(fromSec: number, toSec: number, undoId = `id-${fromSec}`, undoType: SkipHistoryRecord['undoType'] = 'segment'): SkipHistoryRecord {
  return { fromSec, toSec, reason: `skip ${undoId}`, undoType, undoId };
}

describe('SkipHistory (G-2: every skip reversible with Alt+Z)', () => {
  it('pushes forward skips and pops them LIFO', () => {
    const h = new SkipHistory();
    expect(h.push(rec(10, 40, 'a'))).toBe(true);
    expect(h.push(rec(60, 90, 'b'))).toBe(true);
    expect(h.size).toBe(2);
    expect(h.peek()?.undoId).toBe('b');
    expect(h.pop()?.undoId).toBe('b');
    expect(h.pop()?.undoId).toBe('a');
    expect(h.pop()).toBeUndefined();
  });

  it('ignores backward, zero-length and non-finite skips', () => {
    const h = new SkipHistory();
    expect(h.push(rec(100, 30))).toBe(false); // backward (e.g. Alt+S to an earlier highlight)
    expect(h.push(rec(50, 50))).toBe(false); // zero-length: the old chapter auto-skip bug read fromSec after the seek
    expect(h.push(rec(50, 50.1))).toBe(false);
    expect(h.push(rec(Number.NaN, 50))).toBe(false);
    expect(h.push(rec(0, Number.POSITIVE_INFINITY))).toBe(false);
    expect(h.size).toBe(0);
  });

  it('caps its size, dropping the oldest entries', () => {
    const h = new SkipHistory(3);
    for (let i = 0; i < 5; i++) h.push(rec(i * 100, i * 100 + 10, `s${i}`));
    expect(h.size).toBe(3);
    expect(h.pop()?.undoId).toBe('s4');
    expect(h.pop()?.undoId).toBe('s3');
    expect(h.pop()?.undoId).toBe('s2');

    const def = new SkipHistory();
    for (let i = 0; i < DEFAULT_SKIP_HISTORY_CAP + 10; i++) def.push(rec(i * 100, i * 100 + 10));
    expect(def.size).toBe(DEFAULT_SKIP_HISTORY_CAP);
  });

  it('clears on video change', () => {
    const h = new SkipHistory();
    h.push(rec(1, 20));
    h.clear();
    expect(h.size).toBe(0);
    expect(h.pop()).toBeUndefined();
  });

  it('toast Undo removes exactly its own entry so Alt+Z never replays a stale one', () => {
    const h = new SkipHistory();
    h.push(rec(10, 40, 'sponsor-1', 'segment'));
    h.push(rec(100, 200, 'chapter-1', 'chapter'));
    h.push(rec(300, 330, 'sponsor-2', 'segment'));

    // The toast for sponsor-2 (top of stack) is undone.
    expect(h.removeLatest('segment', 'sponsor-2')?.fromSec).toBe(300);
    // A toast whose skip is no longer on the stack is a no-op.
    expect(h.removeLatest('segment', 'sponsor-2')).toBeUndefined();
    // Type must match too.
    expect(h.removeLatest('plan', 'chapter-1')).toBeUndefined();

    // Alt+Z now reverses the previous skip, not the already-undone one.
    expect(h.pop()?.undoId).toBe('chapter-1');
    expect(h.pop()?.undoId).toBe('sponsor-1');
    expect(h.size).toBe(0);
  });

  it('removeLatest picks the most recent matching record when an id repeats', () => {
    const h = new SkipHistory();
    h.push(rec(10, 40, 'x'));
    h.push(rec(50, 80, 'x'));
    expect(h.removeLatest('segment', 'x')?.fromSec).toBe(50);
    expect(h.peek()?.fromSec).toBe(10);
  });

  it('stores a copy so later mutation of the input does not change history', () => {
    const h = new SkipHistory();
    const r = rec(10, 40);
    h.push(r);
    r.fromSec = 999;
    expect(h.peek()?.fromSec).toBe(10);
  });
});
