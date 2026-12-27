import { describe, expect, it } from 'vitest';
import { captionMatch, captionParts, savedFile, type SavedView } from '../src/sidepanel/components/saved-captions';
import { linePage } from '../src/sidepanel/components/saved-lines';

const first = { text: 'Start here', translation: 'Începe aici', startSec: 0, durationSec: 1.25 };
const last = { text: 'Finish', translation: 'Sfârșit', startSec: 97, durationSec: 0 };
const lines = [first, { text: 'Only source', startSec: 54, durationSec: 0 }, last];
const video = {
  title: 'Saved talk', channelName: 'Creator', videoId: 'aB3dE5gH9j_', durationSec: 3588,
  phoneAnalysis: { summary: '', chapters: [], lines, language: 'Romanian' },
};
const modes: SavedView[] = ['Original', 'Translated', 'Both'];

describe('saved caption languages', () => {
  it('keeps the active view and identifies a hit in the other language', () => {
    expect(captionMatch(first, 'aici', 'Original')).toBe('Matched translation');
    expect(captionMatch(first, 'here', 'Translated')).toBe('Matched original');
    expect(captionParts(first, 'Original')).toEqual(['Start here']);
    expect(captionParts(first, 'Translated')).toEqual(['Începe aici']);
    expect(captionParts(first, 'Both')).toEqual(['Start here', 'Începe aici']);
    for (const mode of modes) {
      expect(captionMatch(first, '', mode)).toBe('');
      expect(captionMatch(first, 'e', mode)).toBe('');
      expect(captionMatch(first, 'not found', mode)).toBe('');
      expect(captionMatch(lines[1]!, 'only', mode)).toBe('');
      expect(captionParts(lines[1]!, mode)).toEqual(['Only source']);
    }
  });
  it('keeps one shared search result and page across languages', () => {
    const track = Array.from({ length: 123 }, (_, n) =>
      ({ ...first, text: first.text + n, translation: first.translation + n, startSec: n + 3 }));
    for (const filter of ['aici', 'here', 'e']) {
      const match = linePage(track, filter, 3);
      expect(match.total).toBe(123);
      expect(match.rows.map(row => row.startSec)).toEqual([123, 124, 125]);
      for (const mode of modes) {
        expect(match.rows.map(row => captionParts(row, mode)[0].slice(-3))).toEqual(['120', '121', '122']);
      }
    }
  });
  it('exports the complete track with actual cue starts after filtering', () => {
    const frozen = JSON.stringify(video);
    expect(linePage(lines, 'sfârșit', 3).rows).toHaveLength(1);
    expect(savedFile(video, 'Both', 'txt')).toBe('Saved talk\nCreator\nhttps://www.youtube.com/watch?v=aB3dE5gH9j_\n\n'
      + '00:00  Start here\nÎncepe aici\n00:54  Only source\n01:37  Finish\nSfârșit\n');
    expect(savedFile(video, 'Original', 'txt')).not.toMatch(/Începe|Sfârșit/);
    expect(savedFile(video, 'Translated', 'txt')).not.toMatch(/Start here|Finish/);
    expect(JSON.stringify(video)).toBe(frozen);
  });
  it('preserves fractional durations, limits guessed holds, escapes markup and keeps a final excerpt short', () => {
    const text = savedFile(video, 'Both', 'srt');
    expect(text).toBe('1\r\n00:00:00,000 --> 00:00:01,250\r\nStart here\r\nÎncepe aici\r\n\r\n'
      + '2\r\n00:00:54,000 --> 00:01:02,000\r\nOnly source\r\n\r\n'
      + '3\r\n00:01:37,000 --> 00:01:38,000\r\nFinish\r\nSfârșit\r\n\r\n');
    const custom = { ...video, phoneAnalysis: { ...video.phoneAnalysis, lines: [
      { ...first, text: '<i>T & C</i>\nCaption', startSec: .057 }, { ...last, startSec: 1.2 },
    ] } };
    expect(savedFile(custom, 'Original', 'srt')).toContain(
      '00:00:00,057 --> 00:00:01,200\r\n&lt;i&gt;T &amp; C&lt;/i&gt; Caption');
    expect(savedFile({ ...video, durationSec: 100 }, 'Translated', 'srt')).toContain(
      '00:01:37,000 --> 00:01:40,000\r\nSfârșit');
  });
  it('rejects duplicate, invalid or unordered cue starts without a partial file', () => {
    for (const startSec of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, .0001, 3588, 4600]) {
      const bad = { ...video, phoneAnalysis: { ...video.phoneAnalysis, lines: [first, { ...last, startSec }] } };
      expect(savedFile(bad, 'Original', 'srt')).toBe('');
      expect(savedFile(bad, 'Both', 'txt')).toBe('');
    }
    expect(savedFile({ ...video, phoneAnalysis: undefined }, 'Original', 'txt')).toBe('');
    expect(savedFile({ ...video, videoId: 'not valid' }, 'Both', 'txt')).toBe('');
    expect(savedFile({ ...video, phoneAnalysis: { ...video.phoneAnalysis, lines: [last, first] } }, 'Both', 'srt')).toBe('');
  });
});
