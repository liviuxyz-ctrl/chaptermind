import type { ActiveVideoState, RuntimeMessage } from '../shared/types';
import { respectExclusions } from '../shared/deep-scan';

type ReviewMessage = Extract<RuntimeMessage, { type: 'REVIEW_DEEP_SCAN' | 'EDIT_DEEP_SCAN' }>;

/** A late result or a delayed click from another scan cannot replace the current review. */
export function updateDeepScanDraft(state: Pick<ActiveVideoState, 'deepScanDraft' | 'aiSponsors'>, msg: ReviewMessage) {
  const draft = state.deepScanDraft;
  if (!msg.draftId) return false;
  if (msg.type === 'REVIEW_DEEP_SCAN') {
    if (draft || !msg.segments.length) return false;
    state.deepScanDraft = { id: msg.draftId, segments: respectExclusions(msg.segments, state.aiSponsors) };
  } else {
    if (draft?.id !== msg.draftId) return false;
    const action = msg.action;
    if (action === 'dismiss') {
      delete state.deepScanDraft;
    } else {
      const segment = draft.segments.find(s => s.uuid === action.uuid);
      if (!segment) return false;
      segment.disabled = action.disabled;
    }
  }
  return true;
}
