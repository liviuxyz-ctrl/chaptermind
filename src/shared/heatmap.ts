import type { HeatmapPeak } from './types';

interface RawMarker {
  startSec: number;
  endSec: number;
  intensity: number;
}

/**
 * Extract YouTube's "Most Replayed" heatmap local peaks from `ytInitialData` / `flexy.data`.
 * Returns up to `maxPeaks` non-overlapping peaks sorted chronologically.
 */
export function extractMostReplayedPeaks(
  root: unknown,
  maxPeaks = 6,
  minIntensity = 0.6
): HeatmapPeak[] {
  if (!root || typeof root !== 'object') return [];

  const markers: RawMarker[] = [];
  const visited = new Set<unknown>();
  const stack: unknown[] = [root];
  let steps = 0;

  while (stack.length > 0 && steps < 8000) {
    steps += 1;
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }

    const rec = node as Record<string, unknown>;
    const hm = rec.heatMarkerRenderer as Record<string, unknown> | undefined;
    if (hm && typeof hm === 'object') {
      const startMs = Number(hm.timeRangeStartMillis);
      const durMs = Number(hm.markerDurationMillis);
      const score = Number(hm.heatMarkerIntensityScoreNormalized);
      if (Number.isFinite(startMs) && Number.isFinite(score) && score >= 0) {
        const startSec = Math.max(0, Math.round(startMs / 1000));
        const durSec = Number.isFinite(durMs) && durMs > 0 ? Math.round(durMs / 1000) : 10;
        markers.push({
          startSec,
          endSec: startSec + Math.max(2, durSec),
          intensity: Math.min(1, Math.max(0, score)),
        });
      }
      continue;
    }

    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') stack.push(val);
    }
  }

  if (markers.length === 0) return [];
  markers.sort((a, b) => a.startSec - b.startSec);

  // Pick local maxima above minIntensity
  const localMaxima: RawMarker[] = [];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    if (cur.intensity < minIntensity) continue;
    const prev = markers[i - 1];
    const next = markers[i + 1];
    const gePrev = !prev || cur.intensity >= prev.intensity;
    const geNext = !next || cur.intensity >= next.intensity;
    if (gePrev && geNext) {
      localMaxima.push(cur);
    }
  }

  // Greedy non-maximum suppression within 25s so adjacent buckets collapse to 1 peak
  const byIntensity = [...localMaxima].sort((a, b) => b.intensity - a.intensity);
  const picked: HeatmapPeak[] = [];
  for (const cand of byIntensity) {
    if (picked.length >= maxPeaks) break;
    if (picked.some((p) => Math.abs(p.startSec - cand.startSec) < 25)) continue;
    picked.push({
      startSec: cand.startSec,
      endSec: cand.endSec,
      intensity: Number(cand.intensity.toFixed(2)),
    });
  }

  return picked.sort((a, b) => a.startSec - b.startSec);
}
