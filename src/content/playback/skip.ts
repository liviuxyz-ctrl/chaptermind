import type { SkipHistoryRecord, SkipUndoType } from '../../shared/skip-history';
import {
  skipHistory,
  skippedChapterIds,
  skippedOrHandledUuids,
  state,
  undoneChapterIds,
  undonePlanSegmentIds,
  undoneUuids,
} from '../state';
import { getVideoElement } from '../page';
import { broadcastStateToPanel } from '../runtime';
import { sendToMainWorld } from '../capture/bridge';
import { renderTimelineOverlay } from '../hud/timeline';
import { renderInPageStrip } from '../hud/strip';

/**
 * The single path for every programmatic forward skip: records it in skipHistory (so Alt+Z,
 * the panel's UNDO_LAST_SKIP and the toast buttons can reverse it), then seeks.
 * `fromSec` must be captured before any seek.
 */
export function performSkip(
  fromSec: number,
  toSec: number,
  reason: string,
  undoType: SkipUndoType = 'manual',
  undoId = ''
) {
  if (skipHistory.push({ fromSec, toSec, reason, undoType, undoId })) {
    state.lastSkipInfo = { fromSec, toSec, reason };
  }
  seekTo(toSec);
}

export function applySkipUndo(last: SkipHistoryRecord) {
  if (last.undoType === 'segment') {
    undoneUuids.add(last.undoId);
    skippedOrHandledUuids.delete(last.undoId);
  } else if (last.undoType === 'chapter') {
    undoneChapterIds.add(last.undoId);
    skippedChapterIds.delete(last.undoId);
  } else if (last.undoType === 'plan') {
    undonePlanSegmentIds.add(last.undoId);
  }
  const prev = skipHistory.peek();
  state.lastSkipInfo = prev ? { fromSec: prev.fromSec, toSec: prev.toSec, reason: prev.reason } : null;
  seekTo(last.fromSec);
  renderInPageStrip();
  broadcastStateToPanel(true);
}

export function undoLastSkip(): boolean {
  const last = skipHistory.pop();
  if (!last) return false;
  applySkipUndo(last);
  return true;
}

/** Toast Undo / Watch Anyway: reverse exactly that skip from the shared stack. */
export function undoSpecificSkip(undoType: SkipUndoType, undoId: string): boolean {
  const rec = skipHistory.removeLatest(undoType, undoId);
  if (!rec) return false;
  applySkipUndo(rec);
  return true;
}

export function seekTo(seconds: number) {
  const video = getVideoElement();
  const target = Math.max(0, seconds);
  sendToMainWorld({ type: 'CHAPTERMIND_SEEK_TO', seconds: target });
  if (video) {
    video.currentTime = target;
  }
  state.currentTimeSec = target;
  renderTimelineOverlay();
  renderInPageStrip();
  broadcastStateToPanel(true);
}
