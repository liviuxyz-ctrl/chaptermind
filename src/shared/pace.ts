import type { SponsorSegment, TranscriptCue } from './types';
import { stripSponsorSegmentsFromTranscript } from './sponsorblock';

export interface PaceEstimate {
  wpm: number;
  wordCount: number;
  spokenMinutes: number;
  spokenSec: number;
  silentSec: number;
  totalSec: number;
  speechEfficiencyPct: number;
  label: 'Very Slow' | 'Slow' | 'Normal' | 'Fast';
  recommendedRate: number;
  targetWpm: number;
}

export const DEFAULT_TARGET_WPM = 185;
export const MIN_PLAYBACK_RATE = 0.5;
export const MAX_PLAYBACK_RATE = 3.0;

/** Clamp and round playback rate to clean 0.05x steps (e.g. 1.35x, 1.50x). */
export function normalizePlaybackRate(rate: number, min = MIN_PLAYBACK_RATE, max = MAX_PLAYBACK_RATE): number {
  if (!Number.isFinite(rate)) return 1;
  const clamped = Math.min(max, Math.max(min, rate));
  return Math.round(clamped * 20) / 20;
}

/**
 * Estimate speaker WPM from sponsor-stripped transcript cues and calculate the
 * recommended playback speed to hit `targetWpm` (default 185 WPM).
 */
export function estimateSpeakerPace(
  transcript: TranscriptCue[],
  sponsorSegments: SponsorSegment[] = [],
  targetWpm = DEFAULT_TARGET_WPM,
  maxAutoRate = 2.25,
  totalDurationSec?: number
): PaceEstimate | null {
  if (!transcript || transcript.length < 3) return null;

  const { cleanedCues } =
    sponsorSegments.length > 0
      ? stripSponsorSegmentsFromTranscript(transcript, sponsorSegments)
      : { cleanedCues: transcript };

  const cues = cleanedCues.length >= 3 ? cleanedCues : transcript;
  let wordCount = 0;
  let activeDurationSec = 0;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const words = cue.text
      .replace(/\[[^\]]*\]/g, ' ') // ignore [Music], [Applause]
      .trim()
      .split(/\s+/)
      .filter((w) => /[a-z0-9]/i.test(w));
    if (words.length === 0) continue;
    wordCount += words.length;

    const nextStart = cues[i + 1]?.startSec;
    const rawDur =
      cue.durationSec && cue.durationSec > 0
        ? cue.durationSec
        : nextStart !== undefined
          ? Math.max(0.5, nextStart - cue.startSec)
          : 2.5;
    // Cap individual cue duration at 12s so long silent pauses don't count as speaking
    const gapToNext = nextStart !== undefined ? Math.max(0.4, nextStart - cue.startSec) : rawDur;
    const effectiveDur = Math.min(12, Math.max(0.4, Math.min(rawDur, gapToNext)));
    activeDurationSec += effectiveDur;
  }

  if (wordCount < 25 || activeDurationSec < 15) return null;

  const lastCue = cues[cues.length - 1]!;
  const inferredTotal = Math.max(
    activeDurationSec,
    lastCue.startSec + (lastCue.durationSec && lastCue.durationSec > 0 ? lastCue.durationSec : 2.5)
  );
  const totalSec = Math.round(
    totalDurationSec && totalDurationSec > activeDurationSec ? totalDurationSec : inferredTotal
  );
  const spokenSec = Math.round(Math.min(totalSec, activeDurationSec));
  const silentSec = Math.max(0, totalSec - spokenSec);
  const speechEfficiencyPct =
    totalSec > 0 ? Math.min(100, Math.max(0, Math.round((spokenSec / totalSec) * 100))) : 100;

  const spokenMinutes = activeDurationSec / 60;
  const wpm = Math.round(wordCount / spokenMinutes);
  const safeTarget = Math.min(280, Math.max(120, Math.round(targetWpm || DEFAULT_TARGET_WPM)));
  const rawRate = wpm > 0 ? safeTarget / wpm : 1;
  // Never slow down a fast speaker below 1.0x automatically
  const recommendedRate = normalizePlaybackRate(Math.max(1.0, rawRate), 1.0, Math.min(MAX_PLAYBACK_RATE, maxAutoRate));

  const label: PaceEstimate['label'] =
    wpm < 115 ? 'Very Slow' : wpm < 145 ? 'Slow' : wpm < 180 ? 'Normal' : 'Fast';

  return {
    wpm,
    wordCount,
    spokenMinutes: Number(spokenMinutes.toFixed(2)),
    spokenSec,
    silentSec,
    totalSec,
    speechEfficiencyPct,
    label,
    recommendedRate,
    targetWpm: safeTarget,
  };
}

/**
 * Estimate speaker WPM in a local sliding window around `currentTimeSec`
 * (default: 10s behind + 20s ahead) so playback speed can adapt per section
 * without over-speeding fast portions of a slow video.
 */
export function estimateLocalPace(
  transcript: TranscriptCue[],
  sponsorSegments: SponsorSegment[] = [],
  currentTimeSec = 0,
  targetWpm = DEFAULT_TARGET_WPM,
  maxAutoRate = 2.25,
  windowBehindSec = 10,
  windowAheadSec = 20
): PaceEstimate | null {
  if (!transcript || transcript.length < 3) return null;

  const { cleanedCues } =
    sponsorSegments.length > 0
      ? stripSponsorSegmentsFromTranscript(transcript, sponsorSegments)
      : { cleanedCues: transcript };

  const cues = cleanedCues.length >= 3 ? cleanedCues : transcript;
  const winStart = Math.max(0, currentTimeSec - windowBehindSec);
  const winEnd = currentTimeSec + windowAheadSec;

  const windowCues = cues.filter((c) => {
    const cueEnd = c.startSec + (c.durationSec && c.durationSec > 0 ? c.durationSec : 2.5);
    return cueEnd >= winStart && c.startSec <= winEnd;
  });

  if (windowCues.length >= 2) {
    let wordCount = 0;
    let activeDurationSec = 0;
    for (let i = 0; i < windowCues.length; i++) {
      const cue = windowCues[i]!;
      const words = cue.text
        .replace(/\[[^\]]*\]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter((w) => /[a-z0-9]/i.test(w));
      if (words.length === 0) continue;
      wordCount += words.length;

      const nextStart = windowCues[i + 1]?.startSec;
      const rawDur =
        cue.durationSec && cue.durationSec > 0
          ? cue.durationSec
          : nextStart !== undefined
            ? Math.max(0.5, nextStart - cue.startSec)
            : 2.5;
      const effectiveDur =
        nextStart !== undefined
          ? Math.min(10, Math.max(0.4, Math.min(rawDur, Math.max(rawDur, nextStart - cue.startSec))))
          : Math.min(10, Math.max(0.4, rawDur));
      activeDurationSec += effectiveDur;
    }

    if (wordCount >= 12 && activeDurationSec >= 6) {
      const spokenMinutes = activeDurationSec / 60;
      const wpm = Math.round(wordCount / spokenMinutes);
      const safeTarget = Math.min(280, Math.max(120, Math.round(targetWpm || DEFAULT_TARGET_WPM)));
      const rawRate = wpm > 0 ? safeTarget / wpm : 1;
      const recommendedRate = normalizePlaybackRate(
        Math.max(1.0, rawRate),
        1.0,
        Math.min(MAX_PLAYBACK_RATE, maxAutoRate)
      );
      const label: PaceEstimate['label'] =
        wpm < 115 ? 'Very Slow' : wpm < 145 ? 'Slow' : wpm < 180 ? 'Normal' : 'Fast';

      const windowSpanSec = Math.max(activeDurationSec, Math.min(winEnd, winStart + windowBehindSec + windowAheadSec) - winStart);
      const spokenSec = Math.round(Math.min(windowSpanSec, activeDurationSec));
      const silentSec = Math.max(0, Math.round(windowSpanSec) - spokenSec);
      const speechEfficiencyPct =
        windowSpanSec > 0 ? Math.min(100, Math.max(0, Math.round((spokenSec / windowSpanSec) * 100))) : 100;

      return {
        wpm,
        wordCount,
        spokenMinutes: Number(spokenMinutes.toFixed(2)),
        spokenSec,
        silentSec,
        totalSec: Math.round(windowSpanSec),
        speechEfficiencyPct,
        label,
        recommendedRate,
        targetWpm: safeTarget,
      };
    }
  }

  // Fallback to whole-video pace during sparse/silent sections
  return estimateSpeakerPace(cues, [], targetWpm, maxAutoRate);
}

/**
 * Smoothly step current playback rate toward targetRate with a deadband
 * so dynamic speed changes feel natural instead of jittering.
 */
export function stepDynamicPlaybackRate(
  currentRate: number,
  targetRate: number,
  maxStep = 0.1,
  deadband = 0.08
): number {
  const cur = normalizePlaybackRate(currentRate);
  const tgt = normalizePlaybackRate(targetRate, 1.0, MAX_PLAYBACK_RATE);
  const diff = tgt - cur;
  if (Math.abs(diff) < deadband) return cur;
  const delta = Math.sign(diff) * Math.min(Math.abs(diff), maxStep);
  return normalizePlaybackRate(cur + delta, 1.0, MAX_PLAYBACK_RATE);
}
