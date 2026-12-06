import type { Chapter, HeatmapPeak, SponsorSegment, TranscriptCue } from './types';
import { formatTimestamp } from './chapters';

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
  minIntensity = 0.6,
  expectedVideoId?: string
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
    if (
      expectedVideoId &&
      typeof entity?.externalVideoId === 'string' &&
      entity.externalVideoId !== expectedVideoId
    ) {
      continue;
    }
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

/**
 * Fallback parser for YouTube's rendered `<path class="ytp-heat-map-path" d="...">` SVG curve.
 * In YouTube's player, viewBox is typically `0 0 1000 100` where y=100 is baseline (0%)
 * and y=0 is peak replay intensity (100%).
 */
export function extractMostReplayedPeaksFromSvgPath(
  dAttr: string | null | undefined,
  durationSec: number,
  maxPeaks = 6,
  minIntensity = 0.55
): HeatmapPeak[] {
  if (!dAttr || durationSec <= 10) return [];

  // Extract numeric coordinate pairs from M/L/C commands
  const nums = dAttr.match(/-?\d+(?:\.\d+)?/g)?.map(Number).filter(Number.isFinite) ?? [];
  if (nums.length < 8) return [];

  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    points.push({ x: nums[i]!, y: nums[i + 1]! });
  }

  let maxX = 0;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const ySpan = maxY - minY;
  if (maxX <= 0 || ySpan < 5) return [];

  // Bucket into ~100 evenly spaced time slices along X
  const bucketCount = 100;
  const bucketIntensity = new Array<number>(bucketCount).fill(0);
  for (const p of points) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((p.x / maxX) * bucketCount)));
    const intensity = Math.min(1, Math.max(0, (maxY - p.y) / ySpan));
    if (intensity > bucketIntensity[idx]!) {
      bucketIntensity[idx] = intensity;
    }
  }

  const sliceSec = Math.max(5, Math.round(durationSec / bucketCount));
  const localMaxima: RawMarker[] = [];
  for (let i = 1; i < bucketCount - 1; i++) {
    const cur = bucketIntensity[i]!;
    if (cur < minIntensity) continue;
    if (cur >= bucketIntensity[i - 1]! && cur >= bucketIntensity[i + 1]!) {
      const startSec = Math.max(0, Math.round((i / bucketCount) * durationSec));
      localMaxima.push({
        startSec,
        endSec: Math.min(durationSec, startSec + sliceSec),
        intensity: cur,
      });
    }
  }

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

// ---------------------------------------------------------------------------
// Most Replayed intelligence (quotes, Focus 1.0x on peaks, Peak Reel,
// suggestion-only unreported sponsor hints, and AI prompt formatting)
// ---------------------------------------------------------------------------

export interface AnnotatedHeatmapPeak {
  peak: HeatmapPeak;
  durationSec: number;
  pct: number;
  chapterTitle?: string;
  quote: string;
}

/**
 * #1: Pair each Most Replayed peak with its overlapping chapter and spoken transcript snippet
 * (zero AI cost).
 */
export function annotateHeatmapPeaks(
  peaks: readonly HeatmapPeak[],
  transcript: readonly TranscriptCue[],
  chapters: readonly Chapter[] = [],
  maxQuoteChars = 115
): AnnotatedHeatmapPeak[] {
  return peaks.map((peak) => {
    const durationSec = Math.max(2, Math.round(peak.endSec - peak.startSec));
    const pct = Math.round(peak.intensity * 100);
    const midSec = peak.startSec + durationSec / 2;
    const chapter = chapters.find((ch) => midSec >= ch.startTime && midSec < ch.endTime);

    const winStart = Math.max(0, peak.startSec - 4);
    const winEnd = peak.endSec + 2;
    const rawQuote = transcript
      .filter((c, idx) => {
        const nextStart = transcript[idx + 1]?.startSec;
        const cueEnd =
          c.durationSec && c.durationSec > 0
            ? c.startSec + c.durationSec
            : nextStart !== undefined
              ? nextStart
              : c.startSec + 6;
        return cueEnd > winStart && c.startSec < winEnd;
      })
      .map((c) => c.text.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    const quote =
      rawQuote.length > maxQuoteChars
        ? `${rawQuote.slice(0, maxQuoteChars - 1).trimEnd()}…`
        : rawQuote;

    return {
      peak,
      durationSec,
      pct,
      chapterTitle: chapter?.title,
      quote,
    };
  });
}

/**
 * #2: Crowd-driven Focus Slow-Down state machine for high-intensity Most Replayed peaks.
 * Only slows down (never speeds up) and respects viewer overrides inside a peak.
 */
export const PEAK_FOCUS_MIN_INTENSITY = 0.75;
export const PEAK_FOCUS_LEAD_SEC = 2;

export interface PeakFocusState {
  activePeakStartSec: number | null;
  viewerOverrideInPeak: boolean;
}

export function createPeakFocusState(): PeakFocusState {
  return { activePeakStartSec: null, viewerOverrideInPeak: false };
}

export interface PeakFocusTickInput {
  enabled: boolean;
  timeSec: number;
  currentRate: number;
  userBaseRate: number;
  focusRate: number;
  peaks: readonly HeatmapPeak[];
  /** True while a Watch Plan focus span already controls speed. */
  planFocusActive: boolean;
  minIntensity?: number;
}

export interface PeakFocusTickOutput {
  state: PeakFocusState;
  setRate: number | null;
}

const PEAK_RATE_EPS = 0.01;

export function stepPeakFocus(
  state: PeakFocusState,
  input: PeakFocusTickInput
): PeakFocusTickOutput {
  const next: PeakFocusState = { ...state };
  const minIntensity = input.minIntensity ?? PEAK_FOCUS_MIN_INTENSITY;
  const sameRate = (a: number, b: number) => Math.abs(a - b) < PEAK_RATE_EPS;

  if (!input.enabled || input.planFocusActive || input.peaks.length === 0) {
    if (next.activePeakStartSec !== null) {
      const shouldRestore = !input.planFocusActive && !next.viewerOverrideInPeak && !sameRate(input.currentRate, input.userBaseRate);
      next.activePeakStartSec = null;
      next.viewerOverrideInPeak = false;
      return { state: next, setRate: shouldRestore ? input.userBaseRate : null };
    }
    return { state: next, setRate: null };
  }

  const activePeak = input.peaks.find(
    (p) =>
      p.intensity >= minIntensity &&
      input.timeSec >= Math.max(0, p.startSec - PEAK_FOCUS_LEAD_SEC) &&
      input.timeSec < p.endSec - 0.25
  );

  if (activePeak) {
    if (next.activePeakStartSec !== activePeak.startSec) {
      next.activePeakStartSec = activePeak.startSec;
      next.viewerOverrideInPeak = false;
      const safeFocus = Number.isFinite(input.focusRate) && input.focusRate > 0 ? input.focusRate : 1;
      const safeBase = Number.isFinite(input.userBaseRate) && input.userBaseRate > 0 ? input.userBaseRate : 1;
      const target = Math.min(safeFocus, safeBase);
      if (!sameRate(input.currentRate, target)) {
        return { state: next, setRate: target };
      }
    }
    return { state: next, setRate: null };
  }

  if (next.activePeakStartSec !== null) {
    const shouldRestore = !next.viewerOverrideInPeak && !sameRate(input.currentRate, input.userBaseRate);
    next.activePeakStartSec = null;
    next.viewerOverrideInPeak = false;
    return { state: next, setRate: shouldRestore ? input.userBaseRate : null };
  }

  return { state: next, setRate: null };
}

/**
 * #3: "Play Peaks" highlight reel state machine.
 * Chains through Most Replayed peaks chronologically with a 2s lead-in and 1s tail.
 */
export const PEAK_REEL_LEAD_SEC = 2;
export const PEAK_REEL_TAIL_SEC = 1;

export interface PeakReelState {
  active: boolean;
  index: number;
  peaks: HeatmapPeak[];
}

export function createPeakReelState(): PeakReelState {
  return { active: false, index: 0, peaks: [] };
}

export function peakReelSeekTarget(peak: HeatmapPeak): number {
  return Math.max(0, peak.startSec - PEAK_REEL_LEAD_SEC);
}

export function peakReelDurationSec(peaks: readonly HeatmapPeak[]): number {
  return peaks.reduce(
    (sum, p) => sum + Math.max(2, Math.round(p.endSec - p.startSec)) + PEAK_REEL_LEAD_SEC + PEAK_REEL_TAIL_SEC,
    0
  );
}

export function startPeakReelState(
  peaks: readonly HeatmapPeak[],
  startIndex = 0
): { state: PeakReelState; seekSec: number | null } {
  const sorted = [...peaks].sort((a, b) => a.startSec - b.startSec);
  if (sorted.length === 0) return { state: createPeakReelState(), seekSec: null };
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(startIndex)));
  return {
    state: { active: true, index: idx, peaks: sorted },
    seekSec: peakReelSeekTarget(sorted[idx]!),
  };
}

export function advancePeakReelState(
  state: PeakReelState
): { state: PeakReelState; seekSec: number | null; finished: boolean } {
  if (!state.active || state.peaks.length === 0) {
    return { state: createPeakReelState(), seekSec: null, finished: true };
  }
  const nextIdx = state.index + 1;
  if (nextIdx >= state.peaks.length) {
    return { state: createPeakReelState(), seekSec: null, finished: true };
  }
  return {
    state: { ...state, index: nextIdx },
    seekSec: peakReelSeekTarget(state.peaks[nextIdx]!),
    finished: false,
  };
}

export function stepPeakReel(
  state: PeakReelState,
  currentTimeSec: number
): { state: PeakReelState; seekSec: number | null; finished: boolean } {
  if (!state.active || state.peaks.length === 0) {
    return { state, seekSec: null, finished: false };
  }
  const cur = state.peaks[state.index];
  if (!cur) return { state: createPeakReelState(), seekSec: null, finished: true };
  if (currentTimeSec >= cur.endSec + PEAK_REEL_TAIL_SEC) {
    return advancePeakReelState(state);
  }
  return { state, seekSec: null, finished: false };
}

/**
 * #4: Unreported Sponsor-End Detector (strictly suggestion-only — never auto-skips).
 * When SponsorBlock misses an ad read, viewers scrub forward to where content resumes, creating
 * a sharp Most Replayed peak right after promo language.
 */
const SPONSOR_PHRASE_RE =
  /\b(today'?s sponsor|sponsored by|brought to you by|thanks to .{2,30} for sponsoring|use (?:my |the )?(?:promo |discount )?code|link in (?:the )?description|\d+\s*%\s*off|percent off|free trial|nordvpn|surfshark|expressvpn|squarespace|brilliant\.org|betterhelp|incogni|ground news|aura\.com|factor meals|athletic greens|ag1|audible\.com)\b/i;

const SELFPROMO_PHRASE_RE =
  /\b(check out my (?:website|course|newsletter|channel)|patreon\.com|join my (?:patreon|discord|newsletter)|sign up for my newsletter|go to [a-z0-9-]+\.(?:com|io|ai))\b/i;

export function detectHeatmapSponsorHints(
  peaks: readonly HeatmapPeak[],
  transcript: readonly TranscriptCue[],
  existingSponsors: readonly SponsorSegment[],
  durationSec = 0
): SponsorSegment[] {
  if (peaks.length === 0 || transcript.length === 0) return [];

  const hints: SponsorSegment[] = [];
  const sortedPeaks = [...peaks].sort((a, b) => a.startSec - b.startSec);

  for (const peak of sortedPeaks) {
    if (peak.intensity < 0.65 || peak.startSec < 25) continue;

    // Look 12s..85s immediately before the crowd spike
    const winStart = Math.max(0, peak.startSec - 85);
    const winEnd = peak.startSec;

    // Skip if SponsorBlock or AI already covers a substantial chunk of this pre-peak window
    const alreadyCovered = existingSponsors.some(
      (s) =>
        s.actionType !== 'chapter' &&
        s.actionType !== 'poi' &&
        Math.min(s.endTime, winEnd) - Math.max(s.startTime, winStart) >= 8
    );
    if (alreadyCovered) continue;

    const preCues = transcript.filter((c) => c.startSec >= winStart && c.startSec < winEnd - 2);
    if (preCues.length === 0) continue;

    let firstMatchStart: number | null = null;
    let category: 'sponsor' | 'selfpromo' = 'sponsor';
    let matchCount = 0;

    for (const cue of preCues) {
      const txt = cue.text || '';
      const isSponsor = SPONSOR_PHRASE_RE.test(txt);
      const isSelf = !isSponsor && SELFPROMO_PHRASE_RE.test(txt);
      if (isSponsor || isSelf) {
        if (firstMatchStart === null) {
          firstMatchStart = cue.startSec;
          category = isSponsor ? 'sponsor' : 'selfpromo';
        }
        matchCount += 1;
      }
    }

    if (firstMatchStart === null) continue;
    // Also check joined window text in case a phrase spans two cues
    const startTime = Math.max(0, Math.round(firstMatchStart));
    const endTime = durationSec > 0 ? Math.min(durationSec, Math.round(peak.startSec)) : Math.round(peak.startSec);
    const spanSec = endTime - startTime;
    if (spanSec < 8 || spanSec > 95) continue;

    // Avoid overlapping an already-emitted heatmap hint
    if (hints.some((h) => Math.min(h.endTime, endTime) - Math.max(h.startTime, startTime) > 0)) continue;

    const pct = Math.round(peak.intensity * 100);
    hints.push({
      uuid: `hm-${category}-${startTime}-${endTime}`,
      category,
      actionType: 'skip', // Always enforced as suggestion-only ('show') in playback tick!
      startTime,
      endTime,
      source: 'heatmap',
      description:
        category === 'sponsor'
          ? `Possible promo before ${pct}% crowd peak (${matchCount} cue${matchCount === 1 ? '' : 's'})`
          : `Possible self-promo before ${pct}% crowd peak`,
    });
  }

  return hints;
}

/**
 * #5a: Compact prompt block describing Most Replayed moments for AI analysis & Watch Planner.
 */
export function formatHeatmapForPrompt(
  peaks: readonly HeatmapPeak[] | undefined,
  transcript: readonly TranscriptCue[]
): string {
  if (!peaks || peaks.length === 0) return '';
  const annotated = annotateHeatmapPeaks(peaks.slice(0, 6), transcript, [], 95);
  return annotated
    .map((a) => {
      const range = `${formatTimestamp(a.peak.startSec)}–${formatTimestamp(a.peak.endSec)}`;
      return `- [${range}] ${a.pct}% replayed${a.quote ? `: "${a.quote}"` : ''}`;
    })
    .join('\n');
}
