import { describe, it, expect } from 'vitest';
import { DEFAULT_SETTINGS, type HeatmapPeak } from '../src/shared/types';
import { savedHeatmap, validSavedHeatmap } from '../src/shared/saved-heatmap';
import { extractMostReplayedPeaks } from '../src/shared/heatmap';
import { buildValidatedEntry, retainViewerData } from '../src/background/services/analysis';

const first = { startSec: 5, endSec: 11, intensity: 0.83 };
const last = { startSec: 75, endSec: 82, intensity: 1 };

function entry(heatmapPeaks?: HeatmapPeak[], durationSec = 80) {
  return buildValidatedEntry(DEFAULT_SETTINGS, {
    meta: { videoId: 'v0000000000', url: '', title: 'Topic', description: '', channelName: '', channelUrl: '', durationSec },
    cleanedCues: [], sponsorBlockCount: 0, sponsorTimeStrippedSec: 0, label: 'validation',
    // Data in generated text cannot supply replay measurements.
    rawReply: JSON.stringify({ tldr: 'Saved summary text.', chapters: [], heatmapPeaks: [first] }),
    heatmapPeaks,
  });
}

describe('saving replay markers from the current YouTube page', () => {
  it('stores the extractor output, bounded by the player and independent of the answer', () => {
    const rows = extractMostReplayedPeaks({ heatMarkers: [first, last].map(p => ({
      heatMarkerRenderer: { timeRangeStartMillis: 1000 * p.startSec,
        markerDurationMillis: 1000 * (p.endSec - p.startSec), heatMarkerIntensityScoreNormalized: p.intensity },
    })) });
    expect(entry().heatmapPeaks).toBeUndefined();
    expect(entry(rows).heatmapPeaks).toEqual([{ ...last, endSec: 80 }]);
    expect(rows[rows.length - 1]).toEqual(last);
  });

  it('projects only three numeric fields, clips final intervals and drops empty ones', () => {
    const pageRow = { ...first, title: 'extra', href: 'example.invalid' };
    const saved = savedHeatmap([pageRow, last], 79.9);
    expect(saved).toEqual([first, { ...last, endSec: 79 }]);
    expect(savedHeatmap([first, last], 75)).toEqual([first]);
    expect(savedHeatmap([last], 75)).toBeUndefined();
    expect(validSavedHeatmap([pageRow], 80)).toBe(false);
  });

  it('allows only bounded chronological measurements in the Library', () => {
    const six = Array.from({ length: 6 }, (_, index) =>
      ({ startSec: index * 6, endSec: (index + 1) * 6, intensity: index / 5 }));
    expect(validSavedHeatmap(six, 36)).toBe(true);
    for (const bad of [null, [], {}, [null], [''], [first, first], [last, first], [...six, last],
      [{ ...first, startSec: -1 }], [{ ...first, startSec: 0.5 }], [{ ...first, endSec: 5 }],
      [{ ...first, endSec: 10.1 }], [{ ...first, endSec: 99 }], [{ ...first, intensity: 1.01 }],
      [{ ...first, intensity: -0.01 }], [{ ...first, intensity: '1' }], [{ ...first, intensity: NaN }],
      [{ ...first, intensity: Infinity }], [{ ...first, note: 'extra' }]]) {
      expect(validSavedHeatmap(bad, 90)).toBe(false);
    }
    for (const d of [NaN, Infinity, -1, 0, 7, 2147483648]) expect(validSavedHeatmap([first], d)).toBe(false);
  });

  it('keeps earlier measurements on reanalysis of the same cut, including queue results', () => {
    const old = entry([first, last]);
    const next = entry(undefined, 79);
    retainViewerData(next, old);
    expect(next.heatmapPeaks).toEqual([first, { ...last, endSec: 79 }]);
    expect(old.heatmapPeaks?.[1]?.endSec).toBe(80);
    const recut = entry(undefined, 42);
    retainViewerData(recut, old);
    expect(recut.heatmapPeaks).toBeUndefined();
    const latest = entry([first]);
    retainViewerData(latest, old);
    expect(latest.heatmapPeaks).toEqual([first]);
  });
});
