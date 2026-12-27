import type { ActiveVideoState, KnowledgeEntry, TranscriptCue, VideoMetadata } from '../../shared/types';
import { formatTimestamp } from '../../shared/chapters';
import { isEphemeralEntry } from '../../shared/ephemeral-analysis';
import { sameRanges } from '../../shared/deep-scan';
import { projectSponsorBlockRanges } from '../../shared/saved-sponsor-ranges';
import { currentCueIndex, TRANSCRIPT_RENDER_LIMIT } from '../ui-logic';
import { captionParts, captionTracks, hiddenCaptionLines, savedFile, uniqueCueSeconds, type SavedTrack, type SavedView } from './saved-captions';

export type WatchCaptions = {
  source: 'video' | 'saved';
  meta: VideoMetadata;
  track: SavedTrack;
  community: Set<number>;
  ai: Set<number>;
  hidden: Set<number>;
};

function sameWords(a?: TranscriptCue[], b?: TranscriptCue[]) {
  return a === b || (!!a && !!b && a.length === b.length && a.every((cue, i) => {
    const next = b[i];
    return cue === next || (!!cue && !!next && cue.startSec === next.startSec &&
      cue.durationSec === next.durationSec && cue.text === next.text && cue.translation === next.translation);
  }));
}

// Full updates can replace a translated track or correct a timestamp without changing its length.
// The much more frequent playback-only ticks never compare transcripts.
export function sameWatchSource(a: ActiveVideoState | null, b: ActiveVideoState | null) {
  if (!a || !b || a === b) return a === b;
  const left = a.transcriptVerification, right = b.transcriptVerification;
  return a.meta?.videoId === b.meta?.videoId && a.meta?.durationSec === b.meta?.durationSec &&
    a.meta?.title === b.meta?.title && a.meta?.channelName === b.meta?.channelName &&
    a.transcriptStatus === b.transcriptStatus && a.transcriptError === b.transcriptError &&
    left?.ok === right?.ok && left?.confidence === right?.confidence && left?.reason === right?.reason &&
    !!a.kbEntry === !!b.kbEntry && sameRanges(a.sponsorSegments, b.sponsorSegments) &&
    sameRanges(a.aiSponsors, b.aiSponsors) && sameWords(a.transcript, b.transcript);
}

export function savedForVideo(meta: VideoMetadata | null | undefined, entries: readonly KnowledgeEntry[]) {
  if (!meta?.videoId || !(meta.durationSec > 0)) return;
  const matches = entries.filter(e => e?.videoId === meta.videoId && !e.trashedAt && !isEphemeralEntry(e));
  const entry = matches.length === 1 ? matches[0] : undefined;
  if (entry && entry.durationSec > 0 && Math.abs(entry.durationSec - meta.durationSec) <= 1) return entry;
}

export function sameSavedSource(a?: KnowledgeEntry, b?: KnowledgeEntry) {
  if (!a || !b || a === b) return a === b;
  return a.videoId === b.videoId && a.durationSec === b.durationSec && a.updatedAt === b.updatedAt &&
    a.phoneAnalysis?.language === b.phoneAnalysis?.language &&
    sameWords(a.cleanedTranscript, b.cleanedTranscript) && sameWords(a.phoneAnalysis?.lines, b.phoneAnalysis?.lines) &&
    sameRanges(a.aiSponsors ?? [], b.aiSponsors ?? []) &&
    JSON.stringify(a.sponsorBlockRanges) === JSON.stringify(b.sponsorBlockRanges);
}

// Keep player timestamps, durations and words. A saved translation can only supplement the same spoken line.
// Ambiguous whole seconds, changed words and different cuts never inherit a translation.
function videoTrack(lines: TranscriptCue[], saved?: SavedTrack): SavedTrack {
  const track: SavedTrack = { lines, summary:'', chapters:[], language:'' };
  if (!saved?.lines.some(cue => cue.translation?.trim()) || lines.some(cue => cue.translation?.trim())) return track;
  const existing = uniqueCueSeconds(saved.lines);
  const current = uniqueCueSeconds(lines);
  const translated = lines.map(cue => {
    const second = Math.floor(cue.startSec);
    const match = existing.get(second);
    if (!match?.translation?.trim() || current.get(second) !== cue || match.startSec !== cue.startSec ||
        match.text !== cue.text) return cue;
    return { ...cue, translation:match.translation };
  });
  return translated.some(cue => cue.translation?.trim()) ? { ...track, lines:translated, language:saved.language } : track;
}

export function watchCaptions(state: ActiveVideoState | null, entries: readonly KnowledgeEntry[]): WatchCaptions | null {
  const meta = state?.meta;
  if (!state || !meta) return null;
  const entry = savedForVideo(meta, entries);
  const saved = entry && captionTracks(entry)[0];
  const player = state.transcriptVerification?.ok !== false && state.transcript.length > 0;
  const track = player ? videoTrack(state.transcript, saved) : saved;
  if (!track?.lines.length) return null;

  // A draft is not a saved decision. Respect the current controls even when a previous scan was kept.
  const ranges = state.sponsorSegments.length || player
    ? projectSponsorBlockRanges(state.sponsorSegments, state.sponsorSegments, meta.durationSec)
    : entry?.sponsorBlockRanges;
  const aiSponsors = state.kbEntry || state.aiSponsors.length || player ? state.aiSponsors : entry?.aiSponsors;
  const { community, ai } = hiddenCaptionLines({ ...meta, sponsorBlockRanges: ranges, aiSponsors }, track);
  return { source:player ? 'video' : 'saved', meta, track, community, ai, hidden:new Set([...community, ...ai]) };
}

export function watchRows(data: WatchCaptions, query: string, hide: boolean) {
  const q = query.trim().toLowerCase();
  const result: { cue: TranscriptCue; marker: string }[] = [];
  data.track.lines.forEach((cue, i) => {
    if (hide && data.hidden.has(i)) return;
    if (q && !cue.text.toLowerCase().includes(q) && !cue.translation?.toLowerCase().includes(q)) return;
    const marker = data.community.has(i) ? data.ai.has(i) ? 'Both' : 'SponsorBlock' : data.ai.has(i) ? 'AI' : '';
    result.push({ cue, marker });
  });
  return result;
}

const none: ReadonlySet<number> = new Set<number>();

export function exportExclusions(data: WatchCaptions, community: boolean, ai: boolean): ReadonlySet<number> {
  if (community && ai) return data.hidden;
  return community ? data.community : ai ? data.ai : none;
}

export function watchCopy(data: WatchCaptions, mode: SavedView, hidden: ReadonlySet<number>, timestamps: boolean) {
  return data.track.lines.filter((_,i) => !hidden.has(i)).map(cue =>
    (timestamps ? '[' + formatTimestamp(cue.startSec) + '] ' : '') + captionParts(cue, mode).join('\n')).join('\n');
}

export function watchFile(data: WatchCaptions, mode: SavedView, hidden: ReadonlySet<number>, format: 'txt' | 'srt') {
  return savedFile(data.meta, mode, format, data.track, hidden);
}

/** Filtering a line must not make the preceding result look like it is playing. */
export function playingRow(starts: number[], rendered: number[], time: number) {
  const row = currentCueIndex(rendered, time);
  return row >= 0 && rendered[row] === starts[currentCueIndex(starts,time)] ? row : -1;
}

/** Recenter only when playback crosses an edge. A seek never expands a long video into thousands of nodes. */
export function followWindow(total: number, current: number, previous: number, limit = TRANSCRIPT_RENDER_LIMIT) {
  const last = Math.max(0, total - limit);
  const first = Math.min(last, Math.max(0, previous));
  if (current < 0 || current >= total || (current >= first && current < first + limit)) return first;
  return Math.max(0, Math.min(last, current - Math.floor(limit / 2)));
}
