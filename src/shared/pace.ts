import type { SponsorSegment, TranscriptCue } from './types';
import { stripSponsorSegmentsFromTranscript } from './sponsorblock';

export interface PaceEstimate {
  wpm: number;
  wordCount: number;
  spokenMinutes: number;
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
  maxAutoRate = 2.25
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
    // Cap individual cue gap at 12s so long silent pauses don't artificially tank WPM
    const effectiveDur =
      nextStart !== undefined
        ? Math.min(12, Math.max(0.4, Math.min(rawDur, Math.max(rawDur, nextStart - cue.startSec))))
        : Math.min(12, Math.max(0.4, rawDur));
    activeDurationSec += effectiveDur;
  }

  if (wordCount < 25 || activeDurationSec < 15) return null;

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
    label,
    recommendedRate,
    targetWpm: safeTarget,
  };
}
