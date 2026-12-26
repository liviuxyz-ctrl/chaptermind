import type { KnowledgeEntry } from './types';
import { validSavedHeatmap } from './saved-heatmap';
import { validSponsorBlockRanges } from './saved-sponsor-ranges';

// Validate the payload before writing a remote record to the local Library. This also prevents a
// response for another video from being inserted under the wrong key during revision reconciliation.
export function validVideo(entry: KnowledgeEntry, id: string) {
  const timestamp = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const cue = (c: { startSec: number; text: string; translation?: string }) =>
    c && typeof c.text === 'string' && timestamp(c.startSec) &&
    (c.translation == null || typeof c.translation === 'string');
  const chapter = (c: { title: string; startTime: number }) =>
    c && typeof c.title === 'string' && timestamp(c.startTime);
  const phone = entry?.phoneAnalysis;
  return entry && entry.videoId === id && typeof entry.title === 'string' && Number.isSafeInteger(entry.updatedAt) &&
    typeof entry.tldr === 'string' && typeof entry.channelName === 'string' && timestamp(entry.durationSec) &&
    timestamp(entry.savedAt) && timestamp(entry.updatedAt) && (entry.trashedAt == null || timestamp(entry.trashedAt)) &&
    (entry.spaceId == null || typeof entry.spaceId === 'string') &&
    (entry.category == null || typeof entry.category === 'string') &&
    (entry.myTake == null || typeof entry.myTake === 'string') &&
    (entry.knowledgeCards == null || Array.isArray(entry.knowledgeCards)) &&
    (entry.frameArtifacts == null || Array.isArray(entry.frameArtifacts)) &&
    (entry.heatmapPeaks === undefined || validSavedHeatmap(entry.heatmapPeaks, entry.durationSec)) &&
    (entry.sponsorBlockRanges === undefined || validSponsorBlockRanges(entry.sponsorBlockRanges, entry.durationSec)) &&
    Array.isArray(entry.tags) && entry.tags.every(t => typeof t === 'string') &&
    Array.isArray(entry.keyTakeaways) && entry.keyTakeaways.every(k => k && typeof k.text === 'string' && timestamp(k.timestampSec)) &&
    Array.isArray(entry.aiSponsors) && Array.isArray(entry.entities) &&
    entry.entities.every(e => e && typeof e.name === 'string' && typeof e.type === 'string' && timestamp(e.timestampSec)) &&
    Array.isArray(entry.chapters) && entry.chapters.every(chapter) &&
    Array.isArray(entry.cleanedTranscript) && entry.cleanedTranscript.every(cue) &&
    (!phone || (typeof phone.summary === 'string' && typeof phone.language === 'string' &&
      Array.isArray(phone.lines) && phone.lines.every(cue) && Array.isArray(phone.chapters) && phone.chapters.every(chapter)));
}
