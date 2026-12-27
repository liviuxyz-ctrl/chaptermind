import type { ActiveVideoState, KnowledgeEntry, SponsorSegment } from './types';
import { isEphemeralEntry } from './ephemeral-analysis';

export type SavedScan = { saved: boolean; segments: SponsorSegment[]; mirrored?: boolean };

/** Both clients keep ai-deep-<index>-<start> when a review is explicitly accepted.
 * The ordinary chapter pass uses ai-sp-… and remains replaceable. */
export function isReviewedRange(row: SponsorSegment): boolean {
  return row.source === 'ai' && row.actionType === 'skip' && /^ai-deep-\d+-\d+$/.test(row.uuid);
}

/** Match the phone's half-open interval rule. A new review can still opt back in. */
export function respectExclusions(ranges: SponsorSegment[], previous: SponsorSegment[]): SponsorSegment[] {
  const excluded = previous.filter(r => r?.source === 'ai' && r.disabled);
  return ranges.map(row => {
    const off = previous.length > 100 || excluded.some(old =>
      !Number.isFinite(old.endTime) || !(old.startTime >= 0 && old.startTime < old.endTime) ||
      (row.startTime < old.endTime && row.endTime > old.startTime));
    return off ? { ...row, disabled: true } : { ...row };
  });
}

/** The Library can carry a review from another device without carrying this browser's undo record. */
export function hasLibraryReview(state: Pick<ActiveVideoState, 'aiSponsors' | 'kbEntry'>) {
  const entry = state.kbEntry;
  return !!entry && !entry.trashedAt && !isEphemeralEntry(entry) &&
    state.aiSponsors.length > 0 && state.aiSponsors.every(isReviewedRange) &&
    sameRanges(state.aiSponsors, entry.aiSponsors ?? []);
}

export function analysisState(
  state: Pick<ActiveVideoState, 'aiSponsors' | 'deepScanSaved' | 'deepScanDraft'>,
  entry: KnowledgeEntry | null,
) {
  const aiSponsors = entry?.trashedAt ? [] : entry?.aiSponsors ?? [];
  const unchanged = sameRanges(state.aiSponsors, aiSponsors);
  const deepScanSaved = !!state.deepScanSaved && !!entry && !entry.trashedAt && !isEphemeralEntry(entry) && unchanged;
  const draft = state.deepScanDraft;
  // A refresh while a paid review is open must preserve the draft and any
  // newly excluded intervals. A summary-only refresh leaves manual choices alone.
  const deepScanDraft = draft && !unchanged
    ? { ...draft, segments: respectExclusions(draft.segments, aiSponsors) }
    : draft;
  return { kbEntry: entry, aiSponsors, deepScanSaved, deepScanDraft };
}

export function sameRanges(a: SponsorSegment[], b: SponsorSegment[]): boolean {
  return a.length === b.length && a.every((r, i) => {
    const s = b[i]!;
    return r.uuid === s.uuid && r.startTime === s.startTime && r.endTime === s.endTime &&
      r.actionType === s.actionType && r.source === s.source && r.category === s.category &&
      r.description === s.description && Boolean(r.disabled) === Boolean(s.disabled) && r.votes === s.votes;
  });
}

/** Keep a local undo record retryable without letting it override newer phone edits. */
export function scanForPlayback(scan: SavedScan | null, entry: Pick<KnowledgeEntry, 'aiSponsors' | 'trashedAt'> | null) {
  if (!scan?.saved || !Array.isArray(scan.segments) || entry?.trashedAt) return undefined;
  const current = entry?.aiSponsors ?? [];
  if (scan.mirrored && (!entry || !sameRanges(current, scan.segments))) return undefined;
  // A legacy or profile-only record carries no original. It cannot provide
  // Restore for a Library review, even when both sets of timings happen to match.
  if (!scan.mirrored && current.some(isReviewedRange)) return undefined;
  return scan.segments;
}
