import type { KnowledgeEntry, TranscriptCue } from '../../shared/types';

export type SavedView = 'Original' | 'Translated' | 'Both';
export type SavedLine = Pick<TranscriptCue, 'text' | 'startSec' | 'translation'> & { durationSec?: number };
type SavedVideo = Pick<KnowledgeEntry, 'title' | 'channelName' | 'videoId' | 'durationSec' | 'phoneAnalysis'>;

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
export function savedFile(video: SavedVideo, view: SavedView, type: 'txt' | 'srt'): string {
  const analysis = video.phoneAnalysis;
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
  for (const [index, line] of lines.entries()) {
    if (!line || typeof line.text !== 'string' || !line.text.trim() ||
        (line.translation != null && typeof line.translation !== 'string')) return '';
    const start = Math.round(line.startSec * 1000);
    if (!Number.isFinite(line.startSec) || line.startSec < 0 || !Number.isSafeInteger(start) ||
        start <= previous || line.startSec >= video.durationSec) return '';
    previous = start;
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
    out.push(String(index + 1), clock(start, true) + ' --> ' + clock(end, true), ...words.map(part => plain(part ?? '')), '');
  }
  return out.concat('').join(type === 'srt' ? '\r\n' : '\n');
}
