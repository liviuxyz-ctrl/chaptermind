/**
 * Undo stack for every programmatic forward skip (auto-skip, toast "Skip", Alt+S, panel
 * "Jump past", plan Skip? suggestion). One instance per tab; Alt+Z, the panel's UNDO_LAST_SKIP and
 * the toasts' Undo / Watch Anyway buttons all pop from the same stack.
 */

export type SkipUndoType = 'segment' | 'chapter' | 'plan' | 'manual';

export interface SkipHistoryRecord {
  fromSec: number;
  toSec: number;
  reason: string;
  undoType: SkipUndoType;
  /** Segment uuid / chapter id / plan segment id. Empty for 'manual'. */
  undoId: string;
}

/** Skips shorter than this (or backward) are seeks, not skips, and are not recorded. */
export const MIN_SKIP_SEC = 0.25;
export const DEFAULT_SKIP_HISTORY_CAP = 25;

export class SkipHistory {
  private readonly records: SkipHistoryRecord[] = [];

  constructor(private readonly cap = DEFAULT_SKIP_HISTORY_CAP) {}

  /** Records a forward skip. Returns false (and records nothing) for backward / zero-length jumps. */
  push(rec: SkipHistoryRecord): boolean {
    if (!Number.isFinite(rec.fromSec) || !Number.isFinite(rec.toSec)) return false;
    if (rec.toSec - rec.fromSec < MIN_SKIP_SEC) return false;
    this.records.push({ ...rec });
    while (this.records.length > Math.max(1, this.cap)) this.records.shift();
    return true;
  }

  pop(): SkipHistoryRecord | undefined {
    return this.records.pop();
  }

  peek(): SkipHistoryRecord | undefined {
    return this.records[this.records.length - 1];
  }

  /**
   * Removes and returns the most recent record for (undoType, undoId), so a toast's Undo
   * reverses exactly its own skip and never leaves a stale entry for Alt+Z.
   */
  removeLatest(undoType: SkipUndoType, undoId: string): SkipHistoryRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i--) {
      const rec = this.records[i];
      if (rec && rec.undoType === undoType && rec.undoId === undoId) {
        this.records.splice(i, 1);
        return rec;
      }
    }
    return undefined;
  }

  clear(): void {
    this.records.length = 0;
  }

  get size(): number {
    return this.records.length;
  }
}
