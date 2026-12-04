import { describe, expect, it } from 'vitest';
import {
  extractMostReplayedPeaks,
  extractMostReplayedPeaksFromSvgPath,
} from '../src/shared/heatmap';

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
