import type { KnowledgeEntry, TranscriptCue } from '../../shared/types';
import { validSponsorBlockRanges } from '../../shared/saved-sponsor-ranges';
import { SKIPPABLE_AD_CATEGORIES } from '../../shared/sponsorblock';

export type SavedView = 'Original' | 'Translated' | 'Both';
export type SavedLine = Pick<TranscriptCue, 'text' | 'startSec' | 'translation'> & { durationSec?: number };
type SavedVideo = Pick<KnowledgeEntry, 'title' | 'channelName' | 'videoId' | 'durationSec' | 'phoneAnalysis'> &
  Partial<Pick<KnowledgeEntry, 'cleanedTranscript' | 'chapters' | 'tldr' | 'aiSponsors' | 'sponsorBlockRanges'>>;
export type SavedTrack = NonNullable<KnowledgeEntry['phoneAnalysis']> & { alternative?: 'earlier' | 'translation' };

// An invalid optional track from an import must not break the rest of the Library card.
function readable(lines: TranscriptCue[] | undefined, duration: number): TranscriptCue[] {
  return Array.isArray(lines) && lines.every(cue =>
    Number.isFinite(cue?.startSec) && cue.startSec >= 0 && cue.startSec < duration &&
    typeof cue.text === 'string' && cue.text.trim() &&
    (cue.translation == null || typeof cue.translation === 'string')) ? lines : [];
}

function validChapters(chapters: SavedTrack['chapters'] | undefined, duration: number) {
  return Array.isArray(chapters) ? chapters.filter(c => Number.isFinite(c?.startTime) &&
    c.startTime >= 0 && c.startTime < duration && typeof c.title === 'string' && c.title.trim() &&
    (c.summary == null || typeof c.summary === 'string')) : [];
}

function trimmed(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

// Whole-second rows from an older device cannot identify two separate words at that second.
export function uniqueCueSeconds(lines: readonly TranscriptCue[]) {
  const unique = new Map<number, TranscriptCue | null>();
  for (const line of lines) {
    if (!Number.isFinite(line?.startSec)) continue;
    const second = Math.floor(line.startSec);
    unique.set(second, unique.has(second) ? null : line);
  }
  return unique;
}

/** Match by the original timestamp and words. A stale selection must never replace a longer transcript. */
export function captionTracks(video: SavedVideo): SavedTrack[] {
  const extra = video.phoneAnalysis;
  const primary = readable(video.cleanedTranscript, video.durationSec);
  const saved = readable(extra?.lines, video.durationSec);
  const current = validChapters(video.chapters, video.durationSec);
  const earlierChapters = validChapters(extra?.chapters, video.durationSec);
  const chapters = current.length ? current : earlierChapters;
  const summary = trimmed(video.tldr) || trimmed(extra?.summary);
  const name = trimmed(extra?.language);
  const language = /^\p{L}[\p{L} -]{1,39}$/u.test(name) ? name : '';
  if (!primary.length) {
    if (!saved.length && !chapters.length && (!summary || summary === trimmed(video.tldr))) return [];
    return [{ lines: saved, summary, chapters, language }];
  }
  const main: SavedTrack = { lines: primary, summary, chapters, language: '' };
  if (!extra || !saved.length) return [main];

  const source = uniqueCueSeconds(primary);
  const old = uniqueCueSeconds(saved);
  const aligned = primary.every((cue, i) => !i || cue.startSec > primary[i - 1]!.startSec) && saved.every((line, i) => {
    const start = line.startSec;
    if (i && start <= saved[i - 1]!.startSec) return false;
    const second = Math.floor(start);
    const cue = source.get(second);
    return cue && old.get(second) === line && cue.text === line.text && cue.startSec === start;
  });
  if (language && saved.some(cue => cue.translation?.trim())) {
    let matches = 0;
    const merged = primary.map(cue => {
      const second = Math.floor(cue?.startSec);
      const prior = old.get(second);
      if (source.get(second) === cue && prior?.translation?.trim() &&
          prior.startSec === cue.startSec && prior.text === cue.text &&
          (aligned || prior.translation === cue.translation)) {
        ++matches;
        return { ...cue, translation: prior.translation };
      }
      if (!cue?.translation) return cue;
      const { translation: _omitted, ...original } = cue;
      return original;
    });
    const complete = primary.every(cue => cue?.translation?.trim());
    if (matches && (aligned || !complete || matches === primary.length)) {
      main.lines = merged;
      main.language = language;
    }
  }
  // Keep the earlier version available when its words differ or its language is unknown.
  const tracks = [main];
  if (main.lines !== primary && primary.some((line, i) =>
    line.translation?.trim() && line.translation !== main.lines[i]?.translation)) {
    tracks.push({ lines: primary, summary: '', chapters: [], language: '', alternative: 'translation' });
  }
  if (!aligned || (!language && saved.some(line => line.translation?.trim() &&
    source.get(Math.floor(line.startSec))?.translation !== line.translation))) {
    tracks.push({ lines: saved, summary: trimmed(extra.summary), chapters: earlierChapters, language, alternative: 'earlier' });
  }
  return tracks;
}

/** Reading filters are local to this open card. No playback preference or saved cue is changed. */
export function hiddenCaptionLines(video: SavedVideo, track: SavedTrack) {
  const community = validSponsorBlockRanges(video.sponsorBlockRanges, video.durationSec) ? video.sponsorBlockRanges : [];
  const ai = (Array.isArray(video.aiSponsors) ? video.aiSponsors : []).filter(s => s?.source === 'ai' && !s.disabled &&
    (s.actionType === 'skip' || s.actionType === 'mute' || s.actionType === 'full') &&
    Number.isFinite(s.startTime) && Number.isFinite(s.endTime) && s.startTime >= 0 &&
    s.endTime > s.startTime && s.endTime <= video.durationSec);
  function covered(ranges: typeof community) {
    const marked = new Set<number>();
    const eligible = ranges.filter(r => SKIPPABLE_AD_CATEGORIES.includes(r.category)).sort((a, b) => a.startTime - b.startTime);
    if (!eligible.length) return marked;
    // Merge on copies. Cue midpoints can be out of order when a long cue overlaps a shorter one.
    const windows: { start: number; end: number }[] = [];
    for (const range of eligible) {
      const last = windows.at(-1);
      if (last && last.end >= range.startTime) last.end = Math.max(last.end, range.endTime);
      else windows.push({ start: range.startTime, end: range.endTime });
    }
    track.lines.forEach((cue, i) => {
      const start = cue.startSec;
      const end = start + Math.max(.5, Number.isFinite(cue.durationSec) ? cue.durationSec : 0);
      const time = start + Math.max(0, end - start) / 2;
      let left = 0, right = windows.length;
      while (left < right) {
        const mid = Math.floor((left + right) / 2);
        if (windows[mid]!.end < time) left = mid + 1;
        else right = mid;
      }
      if (left < windows.length && windows[left]!.start <= time) marked.add(i);
    });
    return marked;
  }
  return { community: covered(community), ai: covered(ai) };
}

export function captionParts(line: SavedLine, view: SavedView): [string, string?] {
  const translated = line.translation?.trim() || '';
  if (view === 'Translated' && translated) return [translated];
  if (view === 'Both' && translated) return [line.text, translated];
  return [line.text];
}

/** Search the same source cues in all three views. A match never changes the chosen language. */
export function captionMatch(line: SavedLine, needle: string, view: SavedView) {
  const original = line.text.toLowerCase().includes(needle);
  const translated = !!line.translation?.toLowerCase().includes(needle);
  if (!needle || original === translated || !line.translation?.trim() || view === 'Both') return '';
  if (view === 'Translated' && original) return 'Matched original';
  if (view === 'Original' && translated) return 'Matched translation';
  return '';
}

function two(v: number) { return String(v).padStart(2, '0'); }

function clock(ms: number, srt: boolean) {
  const h = Math.floor(ms / 3600000);
  const mmss = two(Math.floor(ms / 60000) % 60) + ':' + two(Math.floor(ms / 1000) % 60);
  if (!srt) return (h > 0 ? h + ':' : '') + mmss;
  return two(h) + ':' + mmss + ',' + String(ms % 1000).padStart(3, '0');
}

function label(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function plain(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\n\u2028\u2029]/g, ' ');
}

/** Follow the Android reader's display windows without modifying source durations. */
export function savedFile(video: SavedVideo, view: SavedView, type: 'txt' | 'srt',
    analysis = captionTracks(video)[0], hidden?: ReadonlySet<number>): string {
  const lines = analysis?.lines;
  const last = lines?.at(-1);
  if (!analysis || !lines?.length || !last || !Number.isFinite(video.durationSec) || video.durationSec <= 0 ||
      !/^[a-zA-Z0-9_-]{11}$/.test(video.videoId)) return '';
  const endSec = Math.min(video.durationSec, last.startSec + (Number.isFinite(last.durationSec) && last.durationSec > 0
    ? Math.max(1, Math.ceil(last.durationSec)) : 1));
  const laterChapter = (analysis.chapters?.at(-1)?.startTime ?? -1) >= endSec;
  const through = video.durationSec - endSec > 15 && !laterChapter ? endSec : video.durationSec;
  const out: string[] = [];
  if (type === 'txt') {
    for (const part of [video.title, video.channelName]) {
      const field = label(part || '');
      if (field) out.push(field);
    }
    out.push('https://www.youtube.com/watch?v=' + video.videoId, '');
  }
  let previous = -1;
  let written = 0;
  for (const [index, line] of lines.entries()) {
    if (!line || typeof line.text !== 'string' || !line.text.trim() ||
        (line.translation != null && typeof line.translation !== 'string')) return '';
    const start = Math.round(line.startSec * 1000);
    if (!Number.isFinite(line.startSec) || line.startSec < 0 || !Number.isSafeInteger(start) ||
        start <= previous || line.startSec >= video.durationSec) return '';
    previous = start;
    // Keep the original next timestamp, even when that line will not be exported.
    if (hidden?.has(index)) continue;
    ++written;
    const words = captionParts(line, view);
    if (type === 'txt') {
      out.push(clock(start, false) + '  ' + words.join('\n'));
      continue;
    }
    const next = Math.round((lines[index + 1]?.startSec ?? through) * 1000);
    const hold = Number.isFinite(line.durationSec) && line.durationSec > 0
      ? Math.max(1, Math.round(line.durationSec * 1000)) : 8000;
    const end = Math.min(start + hold, next);
    if (!Number.isSafeInteger(end) || end <= start) return '';
    out.push(String(written), clock(start, true) + ' --> ' + clock(end, true), ...words.map(part => plain(part ?? '')), '');
  }
  return written ? out.concat('').join(type === 'srt' ? '\r\n' : '\n') : '';
}
