import { describe, expect, it } from 'vitest';
import { updateDeepScanDraft } from '../src/content/deep-scan-draft';
import { scanForPlayback } from '../src/shared/deep-scan';
import type { ActiveVideoState, SponsorSegment } from '../src/shared/types';

const example: SponsorSegment = {
  uuid: 'first', category: 'filler', startTime: 32, endTime: 60, source: 'ai', actionType: 'skip',
};
const review = { type: 'REVIEW_DEEP_SCAN', videoId: 'video', draftId: 'one' } as const;
const edit = { type: 'EDIT_DEEP_SCAN', videoId: 'video', draftId: 'one' } as const;

describe('Deep Scan review', () => {
  it('uses the Library version after a phone edit and keeps local-only reviews available', () => {
    const kept = { saved: true, segments: [example], mirrored: true };
    expect(scanForPlayback(kept, { aiSponsors: [{ ...example, disabled: true }] })).toBeUndefined();
    expect(scanForPlayback(kept, { aiSponsors: [], trashedAt: 1 })).toBeUndefined();
    expect(scanForPlayback(kept, null)).toBeUndefined();
    expect(scanForPlayback(kept, { aiSponsors: [example] })).toEqual([example]);
    expect(scanForPlayback({ ...kept, mirrored: false }, null)).toEqual([example]);
  });

  it('keeps new suggestions apart from the committed ranges through toggles and dismissal', () => {
    const state: Pick<ActiveVideoState, 'aiSponsors' | 'deepScanSaved' | 'deepScanDraft'> = {
      aiSponsors: [{ ...example, uuid: 'kept' }], deepScanSaved: true,
    };
    const before = structuredClone(state);
    expect(updateDeepScanDraft(state, { ...review, segments: [{ ...example }] })).toBe(true);
    expect(updateDeepScanDraft(state, { ...edit, action: { uuid: 'first', disabled: true } })).toBe(true);
    expect(state.deepScanDraft?.segments[0]?.disabled).toBe(true);
    expect(state.aiSponsors).toEqual(before.aiSponsors);
    expect(updateDeepScanDraft(state, { ...edit, action: 'dismiss' })).toBe(true);
    expect(state).toEqual(before);
  });

  it('rejects empty results, late scans, stale decisions and mismatched ranges', () => {
    const state: Pick<ActiveVideoState, 'deepScanDraft'> = {};
    expect(updateDeepScanDraft(state, { ...review, segments: [] })).toBe(false);
    expect(updateDeepScanDraft(state, { ...review, draftId: '', segments: [example] })).toBe(false);
    expect(updateDeepScanDraft(state, { ...review, segments: [example] })).toBe(true);
    expect(updateDeepScanDraft(state, { ...review, draftId: 'two', segments: [example] })).toBe(false);
    expect(updateDeepScanDraft(state, { ...edit, draftId: 'two', action: 'dismiss' })).toBe(false);
    expect(updateDeepScanDraft(state, { ...edit, action: { uuid: 'unknown', disabled: true } })).toBe(false);
    expect(state.deepScanDraft).toEqual({ id: 'one', segments: [example] });
  });
});
