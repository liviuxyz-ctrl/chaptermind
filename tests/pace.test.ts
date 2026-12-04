import { describe, expect, it } from 'vitest';
import {
  estimateChapterPace,
  estimateLocalPace,
  estimateSpeakerPace,
  normalizePlaybackRate,
  stepDynamicPlaybackRate,
} from '../src/shared/pace';
import type { Chapter, SponsorSegment, TranscriptCue } from '../src/shared/types';

function makeTranscript(wordsPerCue: number, durationSecPerCue: number, count: number): TranscriptCue[] {
  const text = Array.from({ length: wordsPerCue }, (_, i) => `word${i}`).join(' ');
  return Array.from({ length: count }, (_, idx) => ({
    startSec: idx * durationSecPerCue,
    durationSec: durationSecPerCue,
    text,
  }));
}

describe('normalizePlaybackRate', () => {
  it('rounds to 0.05x increments and clamps within bounds', () => {
    expect(normalizePlaybackRate(1.37)).toBe(1.35);
    expect(normalizePlaybackRate(1.38)).toBe(1.4);
    expect(normalizePlaybackRate(0.1)).toBe(0.5);
    expect(normalizePlaybackRate(5.0)).toBe(3.0);
    expect(normalizePlaybackRate(Number.NaN)).toBe(1);
  });
});

describe('estimateSpeakerPace', () => {
  it('returns null for empty or too-short transcripts', () => {
    expect(estimateSpeakerPace([])).toBeNull();
    expect(estimateSpeakerPace(makeTranscript(5, 2, 2))).toBeNull();
  });

  it('detects a very slow speaker and recommends speeding up', () => {
    // 5 words / 3s = 100 WPM; target 185 WPM => 1.85x
    const cues = makeTranscript(5, 3, 10);
    const est = estimateSpeakerPace(cues, [], 185);
    expect(est).not.toBeNull();
    expect(est!.wpm).toBe(100);
    expect(est!.label).toBe('Very Slow');
    expect(est!.recommendedRate).toBe(1.85);
  });

  it('never recommends slowing a fast speaker below 1.0x', () => {
    // 10 words / 3s = 200 WPM; target 185 WPM => clamped to 1.0x
    const cues = makeTranscript(10, 3, 10);
    const est = estimateSpeakerPace(cues, [], 185);
    expect(est).not.toBeNull();
    expect(est!.wpm).toBe(200);
    expect(est!.label).toBe('Fast');
    expect(est!.recommendedRate).toBe(1);
  });

  it('strips sponsor segments before calculating WPM', () => {
    // First 5 cues are a fast 240 WPM sponsor read (12 words / 3s),
    // remaining 10 cues are a slow 100 WPM main talk (5 words / 3s).
    const sponsorCues: TranscriptCue[] = Array.from({ length: 5 }, (_, i) => ({
      startSec: i * 3,
      durationSec: 3,
      text: Array.from({ length: 12 }, (_, w) => `ad${w}`).join(' '),
    }));
    const talkCues: TranscriptCue[] = Array.from({ length: 10 }, (_, i) => ({
      startSec: 15 + i * 3,
      durationSec: 3,
      text: Array.from({ length: 5 }, (_, w) => `talk${w}`).join(' '),
    }));
    const sponsor: SponsorSegment = {
      uuid: 'sp-1',
      category: 'sponsor',
      actionType: 'skip',
      startTime: 0,
      endTime: 15,
      source: 'sponsorblock',
    };

    const est = estimateSpeakerPace([...sponsorCues, ...talkCues], [sponsor], 185);
    expect(est).not.toBeNull();
    expect(est!.wpm).toBe(100);
    expect(est!.label).toBe('Very Slow');
  });

  it('caps auto speed recommendation at maxAutoRate', () => {
    // 3 words / 3s = 60 WPM; 185 / 60 = 3.08x => capped at 2.25x
    const cues = makeTranscript(3, 3, 12);
    const est = estimateSpeakerPace(cues, [], 185, 2.25);
    expect(est).not.toBeNull();
    expect(est!.recommendedRate).toBe(2.25);
  });

  it('computes speaking efficiency and silent/non-speaking gaps', () => {
    // 10 cues x 3s = 30s spoken inside a 60s total video => 50% talk, 30s silent + outro gap
    const cues = makeTranscript(6, 3, 10);
    const est = estimateSpeakerPace(cues, [], 185, 2.25, 60);
    expect(est).not.toBeNull();
    expect(est!.spokenSec).toBe(30);
    expect(est!.silentSec).toBe(30);
    expect(est!.speechEfficiencyPct).toBe(50);
    expect(est!.silentGaps.some((g) => g.kind === 'outro' && g.durationSec >= 25)).toBe(true);
  });

  it('detects mid-video silent pauses and [Music] non-speech gaps', () => {
    const cues: TranscriptCue[] = [
      ...Array.from({ length: 6 }, (_, i) => ({
        startSec: i * 3,
        durationSec: 3,
        text: 'one two three four five six',
      })),
      { startSec: 18, durationSec: 6, text: '[Music]' },
      ...Array.from({ length: 6 }, (_, i) => ({
        startSec: 28 + i * 3,
        durationSec: 3,
        text: 'one two three four five six',
      })),
    ];
    const est = estimateSpeakerPace(cues, [], 185, 2.25, 50);
    expect(est).not.toBeNull();
    expect(est!.silentGaps.length).toBeGreaterThanOrEqual(1);
    expect(est!.silentGaps[0]!.startSec).toBe(18);
  });
});

describe('estimateLocalPace & stepDynamicPlaybackRate', () => {
  it('adapts speed per section: slow intro speeds up, fast section stays 1.0x', () => {
    // 0-60s: slow speaker (5 words / 3s = 100 WPM)
    const slowPart: TranscriptCue[] = Array.from({ length: 20 }, (_, i) => ({
      startSec: i * 3,
      durationSec: 3,
      text: Array.from({ length: 5 }, (_, w) => `slow${w}`).join(' '),
    }));
    // 60-120s: fast speaker (10 words / 3s = 200 WPM)
    const fastPart: TranscriptCue[] = Array.from({ length: 20 }, (_, i) => ({
      startSec: 60 + i * 3,
      durationSec: 3,
      text: Array.from({ length: 10 }, (_, w) => `fast${w}`).join(' '),
    }));
    const full = [...slowPart, ...fastPart];

    const atSlow = estimateLocalPace(full, [], 15, 185);
    expect(atSlow).not.toBeNull();
    expect(atSlow!.wpm).toBe(100);
    expect(atSlow!.recommendedRate).toBe(1.85);

    const atFast = estimateLocalPace(full, [], 90, 185);
    expect(atFast).not.toBeNull();
    expect(atFast!.wpm).toBe(200);
    expect(atFast!.recommendedRate).toBe(1);
  });

  it('smoothly steps speed with deadband to avoid jitter', () => {
    // Within deadband (0.05 < 0.08) -> stays unchanged
    expect(stepDynamicPlaybackRate(1.5, 1.55, 0.1, 0.08)).toBe(1.5);
    // Larger difference -> moves by at most maxStep (0.10x)
    expect(stepDynamicPlaybackRate(1.2, 1.85, 0.1, 0.08)).toBe(1.3);
    expect(stepDynamicPlaybackRate(1.8, 1.0, 0.1, 0.08)).toBe(1.7);
  });

  it('estimates pace per chapter independently', () => {
    const slowCh: TranscriptCue[] = Array.from({ length: 15 }, (_, i) => ({
      startSec: i * 3,
      durationSec: 3,
      text: 'one two three four five',
    }));
    const fastCh: TranscriptCue[] = Array.from({ length: 15 }, (_, i) => ({
      startSec: 60 + i * 3,
      durationSec: 3,
      text: 'one two three four five six seven eight nine ten',
    }));
    const chapters: Chapter[] = [
      { id: 'c1', title: 'Slow Intro', startTime: 0, endTime: 60, source: 'youtube' },
      { id: 'c2', title: 'Fast Q&A', startTime: 60, endTime: 120, source: 'youtube' },
    ];
    const est1 = estimateChapterPace([...slowCh, ...fastCh], [], chapters, 10, 185);
    const est2 = estimateChapterPace([...slowCh, ...fastCh], [], chapters, 75, 185);
    expect(est1?.chapterTitle).toBe('Slow Intro');
    expect(est1?.recommendedRate).toBe(1.85);
    expect(est2?.chapterTitle).toBe('Fast Q&A');
    expect(est2?.recommendedRate).toBe(1);
  });
});
