import type { KnowledgeEntry, SponsorSegment } from './types';

export type SavedScan = { saved: boolean; segments: SponsorSegment[]; mirrored?: boolean };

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
  if (scan.mirrored && (!entry || !sameRanges(entry.aiSponsors ?? [], scan.segments))) return undefined;
  return scan.segments;
}
