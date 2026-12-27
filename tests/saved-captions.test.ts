import { describe, expect, it } from 'vitest';
import { captionMatch, captionParts, captionTracks, hiddenCaptionLines, savedFile, type SavedView } from '../src/sidepanel/components/saved-captions';
import { linePage } from '../src/sidepanel/components/saved-lines';

const first = { text: 'Start here', translation: 'Începe aici', startSec: 0, durationSec: 1.25 };
const last = { text: 'Finish', translation: 'Sfârșit', startSec: 97, durationSec: 0 };
const lines = [first, { text: 'Only source', startSec: 54, durationSec: 0 }, last];
const video = {
  title: 'Saved talk', channelName: 'Creator', videoId: 'aB3dE5gH9j_', durationSec: 3588,
  phoneAnalysis: { summary: '', chapters: [], lines, language: 'Romanian' },
};
const modes: SavedView[] = ['Original', 'Translated', 'Both'];

describe('same saved transcript on either device', () => {
  const source = lines.map(({ text, startSec, durationSec }) => ({ text, startSec, durationSec }));
  const browser = { ...video, phoneAnalysis: undefined, cleanedTranscript: source };

  it('opens and exports browser-only saves with no phone analysis', () => {
    const snapshot = JSON.stringify(browser);
    expect(captionTracks(browser)).toMatchObject([{ lines: source, language: '' }]);
    expect(savedFile(browser, 'Original', 'txt')).toBe(savedFile(video, 'Original', 'txt'));
    expect(savedFile(browser, 'Original', 'srt')).toBe(savedFile(video, 'Original', 'srt'));
    expect(JSON.stringify(browser)).toBe(snapshot);
  });

  it('keeps the complete original on a translated subset and leaves unmatched lines in the original language', () => {
    const entry = { ...browser, phoneAnalysis: { ...video.phoneAnalysis, lines: [last] } };
    const snapshot = JSON.stringify(entry);
    const tracks = captionTracks(entry);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.lines).toEqual([source[0], source[1], last]);
    expect(tracks[0]!.language).toBe('Romanian');
    expect(savedFile(entry, 'Translated', 'txt')).toContain('00:00  Start here\n00:54  Only source\n01:37  Sfârșit');
    expect(JSON.stringify(entry)).toBe(snapshot);
  });

  it('never applies an earlier translation to different words, fractional times or ambiguous seconds', () => {
    for (const replacement of [
      [{ ...source[0]!, text: 'Different words' }],
      [{ ...source[0]!, startSec: 0.125 }],
      [source[0]!, { ...source[0]!, startSec: 0.4 }],
    ]) {
      const entry = { ...video, cleanedTranscript: [...replacement, source[1]!, last] };
      const tracks = captionTracks(entry);
      expect(tracks).toHaveLength(2);
      expect(tracks[0]!.lines[0]!.translation).toBeFalsy();
      expect(tracks[0]!.lines.at(-1)?.translation).toBe(last.translation);
      expect(tracks[1]!.lines).toEqual(lines);
      expect(savedFile(entry, 'Both', 'txt')).not.toContain(first.translation);
      expect(savedFile(entry, 'Both', 'txt', tracks[1])).toContain(first.translation);
    }
  });

  it('does not relabel an unrelated complete translation on refresh', () => {
    const cleanedTranscript = source.map(cue => ({ ...cue, translation: 'Traduit' }));
    const entry = { ...video, cleanedTranscript, phoneAnalysis: { ...video.phoneAnalysis, lines: [last, { ...last, startSec: 99 }] } };
    const [main, prior] = captionTracks(entry);
    expect(main).toMatchObject({language: '', lines: cleanedTranscript});
    expect(prior?.language).toBe('Romanian');
  });

  it('only treats an ordered selection as aligned and keeps each independent translation accessible', () => {
    const reversed = { ...browser, phoneAnalysis: { ...video.phoneAnalysis, lines: [last, first] } };
    const [main, older] = captionTracks(reversed);
    expect(main?.lines).toEqual(source);
    expect(older?.lines).toEqual([last, first]);
    expect(savedFile(reversed, 'Both', 'srt', older)).toBe('');
    const labeled = { ...video, cleanedTranscript: source.map(cue => ({ ...cue, translation: 'Traduit' })),
      phoneAnalysis: { ...video.phoneAnalysis, lines: [last] } };
    const [reading, alternate] = captionTracks(labeled);
    expect(reading?.language).toBe('Romanian');
    expect(savedFile(labeled, 'Both', 'txt', reading)).not.toContain('Traduit');
    expect(alternate?.language).toBe('');
    expect(savedFile(labeled, 'Translated', 'txt', alternate)).toContain('Traduit');
    expect(savedFile(labeled, 'Translated', 'txt', alternate)).not.toContain('Sfârșit');
  });

  it('isolates malformed imports and ignores invalid optional data without losing a valid track', () => {
    const malformed = { ...video, cleanedTranscript: source, tldr: 3, aiSponsors: {}, chapters: [null],
      phoneAnalysis: { ...video.phoneAnalysis, lines: [null], language: {} } } as unknown as typeof browser;
    expect(captionTracks(malformed)).toEqual([{ summary:'', language:'', lines:source, chapters:[] }]);
    expect(hiddenCaptionLines(malformed, captionTracks(malformed)[0]!)).toEqual({community:new Set(),ai:new Set()});
    const badTranslation = { ...video, cleanedTranscript: source,
      phoneAnalysis: { ...video.phoneAnalysis, lines: [{ ...last, translation: 1 }] } } as unknown as typeof browser;
    expect(savedFile(badTranslation, 'Original', 'txt')).toBe(savedFile(browser, 'Original', 'txt'));
    expect(captionTracks({ ...video, cleanedTranscript: [null] } as unknown as typeof browser)[0]?.lines).toEqual(lines);
    const summaryOnly = { ...video, phoneAnalysis: { ...video.phoneAnalysis, lines:[], summary:'Last discussion' } };
    expect(captionTracks(summaryOnly)[0]?.summary).toBe('Last discussion');
  });

  it('preserves independent chapter and summary fallbacks and ignores non-language labels', () => {
    const chapters = [{ title: 'Overview', id: 'one', startTime: 0, endTime: 98, source: 'ai' as const }];
    const extra = { ...video.phoneAnalysis, chapters, language:'bad\nname', summary:'Phone' };
    const [current, alternate] = captionTracks({ ...browser, phoneAnalysis: extra, tldr:'Current' });
    expect(current).toMatchObject({ summary: 'Current', chapters, lines:source, language:'' });
    expect(alternate).toMatchObject({ summary:'Phone', lines, language:'' });
    expect(captionTracks({ ...browser, chapters, phoneAnalysis: { ...extra, chapters:[] } })[0])
      .toMatchObject({summary:'Phone', chapters});
  });

  it('prefers the main chapters and keeps alternate work without duplicating matching tracks', () => {
    const chapters = [{ title: 'Current section', id: 'one', startTime: 0, endTime: 98, source: 'ai' as const }];
    const item = { ...video, chapters, cleanedTranscript: source, tldr: 'Summary' };
    expect(captionTracks(item)).toMatchObject([{ chapters, summary: 'Summary', lines }]);
    expect(captionTracks({ ...video, cleanedTranscript: [] })[0]!.lines).toEqual(lines);
    expect(captionTracks({ ...browser, cleanedTranscript: [] })).toEqual([]);
  });

  it('uses only reviewed intervals, excludes muted rows once and never exports a hidden line or extends across its start', () => {
    const data = { ...browser, cleanedTranscript: [first, { ...source[1]!, startSec: 1 }, last],
      sponsorBlockRanges: [{category:'sponsor' as const, startTime:1.25, endTime:3}],
      aiSponsors: [{uuid:'saved', category:'filler' as const,source:'ai' as const,actionType:'skip' as const,startTime:97,endTime:99}] };
    const track = captionTracks(data)[0]!;
    const hidden = hiddenCaptionLines(data, track);
    expect([...hidden.community]).toEqual([1]);
    expect([...hidden.ai]).toEqual([2]);
    expect(savedFile(data, 'Original', 'srt', track, hidden.community)).toBe(
      '1\r\n00:00:00,000 --> 00:00:01,000\r\nStart here\r\n\r\n2\r\n00:01:37,000 --> 00:01:38,000\r\nFinish\r\n\r\n');
    expect(savedFile(data, 'Original', 'txt', track, hidden.ai)).not.toContain('Finish');
    expect(savedFile(data, 'Original', 'txt', track, new Set([0,1,2]))).toBe('');
    expect(savedFile(data, 'Original', 'txt')).toContain('Only source');
    const disabled = {...data,aiSponsors:data.aiSponsors.map(s=>({...s,disabled:true})),sponsorBlockRanges:undefined};
    expect(hiddenCaptionLines(disabled, track)).toEqual({community:new Set(),ai:new Set()});
  });

  it('coalesces overlapping, unordered AI ranges without mutating them or counting unrelated markers', () => {
    const ranges = [[94, 98],[0.5, 1],[52, 98],[52, 55],[0, .625]].map(([start, end], i) => ({
      source:'ai' as const, category:'filler' as const, uuid:String(i), actionType:'skip' as const,
      startTime:start!, endTime:end!,
    }));
    const entry = { ...browser, aiSponsors:ranges };
    const before = JSON.stringify(entry);
    const track = captionTracks(entry)[0]!;
    expect([...hiddenCaptionLines(entry, track).ai]).toEqual([0, 1, 2]);
    expect(JSON.stringify(entry)).toBe(before);
    const invalid = { ...entry, aiSponsors: [
      { ...ranges[0]!, source:'heatmap' as const }, { ...ranges[1]!, actionType:'chapter' as const },
      { ...ranges[2]!, category:'preview' as const }, { ...ranges[3]!, endTime:Infinity },
      { ...ranges[4]!, actionType:'poi' as const },
    ] };
    expect([...hiddenCaptionLines(invalid, track).ai]).toEqual([]);
  });
});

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
