import { describe, expect, it } from 'vitest';
import { linePage, previewRange, savedRange } from '../src/sidepanel/components/saved-lines';

const first = { startSec: 0, text: 'Intro', durationSec: 3 };
const last = { startSec: 97, text: 'End', durationSec: 0, translation: 'Sfârșit' };
const lines = [first, last];
const saved = { cleanedTranscript: lines, durationSec: 3588, tldr: 'Summary',
  phoneAnalysis: { summary: 'Summary', chapters: [], lines, language: '' } };

describe('saved phone excerpts', () => {
  it('distinguishes cue bounds and runtime, including one line and missing introductions', () => {
    expect(previewRange(saved)).toBe('0:00–1:37 of 59:48');
    expect(savedRange([last], 3700)).toBe('1:37 of 1:01:40');
    expect(savedRange([{ ...first, startSec: 20 }, last], 98)).toBe('0:20–1:37 of 1:38');
    expect(savedRange(lines, 113)).toBe('');
    expect(savedRange([first, { ...last, durationSec: 4.1 }], 117)).toBe('');
  });
  it('never applies an alternate track range to a full browser summary', () => {
    expect(previewRange({ ...saved, tldr: 'Other summary' })).toBe('');
    expect(previewRange({ ...saved, cleanedTranscript: [first, { ...last, startSec: 3584 }] })).toBe('');
    expect(previewRange({ ...saved, phoneAnalysis: undefined })).toBe('');
    expect(previewRange({ ...saved, phoneAnalysis: { ...saved.phoneAnalysis, summary: '' } })).toBe('');
  });
  it('omits invalid and absent ranges', () => {
    expect(savedRange([], 3588)).toBe('');
    for (const length of [0, -1, 97, Infinity, NaN]) expect(savedRange(lines, length)).toBe('');
    for (const startSec of [-1, 3600, NaN, Infinity])
      expect(savedRange([first, { ...last, startSec }], 3588)).toBe('');
    expect(savedRange([last, first], 3588)).toBe('');
  });
  it('matches either language without losing the source timestamp', () => {
    expect(linePage(lines, 'sfÂrșit', 3).rows).toEqual([last]);
    expect(linePage(lines, '  INTRO ', 2).rows).toEqual([first]);
    expect(linePage(lines, 'missing', 0)).toMatchObject({ rows: [], total: 0 });
  });
  it('never mounts the whole long transcript and returns the last cue once', () => {
    const full = Array.from({ length: 19999 }, (_, startSec) => ({ ...first, startSec }));
    expect(linePage(full, '', -1)).toMatchObject({ current: 0, start: 0, end: 40 });
    const tail = linePage(full, '', 1000);
    expect(tail).toMatchObject({ current: 499, start: 19960, end: 19999 });
    expect(tail.rows.length).toBe(39);
    expect(tail.rows[38]?.startSec).toBe(19998);
  });
});
