import type { HeatmapPeak } from './types';

interface RawMarker {
  startSec: number;
  endSec: number;
  intensity: number;
}

function pushMarker(markers: RawMarker[], startMsVal: unknown, durMsVal: unknown, scoreVal: unknown) {
  const startMs = Number(startMsVal);
  const durMs = Number(durMsVal);
  const score = Number(scoreVal);
  if (Number.isFinite(startMs) && Number.isFinite(score) && score >= 0) {
    const startSec = Math.max(0, Math.round(startMs / 1000));
    const durSec = Number.isFinite(durMs) && durMs > 0 ? Math.round(durMs / 1000) : 10;
    markers.push({
      startSec,
      endSec: startSec + Math.max(2, durSec),
      intensity: Math.min(1, Math.max(0, score)),
    });
  }
}

/**
 * Extract YouTube's "Most Replayed" heatmap local peaks from `ytInitialData` / `flexy.data`.
 * Supports both YouTube's newer `frameworkUpdates.entityBatchUpdate.mutations`
 * (`macroMarkersListEntity` with `MARKER_TYPE_HEATMAP`) and legacy `heatMarkerRenderer` trees.
 */
export function extractMostReplayedPeaks(
  root: unknown,
  maxPeaks = 6,
  minIntensity = 0.6
): HeatmapPeak[] {
  if (!root || typeof root !== 'object') return [];

  const markers: RawMarker[] = [];
  const rootRec = root as Record<string, unknown>;

  // Fast path 1: YouTube 2024-2026 frameworkUpdates.entityBatchUpdate.mutations
  const fw = rootRec.frameworkUpdates as Record<string, unknown> | undefined;
  const ebu = fw?.entityBatchUpdate as Record<string, unknown> | undefined;
  const mutations = Array.isArray(ebu?.mutations) ? ebu.mutations : [];
  for (const mut of mutations) {
    const payload = (mut as Record<string, unknown>)?.payload as Record<string, unknown> | undefined;
    const entity = payload?.macroMarkersListEntity as Record<string, unknown> | undefined;
    const list = entity?.markersList as Record<string, unknown> | undefined;
    if (list?.markerType === 'MARKER_TYPE_HEATMAP' && Array.isArray(list.markers)) {
      for (const m of list.markers) {
        const mr = m as Record<string, unknown>;
        pushMarker(markers, mr.startMillis, mr.durationMillis, mr.intensityScoreNormalized);
      }
    }
  }

  // Fast path 2: Direct playerOverlays -> decoratedPlayerBarRenderer -> HEATSEEKER
  if (markers.length === 0) {
    const po = rootRec.playerOverlays as Record<string, unknown> | undefined;
    const por = po?.playerOverlayRenderer as Record<string, unknown> | undefined;
    const dpbrOuter = por?.decoratedPlayerBarRenderer as Record<string, unknown> | undefined;
    const dpbr = (dpbrOuter?.decoratedPlayerBarRenderer ?? dpbrOuter) as Record<string, unknown> | undefined;
    const bar = dpbr?.playerBar as Record<string, unknown> | undefined;
    const mm = bar?.multiMarkersPlayerBarRenderer as Record<string, unknown> | undefined;
    const mapList = Array.isArray(mm?.markersMap) ? mm.markersMap : [];
    for (const entry of mapList) {
      const rec = entry as Record<string, unknown>;
      if (rec.key === 'HEATSEEKER') {
        const val = rec.value as Record<string, unknown> | undefined;
        const hm = (val?.heatmap as Record<string, unknown> | undefined)?.heatmapRenderer as
          | Record<string, unknown>
          | undefined;
        const list = Array.isArray(hm?.heatMarkers) ? hm.heatMarkers : [];
        for (const item of list) {
          const r = (item as Record<string, unknown>)?.heatMarkerRenderer as
            | Record<string, unknown>
            | undefined;
          if (r) {
            pushMarker(
              markers,
              r.timeRangeStartMillis,
              r.markerDurationMillis,
              r.heatMarkerIntensityScoreNormalized
            );
          }
        }
      }
    }
  }

  // Fallback walk (for older or alternate YouTube shapes)
  if (markers.length === 0) {
    const visited = new Set<unknown>();
    const stack: unknown[] = [root];
    let steps = 0;

    while (stack.length > 0 && steps < 30000) {
      steps += 1;
      const node = stack.pop();
      if (!node || typeof node !== 'object' || visited.has(node)) continue;
      visited.add(node);

      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }

      const rec = node as Record<string, unknown>;
      if (rec.markerType === 'MARKER_TYPE_HEATMAP' && Array.isArray(rec.markers)) {
        for (const m of rec.markers) {
          const mr = m as Record<string, unknown>;
          pushMarker(markers, mr.startMillis, mr.durationMillis, mr.intensityScoreNormalized);
        }
        continue;
      }

      const hm = rec.heatMarkerRenderer as Record<string, unknown> | undefined;
      if (hm && typeof hm === 'object') {
        pushMarker(
          markers,
          hm.timeRangeStartMillis,
          hm.markerDurationMillis,
          hm.heatMarkerIntensityScoreNormalized
        );
        continue;
      }

      for (const val of Object.values(rec)) {
        if (val && typeof val === 'object') stack.push(val);
      }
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
