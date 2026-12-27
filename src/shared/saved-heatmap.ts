import type { HeatmapPeak } from './types';

const LIMIT = 6;

/** Account data must already have been projected. Never accept images, links or provider output. */
export function validSavedHeatmap(rows: unknown, durationSec: number): rows is HeatmapPeak[] {
  if (!Number.isFinite(durationSec) || durationSec < 1 || durationSec > 2147483647 ||
      !Array.isArray(rows) || !rows.length || rows.length > LIMIT) return false;
  let previous = -1;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 3 ||
        !Number.isSafeInteger(row.startSec) || row.startSec <= previous ||
        !Number.isSafeInteger(row.endSec) || row.endSec <= row.startSec || row.endSec > durationSec ||
        !Number.isFinite(row.intensity) || row.intensity < 0 || row.intensity > 1) return false;
    previous = row.startSec;
  }
  return true;
}

/**
 * Project only the measured intervals. A final bucket from the YouTube payload
 * can extend beyond the video. An absent heatmap must never prevent a save.
 */
export function savedHeatmap(rows: readonly HeatmapPeak[] | undefined, durationSec: number): HeatmapPeak[] | undefined {
  if (!Array.isArray(rows) || !rows.length || rows.length > LIMIT || !Number.isFinite(durationSec)) return;
  const peaks: HeatmapPeak[] = [];
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.startSec) || row.startSec < 0 ||
        !Number.isFinite(row.endSec) || row.endSec <= row.startSec) return;
    const endSec = Math.floor(Math.min(durationSec, row.endSec));
    if (row.startSec >= endSec) continue;
    peaks.push({ startSec: row.startSec, endSec, intensity: row.intensity });
  }
  return validSavedHeatmap(peaks, durationSec) ? peaks : undefined;
}
