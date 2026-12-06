import type { TranscriptCue } from './types';
import { formatTimestamp } from './chapters';

interface Json3Seg {
  utf8?: string;
}

interface Json3Event {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: Json3Seg[];
}

interface Json3Payload {
  events?: Json3Event[];
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function parseJson3Transcript(data: unknown): TranscriptCue[] {
  const payload = data as Json3Payload | null;
  if (!payload || !Array.isArray(payload.events)) {
    return [];
  }

  const cues: TranscriptCue[] = [];
  for (const ev of payload.events) {
    if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;
    const rawText = ev.segs.map((s) => s.utf8 ?? '').join('');
    const text = decodeHtmlEntities(rawText).replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const startSec = Math.max(0, (ev.tStartMs ?? 0) / 1000);
    const durationSec = Math.max(0, (ev.dDurationMs ?? 2000) / 1000);
    cues.push({ startSec, durationSec, text });
  }

  return cues;
}

export function parseXmlTranscript(xml: string): TranscriptCue[] {
  if (!xml || typeof xml !== 'string') return [];

  const cues: TranscriptCue[] = [];
  // Handles both <text start="1.23" dur="2.34">...</text> and <p t="1230" d="2340">...</p>
  const textTagRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let match: RegExpExecArray | null;

  while ((match = textTagRegex.exec(xml)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const startMatch = attrs.match(/\bstart="([^"]+)"/i);
    const durMatch = attrs.match(/\bdur="([^"]+)"/i);

    const startSec = startMatch ? Math.max(0, parseFloat(startMatch[1] ?? '0')) : 0;
    const durationSec = durMatch ? Math.max(0, parseFloat(durMatch[1] ?? '2')) : 2;
    const stripped = inner.replace(/<[^>]+>/g, ' ');
    const text = decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim();
    if (text) {
      cues.push({ startSec, durationSec, text });
    }
  }

  if (cues.length > 0) return cues;

  // Fallback for timedtext format=srv3 (<p t="ms" d="ms"><s>...</s></p>)
  const pTagRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  while ((match = pTagRegex.exec(xml)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const tMatch = attrs.match(/\bt="(\d+)"/i);
    const dMatch = attrs.match(/\bd="(\d+)"/i);
    if (!tMatch) continue;

    const startSec = Math.max(0, Number(tMatch[1]) / 1000);
    const durationSec = dMatch ? Math.max(0, Number(dMatch[1]) / 1000) : 2;
    const stripped = inner.replace(/<[^>]+>/g, '');
    const text = decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim();
    if (text) {
      cues.push({ startSec, durationSec, text });
    }
  }

  return cues;
}

export function mergeTranscriptCues(cues: TranscriptCue[], maxBlockSec = 18): TranscriptCue[] {
  if (cues.length === 0) return [];

  const sorted = [...cues].sort((a, b) => a.startSec - b.startSec);
  const merged: TranscriptCue[] = [];

  let current: TranscriptCue | null = null;

  for (const cue of sorted) {
    if (!cue.text.trim()) continue;
    if (!current) {
      current = { ...cue };
      continue;
    }

    // Avoid duplicating exact overlapping auto-caption fragments
    if (current.text.endsWith(cue.text) && cue.startSec - current.startSec < 4) {
      continue;
    }

    const span = cue.startSec + cue.durationSec - current.startSec;
    const gap = cue.startSec - (current.startSec + current.durationSec);
    const endsSentence = /[.!?]$/.test(current.text);

    if (span <= maxBlockSec && gap < 3.5 && (!endsSentence || span < 8)) {
      current.text = `${current.text} ${cue.text}`.replace(/\s+/g, ' ').trim();
      current.durationSec = Math.max(
        current.durationSec,
        cue.startSec + cue.durationSec - current.startSec
      );
    } else {
      merged.push(current);
      current = { ...cue };
    }
  }

  if (current) {
    merged.push(current);
  }

  return merged;
}

export function formatTranscriptForPrompt(
  cues: TranscriptCue[],
  maxChars = 48000
): { text: string; truncated: boolean } {
  if (cues.length === 0) {
    return { text: '', truncated: false };
  }

  const merged = mergeTranscriptCues(cues, 20);
  const lines = merged.map((cue) => `[${formatTimestamp(cue.startSec)}] ${cue.text}`);
  const full = lines.join('\n');

  if (full.length <= maxChars) {
    return { text: full, truncated: false };
  }

  // Evenly sample lines across the entire video so long videos don't lose the ending
  const targetLines = Math.max(40, Math.floor((lines.length * maxChars) / full.length));
  const step = lines.length / targetLines;
  const sampled: string[] = [];
  let charCount = 0;

  for (let i = 0; i < targetLines; i++) {
    const idx = Math.min(lines.length - 1, Math.floor(i * step));
    const line = lines[idx];
    if (!line) continue;
    if (charCount + line.length + 1 > maxChars) break;
    sampled.push(line);
    charCount += line.length + 1;
  }

  return {
    text: sampled.join('\n'),
    truncated: true,
  };
}

/**
 * Computes a lightweight deterministic fingerprint from a transcript's length and edge cues
 * so stale YouTube transcript DOM from a previous SPA video is never reused for the next video.
 */
export function computeTranscriptFingerprint(cues: TranscriptCue[]): string {
  if (!Array.isArray(cues) || cues.length === 0) return '';
  const sampleIndices = [0, 1, 2, cues.length - 1];
  const seenIdx = new Set<number>();
  const parts: string[] = [String(cues.length)];
  for (const rawIdx of sampleIndices) {
    const idx = Math.max(0, Math.min(cues.length - 1, rawIdx));
    if (seenIdx.has(idx)) continue;
    seenIdx.add(idx);
    const cue = cues[idx];
    if (!cue) continue;
    const normText = cue.text.replace(/\s+/g, ' ').trim().slice(0, 48).toLowerCase();
    parts.push(`${Math.round(cue.startSec)}:${normText}`);
  }
  return parts.join('|');
}

/**
 * Returns true if the transcript fingerprint is empty, matches a known-stale DOM snapshot,
 * or belongs to a previously extracted different videoId.
 */
export function isTranscriptFingerprintFromOtherVideo(
  fingerprint: string,
  targetVideoId: string,
  seenFingerprints: ReadonlyMap<string, string>,
  staleDomFingerprint?: string
): boolean {
  if (!fingerprint) return true;
  if (staleDomFingerprint && fingerprint === staleDomFingerprint) return true;
  const owner = seenFingerprints.get(fingerprint);
  return Boolean(owner && owner !== targetVideoId);
}

/**
 * Duration guard shared by the panel scraper (main-world) and verifyTranscriptBelongsToVideo:
 * true when the last cue starts well past the video's end (e.g. 48:34 cues on a 6:44 video).
 * Unknown / very short durations (<= 30s) never trip the guard.
 */
export function transcriptExceedsDuration(lastCueStartSec: number, videoDurationSec: number): boolean {
  return videoDurationSec > 30 && lastCueStartSec > videoDurationSec * 1.15 + 30;
}

export interface TranscriptVerificationResult {
  ok: boolean;
  confidence: 'verified' | 'low' | 'mismatch';
  reason?: string;
  overlapRatio: number;
}

const VERIFY_STOPWORDS = new Set([
  'with', 'from', 'that', 'this', 'what', 'when', 'where', 'your', 'about', 'into',
  'more', 'than', 'have', 'been', 'will', 'just', 'like', 'very', 'how', 'why',
  'the', 'and', 'for', 'you', 'are', 'not', 'but', 'all', 'can', 'her', 'was',
  'one', 'our', 'out', 'video', 'youtube', 'episode', 'part', 'full', 'live',
]);

function extractDistinctTokens(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !VERIFY_STOPWORDS.has(w))
    )
  );
}

/**
 * Verifies that a transcript actually belongs to `meta` before trusting it for cuts,
 * summaries, or Knowledge Base storage. Catches SPA DOM mix-ups (e.g. Yegge/Dex),
 * duration overflows, and completely unrelated transcripts.
 */
export function verifyTranscriptBelongsToVideo(
  meta: { videoId: string; title: string; channelName: string; durationSec: number },
  cues: TranscriptCue[],
  seenFingerprints?: ReadonlyMap<string, string>,
  staleDomFingerprint?: string
): TranscriptVerificationResult {
  if (!cues || cues.length === 0) {
    return { ok: false, confidence: 'mismatch', reason: 'Transcript is empty.', overlapRatio: 0 };
  }

  const fp = computeTranscriptFingerprint(cues);
  if (seenFingerprints && isTranscriptFingerprintFromOtherVideo(fp, meta.videoId, seenFingerprints, staleDomFingerprint)) {
    const owner = seenFingerprints.get(fp);
    return {
      ok: false,
      confidence: 'mismatch',
      reason: owner
        ? `Transcript fingerprint belongs to a different video (${owner}), not ${meta.videoId}.`
        : 'Transcript matches a stale DOM snapshot from a previous video.',
      overlapRatio: 0,
    };
  }

  const lastStart = cues[cues.length - 1]?.startSec ?? 0;
  if (transcriptExceedsDuration(lastStart, meta.durationSec)) {
    return {
      ok: false,
      confidence: 'mismatch',
      reason: `Transcript extends to ${formatTimestamp(lastStart)}, exceeding video duration ${formatTimestamp(meta.durationSec)}.`,
      overlapRatio: 0,
    };
  }

  const metaTokens = extractDistinctTokens(`${meta.title} ${meta.channelName}`);
  if (metaTokens.length === 0) {
    return { ok: true, confidence: 'verified', overlapRatio: 1 };
  }

  const transcriptText = cues
    .map((c) => c.text)
    .join(' ')
    .toLowerCase();
  let matched = 0;
  for (const tok of metaTokens) {
    if (transcriptText.includes(tok)) matched += 1;
  }
  const overlapRatio = Number((matched / metaTokens.length).toFixed(2));

  // If title+channel have >= 4 distinct terms and almost none (< 20%) appear anywhere in a long
  // transcript (e.g. two AI talks sharing only "agents"), flag as low-confidence mismatch.
  if (
    cues.length >= 10 &&
    ((metaTokens.length >= 4 && matched === 0) ||
      (metaTokens.length >= 5 && overlapRatio < 0.2))
  ) {
    return {
      ok: false,
      confidence: 'low',
      reason: `Transcript has very low overlap (${Math.round(overlapRatio * 100)}%) with video title/channel (${metaTokens.slice(0, 4).join(', ')}).`,
      overlapRatio,
    };
  }

  return { ok: true, confidence: 'verified', overlapRatio };
}

const MAX_REMEMBERED_FINGERPRINTS = 200;

/**
 * Runtime ownership check (G-4): verifies with the caller's fingerprint map so a transcript
 * already accepted for a different video is rejected, then records the fingerprint's owner
 * when the transcript is accepted. Mutates `seenFingerprints`.
 */
export function verifyTranscriptOwnership(
  meta: { videoId: string; title: string; channelName: string; durationSec: number },
  cues: TranscriptCue[],
  seenFingerprints: Map<string, string>
): TranscriptVerificationResult {
  const result = verifyTranscriptBelongsToVideo(meta, cues, seenFingerprints);
  // Record the owner only on a real title/channel match. A pass that could not be checked
  // (too few title tokens) must not claim the fingerprint, or a stale transcript accepted
  // for video B would later block video A's own transcript.
  const checkable = extractDistinctTokens(`${meta.title} ${meta.channelName}`).length >= 4;
  if (result.ok && result.confidence === 'verified' && checkable) {
    const fp = computeTranscriptFingerprint(cues);
    if (fp && !seenFingerprints.has(fp)) {
      seenFingerprints.set(fp, meta.videoId);
      while (seenFingerprints.size > MAX_REMEMBERED_FINGERPRINTS) {
        const oldest = seenFingerprints.keys().next().value;
        if (oldest === undefined) break;
        seenFingerprints.delete(oldest);
      }
    }
  }
  return result;
}
