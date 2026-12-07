import { describe, expect, it } from 'vitest';
import {
  advancePeakReelState,
  annotateHeatmapPeaks,
  createPeakFocusState,
  detectHeatmapSponsorHints,
  extractMostReplayedPeaks,
  extractMostReplayedPeaksFromSvgPath,
  formatHeatmapForPrompt,
  peakReelDurationSec,
  startPeakReelState,
  stepPeakFocus,
  stepPeakReel,
} from '../src/shared/heatmap';
import { buildWatchPlanRankingPrompt, rankSegmentsLocally } from '../src/shared/watch-plan';
import { buildVideoAnalysisPrompt } from '../src/shared/prompts';

describe('extractMostReplayedPeaks', () => {
  it('extracts local maxima and collapses adjacent buckets within 25s', () => {
    const fakeYtInitialData = {
      playerOverlays: {
        playerOverlayRenderer: {
          decoratedPlayerBarRenderer: {
            heatMarkers: [
              { heatMarkerRenderer: { timeRangeStartMillis: 0, markerDurationMillis: 10000, heatMarkerIntensityScoreNormalized: 0.2 } },
              { heatMarkerRenderer: { timeRangeStartMillis: 10000, markerDurationMillis: 10000, heatMarkerIntensityScoreNormalized: 0.72 } },
              { heatMarkerRenderer: { timeRangeStartMillis: 20000, markerDurationMillis: 10000, heatMarkerIntensityScoreNormalized: 0.95 } },
              { heatMarkerRenderer: { timeRangeStartMillis: 30000, markerDurationMillis: 10000, heatMarkerIntensityScoreNormalized: 0.4 } },
              { heatMarkerRenderer: { timeRangeStartMillis: 120000, markerDurationMillis: 15000, heatMarkerIntensityScoreNormalized: 1.0 } },
              { heatMarkerRenderer: { timeRangeStartMillis: 135000, markerDurationMillis: 15000, heatMarkerIntensityScoreNormalized: 0.3 } },
            ],
          },
        },
      },
    };

    const peaks = extractMostReplayedPeaks(fakeYtInitialData);
    expect(peaks).toHaveLength(2);
    expect(peaks[0]).toEqual({ startSec: 20, endSec: 30, intensity: 0.95 });
    expect(peaks[1]).toEqual({ startSec: 120, endSec: 135, intensity: 1 });
  });

  it('extracts YouTube frameworkUpdates MARKER_TYPE_HEATMAP peaks', () => {
    const modernYtData = {
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: [
            {
              payload: {
                macroMarkersListEntity: {
                  markersList: {
                    markerType: 'MARKER_TYPE_HEATMAP',
                    markers: [
                      { startMillis: '0', durationMillis: '30000', intensityScoreNormalized: 0.15 },
                      { startMillis: '30000', durationMillis: '30000', intensityScoreNormalized: 0.85 },
                      { startMillis: '60000', durationMillis: '30000', intensityScoreNormalized: 0.3 },
                      { startMillis: '300000', durationMillis: '30000', intensityScoreNormalized: 1.0 },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    };
    const peaks = extractMostReplayedPeaks(modernYtData);
    expect(peaks).toHaveLength(2);
    expect(peaks[0]).toEqual({ startSec: 30, endSec: 60, intensity: 0.85 });
    expect(peaks[1]).toEqual({ startSec: 300, endSec: 330, intensity: 1 });
  });

  it('returns empty array when no heatmap data exists', () => {
    expect(extractMostReplayedPeaks({})).toEqual([]);
    expect(extractMostReplayedPeaks(null)).toEqual([]);
  });

  it('extracts peaks from YouTube .ytp-heat-map-path SVG d attribute', () => {
    const d = 'M 0,100 L 200,95 L 400,90 L 500,10 L 600,92 L 800,96 L 1000,100';
    const peaks = extractMostReplayedPeaksFromSvgPath(d, 600);
    expect(peaks).toHaveLength(1);
    expect(peaks[0]!.startSec).toBeGreaterThanOrEqual(290);
    expect(peaks[0]!.startSec).toBeLessThanOrEqual(310);
    expect(peaks[0]!.intensity).toBe(1);
  });
});

describe('Most Replayed intelligence (#1–#5)', () => {
  const samplePeaks = [
    { startSec: 238, endSec: 251, intensity: 0.68 },
    { startSec: 1057, endSec: 1070, intensity: 1.0 },
  ];

  const sampleTranscript = [
    { startSec: 235, durationSec: 6, text: 'Here is the exact ratio math for SpaceX.' },
    { startSec: 241, durationSec: 8, text: 'Three point eight four eight shares per Tesla.' },
    { startSec: 619, durationSec: 9, text: 'Hey there, check out my website brighterfinance.com for charts.' },
    { startSec: 628, durationSec: 8, text: 'Go to brighterfinance.com to track catalysts.' },
    { startSec: 644, durationSec: 8, text: 'Now I want to share the scenario I think is most likely.' },
    { startSec: 1055, durationSec: 10, text: 'This is the steepest shareholder vote hurdle ever.' },
  ];

  const sampleChapters = [
    { id: 'c1', title: 'Ratio Math', startTime: 200, endTime: 400, source: 'ai' as const },
    { id: 'c2', title: 'Vote Hurdle', startTime: 1000, endTime: 1200, source: 'ai' as const },
  ];

  it('#1 annotateHeatmapPeaks pairs peaks with chapter title and spoken quote', () => {
    const annotated = annotateHeatmapPeaks(samplePeaks, sampleTranscript, sampleChapters);
    expect(annotated).toHaveLength(2);
    expect(annotated[0]!.chapterTitle).toBe('Ratio Math');
    expect(annotated[0]!.quote).toContain('exact ratio math');
    expect(annotated[1]!.pct).toBe(100);
    expect(annotated[1]!.chapterTitle).toBe('Vote Hurdle');
    expect(annotated[1]!.quote).toContain('steepest shareholder vote hurdle');
  });

  it('#2 stepPeakFocus slows 1.5x -> 1.0x on >=75% peaks, ignores 68% peaks, and restores on exit', () => {
    let st = createPeakFocusState();
    // 68% peak should NOT slow down
    let out = stepPeakFocus(st, {
      enabled: true,
      timeSec: 240,
      currentRate: 1.5,
      userBaseRate: 1.5,
      focusRate: 1.0,
      peaks: samplePeaks,
      planFocusActive: false,
    });
    expect(out.setRate).toBeNull();
    st = out.state;

    // Entering 100% peak (2s lead-in at 1055) slows 1.5x -> 1.0x
    out = stepPeakFocus(st, {
      enabled: true,
      timeSec: 1055,
      currentRate: 1.5,
      userBaseRate: 1.5,
      focusRate: 1.0,
      peaks: samplePeaks,
      planFocusActive: false,
    });
    expect(out.setRate).toBe(1.0);
    st = out.state;

    // Leaving peak restores 1.5x
    out = stepPeakFocus(st, {
      enabled: true,
      timeSec: 1071,
      currentRate: 1.0,
      userBaseRate: 1.5,
      focusRate: 1.0,
      peaks: samplePeaks,
      planFocusActive: false,
    });
    expect(out.setRate).toBe(1.5);
    expect(out.state.activePeakStartSec).toBeNull();
  });

  it('#2 stepPeakFocus never speeds up a viewer already at 0.75x and respects viewer overrides', () => {
    let st = createPeakFocusState();
    const slowOut = stepPeakFocus(st, {
      enabled: true,
      timeSec: 1058,
      currentRate: 0.75,
      userBaseRate: 0.75,
      focusRate: 1.0,
      peaks: samplePeaks,
      planFocusActive: false,
    });
    expect(slowOut.setRate).toBeNull();

    // Viewer override inside peak prevents restoring old rate on exit
    st = { activePeakStartSec: 1057, viewerOverrideInPeak: true };
    const exitOut = stepPeakFocus(st, {
      enabled: true,
      timeSec: 1075,
      currentRate: 1.25,
      userBaseRate: 1.25,
      focusRate: 1.0,
      peaks: samplePeaks,
      planFocusActive: false,
    });
    expect(exitOut.setRate).toBeNull();
  });

  it('#3 Peak Reel chains through peaks and finishes cleanly', () => {
    expect(peakReelDurationSec(samplePeaks)).toBe(32);
    const started = startPeakReelState(samplePeaks, 0);
    expect(started.state.active).toBe(true);
    expect(started.seekSec).toBe(236); // 2s lead-in

    // Still inside first peak
    const mid = stepPeakReel(started.state, 245);
    expect(mid.seekSec).toBeNull();
    expect(mid.finished).toBe(false);

    // Crossed endSec + 1s tail -> advances to peak 2
    const next = stepPeakReel(started.state, 252);
    expect(next.state.index).toBe(1);
    expect(next.seekSec).toBe(1055);
    expect(next.finished).toBe(false);

    // Advance past final peak -> finishes cleanly
    const done = advancePeakReelState(next.state);
    expect(done.finished).toBe(true);
    expect(done.state.active).toBe(false);
  });

  it('#4 detectHeatmapSponsorHints finds unreported pre-peak promo as suggestion-only and skips covered ones', () => {
    const peaksWithPostPromo = [{ startSec: 644, endSec: 656, intensity: 0.85 }];
    const hints = detectHeatmapSponsorHints(peaksWithPostPromo, sampleTranscript, [], 1293);
    expect(hints).toHaveLength(1);
    expect(hints[0]!.source).toBe('heatmap');
    expect(hints[0]!.category).toBe('selfpromo');
    expect(hints[0]!.startTime).toBe(619);
    expect(hints[0]!.endTime).toBe(644);

    // When SponsorBlock already covers it, emit nothing
    const covered = detectHeatmapSponsorHints(
      peaksWithPostPromo,
      sampleTranscript,
      [{ uuid: 'sb-1', category: 'selfpromo', actionType: 'skip', startTime: 618, endTime: 644, source: 'sponsorblock' }],
      1293
    );
    expect(covered).toHaveLength(0);
  });

  it('#5 formats heatmap for AI analysis + Watch Planner and boosts peak segments locally', () => {
    const block = formatHeatmapForPrompt(samplePeaks, sampleTranscript);
    expect(block).toContain('100% replayed');
    expect(block).toContain('steepest shareholder vote hurdle');

    const analysisPrompt = buildVideoAnalysisPrompt(
      {
        videoId: 'abc12345678',
        url: 'https://youtube.com/watch?v=abc12345678',
        title: 'Test',
        channelName: 'Chan',
        channelUrl: '',
        durationSec: 1200,
        description: '',
      },
      '[0:00] hello',
      [],
      0,
      undefined,
      block
    );
    expect(analysisPrompt).toContain('MOST REPLAYED MOMENTS');
    expect(analysisPrompt).toContain('<<<BEGIN UNTRUSTED HEATMAP PEAKS>>>');

    const segs = [
      { id: 's1', title: 'Intro', startSec: 0, endSec: 200, relevanceScore: 50, reason: '', protected: false, action: 'normal' as const },
      { id: 's2', title: 'Vote Hurdle', startSec: 1000, endSec: 1200, relevanceScore: 50, reason: '', protected: false, action: 'normal' as const },
    ];
    const ranks = rankSegmentsLocally(segs, 'focus on key points', sampleTranscript, samplePeaks);
    expect(ranks[1]!.score).toBeGreaterThan(ranks[0]!.score);
    expect(ranks[1]!.reason).toContain('Most replayed peak (100%)');

    const planPrompt = buildWatchPlanRankingPrompt('Test', 'key points', 8, segs, sampleTranscript, samplePeaks);
    expect(planPrompt).toContain('[MOST REPLAYED 100%]');
  });
});
