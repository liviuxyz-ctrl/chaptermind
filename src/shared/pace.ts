import type { Chapter, SponsorSegment, TranscriptCue } from './types';
import { stripSponsorSegmentsFromTranscript } from './sponsorblock';

export interface SilentGap {
  startSec: number;
  endSec: number;
  durationSec: number;
  kind: 'pause' | 'non_speech' | 'intro' | 'outro';
}

export interface PaceEstimate {
  wpm: number;
  wordCount: number;
  spokenMinutes: number;
  spokenSec: number;
  silentSec: number;
  totalSec: number;
  speechEfficiencyPct: number;
  silentGaps: SilentGap[];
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
  const rawGaps: SilentGap[] = [];
  let firstSpokenStart: number | null = null;
  let lastSpokenEnd = 0;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const nextStart = cues[i + 1]?.startSec;
    const rawDur =
      cue.durationSec && cue.durationSec > 0
        ? cue.durationSec
        : nextStart !== undefined
          ? Math.max(0.5, nextStart - cue.startSec)
          : 2.5;
    const gapToNext = nextStart !== undefined ? Math.max(0.4, nextStart - cue.startSec) : rawDur;

    const words = cue.text
      .replace(/\[[^\]]*\]/g, ' ') // ignore [Music], [Applause]
      .trim()
      .split(/\s+/)
      .filter((w) => /[a-z0-9]/i.test(w));

    if (words.length === 0) {
      const nonSpeechDur = Math.min(rawDur, gapToNext);
      if (nonSpeechDur >= 2.0) {
        rawGaps.push({
          startSec: Math.round(cue.startSec),
          endSec: Math.round(cue.startSec + nonSpeechDur),
          durationSec: Math.round(nonSpeechDur),
          kind: 'non_speech',
        });
      }
      continue;
    }

    if (firstSpokenStart === null) {
      firstSpokenStart = cue.startSec;
      if (cue.startSec >= 3.0) {
        rawGaps.push({
          startSec: 0,
          endSec: Math.round(cue.startSec),
          durationSec: Math.round(cue.startSec),
          kind: 'intro',
        });
      }
    }

    wordCount += words.length;

    const effectiveDur = Math.min(12, Math.max(0.4, Math.min(rawDur, gapToNext)));
    activeDurationSec += effectiveDur;

    // YouTube auto-captions often stretch a short 3-word cue across a 7s pause.
    // Use a realistic spoken duration cap when surfacing silent pauses.
    const maxRealisticSpoken = Math.max(1.2, words.length * 0.65);
    const spokenEnd = cue.startSec + Math.min(effectiveDur, maxRealisticSpoken);
    lastSpokenEnd = Math.max(lastSpokenEnd, spokenEnd);

    if (nextStart !== undefined && nextStart - spokenEnd >= 3.0) {
      rawGaps.push({
        startSec: Math.round(spokenEnd),
        endSec: Math.round(nextStart),
        durationSec: Math.round(nextStart - spokenEnd),
        kind: 'pause',
      });
    }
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
  if (totalSec - lastSpokenEnd >= 3.0) {
    rawGaps.push({
      startSec: Math.round(lastSpokenEnd),
      endSec: totalSec,
      durationSec: Math.round(totalSec - lastSpokenEnd),
      kind: 'outro',
    });
  }

  // Merge adjacent gaps within 1.5s
  const silentGaps: SilentGap[] = [];
  for (const g of rawGaps.sort((a, b) => a.startSec - b.startSec)) {
    const prev = silentGaps[silentGaps.length - 1];
    if (prev && g.startSec <= prev.endSec + 1.5) {
      prev.endSec = Math.max(prev.endSec, g.endSec);
      prev.durationSec = Math.max(1, prev.endSec - prev.startSec);
    } else if (g.durationSec >= 2) {
      silentGaps.push({ ...g });
    }
  }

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
    silentGaps,
    label,
    recommendedRate,
    targetWpm: safeTarget,
  };
}

/**
 * Estimate speaker WPM in a local sliding window around `currentTimeSec`
 * (default: 20s behind + 40s ahead = 60s reference window) so playback speed
 * adapts smoothly per section without over-reacting to single quick sentences.
 */
export function estimateLocalPace(
  transcript: TranscriptCue[],
  sponsorSegments: SponsorSegment[] = [],
  currentTimeSec = 0,
  targetWpm = DEFAULT_TARGET_WPM,
  maxAutoRate = 2.25,
  windowBehindSec = 20,
  windowAheadSec = 40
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
        silentGaps: [],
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

/**
 * Estimate speaker pace specifically for the active chapter at `currentTimeSec`,
 * falling back to whole-video pace if no chapter covers that timestamp or the
 * chapter has too few words.
 */
export function estimateChapterPace(
  transcript: TranscriptCue[],
  sponsorSegments: SponsorSegment[] = [],
  chapters: Chapter[] = [],
  currentTimeSec = 0,
  targetWpm = DEFAULT_TARGET_WPM,
  maxAutoRate = 2.25
): (PaceEstimate & { chapterTitle?: string }) | null {
  if (!transcript || transcript.length < 3) return null;

  const { cleanedCues } =
    sponsorSegments.length > 0
      ? stripSponsorSegmentsFromTranscript(transcript, sponsorSegments)
      : { cleanedCues: transcript };
  const cues = cleanedCues.length >= 3 ? cleanedCues : transcript;

  const activeChapter = chapters.find(
    (ch) => currentTimeSec >= ch.startTime && currentTimeSec < ch.endTime
  );
  if (activeChapter) {
    const chCues = cues.filter(
      (c) => c.startSec >= activeChapter.startTime - 1 && c.startSec < activeChapter.endTime
    );
    if (chCues.length >= 3) {
      const chDuration = Math.max(15, activeChapter.endTime - activeChapter.startTime);
      const chEst = estimateSpeakerPace(chCues, [], targetWpm, maxAutoRate, chDuration);
      if (chEst) {
        return { ...chEst, chapterTitle: activeChapter.title };
      }
    }
  }

  return estimateSpeakerPace(cues, [], targetWpm, maxAutoRate);
}
