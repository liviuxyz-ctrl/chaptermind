import type { KnowledgeEntry, SponsorBlockRange, SponsorSegment } from './types';

// Account-only metadata. These three values carry no suggested action or permission to act.
const categories = new Set([
  'sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'filler',
  'preview', 'hook', 'music_offtopic', 'exclusive_access',
]);
const limit = 512;

function compare(a: SponsorBlockRange, b: SponsorBlockRange) {
  return a.startTime - b.startTime || a.endTime - b.endTime ||
    (a.category < b.category ? -1 : a.category > b.category ? 1 : 0);
}

function interval(row: SponsorBlockRange, duration: number) {
  return categories.has(row.category) && Number.isFinite(row.startTime) && Number.isFinite(row.endTime) &&
    row.startTime >= 0 && row.endTime > row.startTime && row.endTime <= duration &&
    Math.round(row.endTime * 1000) > Math.round(row.startTime * 1000);
}

export function validSponsorBlockRanges(rows: unknown, duration: number): rows is SponsorBlockRange[] {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 2147483647 ||
      !Array.isArray(rows) || !rows.length || rows.length > limit) return false;
  let previous: SponsorBlockRange | undefined;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 3 ||
        !interval(row, duration) || (previous && compare(previous, row) >= 0)) return false;
    previous = row;
  }
  return true;
}

function eligible(row: SponsorSegment, duration: number) {
  return row && row.source === 'sponsorblock' && (row.disabled === undefined || row.disabled === false) &&
    (row.actionType === 'skip' || row.actionType === 'mute' || row.actionType === 'full') &&
    typeof row.uuid === 'string' && row.uuid.length > 0 && row.uuid.length <= 320 && interval(row, duration);
}

/** Only project enabled markers that also occurred in the same video's existing community result.
 * Neither a returned AI object nor a cleaned transcript or historical count can supply boundaries. */
export function projectSponsorBlockRanges(
  submitted: readonly SponsorSegment[], verified: readonly SponsorSegment[], duration: number
): SponsorBlockRange[] | undefined {
  if (!Array.isArray(submitted) || !Array.isArray(verified) || submitted.length > limit || verified.length > limit)
    return;
  const key = (s: SponsorSegment) => JSON.stringify([s.uuid, s.category, s.actionType, s.startTime, s.endTime]);
  const matched = new Set(verified.filter(row => eligible(row, duration)).map(key));
  const result = submitted
    .filter(row => eligible(row, duration) && matched.has(key(row)))
    .map(({ category, startTime, endTime }) => ({ category, startTime, endTime }))
    .sort(compare)
    .filter((row, i, all) => i === 0 || compare(all[i - 1]!, row) !== 0);
  return validSponsorBlockRanges(result, duration) ? result : undefined;
}

/** Carry a known snapshot across edits by older clients. Never retime or clip a different cut. */
export function retainSponsorBlockRanges(entry: KnowledgeEntry, previous?: KnowledgeEntry): KnowledgeEntry {
  if (entry.sponsorBlockRanges !== undefined || !previous || entry.videoId !== previous.videoId ||
      !validSponsorBlockRanges(previous.sponsorBlockRanges, previous.durationSec) ||
      Math.abs(previous.durationSec - entry.durationSec) > 1 ||
      !validSponsorBlockRanges(previous.sponsorBlockRanges, entry.durationSec)) return entry;
  return { ...entry, sponsorBlockRanges: previous.sponsorBlockRanges };
}

/** The independent cloud and GitHub connectors neither provide nor receive this account field. */
export function externalEntry(entry: KnowledgeEntry): KnowledgeEntry {
  const { sponsorBlockRanges: _omitted, ...rest } = entry;
  return rest;
}
