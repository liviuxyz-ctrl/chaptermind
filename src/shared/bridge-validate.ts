/**
 * Shape + size validation for the MAIN <-> isolated channel. Since S-2 (Tier 2) the traffic runs
 * over a private MessageChannel set up by a one-time handshake (src/content/bridge-channel.ts);
 * this module still validates every message on both ends. It rejects malformed / oversized
 * payloads and strips unexpected fields before they reach state, AI prompts, or the Library.
 */
import { TRANSCRIPT_SOURCES, type TranscriptSource } from './transcript';
import { isAllowedStoryboardSpec } from './storyboard';
import type { Chapter, ChapterSource, HeatmapPeak, TranscriptCue, VideoMetadata } from './types';

export const BRIDGE_LIMITS = {
  maxCues: 50_000,
  maxCueTextChars: 5_000,
  maxChapters: 500,
  maxHeatmapPeaks: 1_000,
  maxTitleChars: 500,
  maxDescriptionChars: 10_000,
  maxUrlChars: 2_048,
  maxErrorChars: 500,
  maxSeconds: 10_000_000,
} as const;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const CHAPTER_SOURCES: ReadonlySet<ChapterSource> = new Set(['youtube', 'sponsorblock', 'ai']);

export type MainWorldMessage =
  | {
      type: 'CHAPTERMIND_VIDEO_DATA';
      payload: {
        meta: VideoMetadata | null;
        youtubeChapters: Chapter[];
        heatmapPeaks: HeatmapPeak[];
        storyboardSpec?: string;
      };
    }
  | {
      type: 'CHAPTERMIND_TRANSCRIPT_RESULT';
      payload: { videoId: string; cues: TranscriptCue[]; error?: string; source?: TranscriptSource };
    };

export type IsolatedWorldMessage =
  | { type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' }
  | { type: 'CHAPTERMIND_FETCH_TRANSCRIPT'; videoId: string; forceRefresh: boolean }
  | { type: 'CHAPTERMIND_SEEK_TO'; seconds: number };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isSeconds(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= BRIDGE_LIMITS.maxSeconds;
}

export function isValidVideoId(v: unknown): v is string {
  return typeof v === 'string' && VIDEO_ID_RE.test(v);
}

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' ? v.slice(0, max) : null;
}

function sanitizeMeta(v: unknown): VideoMetadata | null | undefined {
  if (v === null) return null;
  if (!isObject(v) || !isValidVideoId(v.videoId) || !isSeconds(v.durationSec)) return undefined;
  const title = str(v.title, BRIDGE_LIMITS.maxTitleChars);
  const channelName = str(v.channelName, BRIDGE_LIMITS.maxTitleChars);
  if (title === null || channelName === null) return undefined;
  return {
    videoId: v.videoId,
    url: str(v.url, BRIDGE_LIMITS.maxUrlChars) ?? '',
    title,
    channelName,
    channelUrl: str(v.channelUrl, BRIDGE_LIMITS.maxUrlChars) ?? '',
    durationSec: v.durationSec,
    description: str(v.description, BRIDGE_LIMITS.maxDescriptionChars) ?? '',
  };
}

function sanitizeChapter(v: unknown): Chapter | null {
  if (!isObject(v)) return null;
  const id = str(v.id, 200);
  const title = str(v.title, BRIDGE_LIMITS.maxTitleChars);
  if (id === null || title === null || !isSeconds(v.startTime) || !isSeconds(v.endTime)) return null;
  const source = CHAPTER_SOURCES.has(v.source as ChapterSource) ? (v.source as ChapterSource) : 'youtube';
  return { id, title, startTime: v.startTime, endTime: v.endTime, source };
}

function sanitizePeak(v: unknown): HeatmapPeak | null {
  if (!isObject(v) || !isSeconds(v.startSec) || !isSeconds(v.endSec)) return null;
  const intensity = v.intensity;
  if (typeof intensity !== 'number' || !Number.isFinite(intensity)) return null;
  return { startSec: v.startSec, endSec: v.endSec, intensity: Math.max(0, Math.min(1, intensity)) };
}

function sanitizeCue(v: unknown): TranscriptCue | null {
  if (!isObject(v) || !isSeconds(v.startSec) || !isSeconds(v.durationSec)) return null;
  if (typeof v.text !== 'string') return null;
  return { startSec: v.startSec, durationSec: v.durationSec, text: v.text.slice(0, BRIDGE_LIMITS.maxCueTextChars) };
}

function sanitizeList<T>(v: unknown, max: number, fn: (x: unknown) => T | null): T[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) return null;
  const out: T[] = [];
  for (const item of v) {
    const s = fn(item);
    if (s) out.push(s);
  }
  return out;
}

/** Validates a message received by the isolated content script from the MAIN-world script. */
export function validateMainWorldMessage(data: unknown): MainWorldMessage | null {
  if (!isObject(data) || data.source !== 'chaptermind-main') return null;
  const payload = data.payload;
  if (!isObject(payload)) return null;

  if (data.type === 'CHAPTERMIND_VIDEO_DATA') {
    const meta = sanitizeMeta(payload.meta ?? null);
    if (meta === undefined) return null;
    const youtubeChapters = sanitizeList(payload.youtubeChapters, BRIDGE_LIMITS.maxChapters, sanitizeChapter);
    const heatmapPeaks = sanitizeList(payload.heatmapPeaks, BRIDGE_LIMITS.maxHeatmapPeaks, sanitizePeak);
    if (!youtubeChapters || !heatmapPeaks) return null;
    const storyboardSpec = isAllowedStoryboardSpec(payload.storyboardSpec) ? payload.storyboardSpec : undefined;
    return {
      type: 'CHAPTERMIND_VIDEO_DATA',
      payload: {
        meta,
        youtubeChapters,
        heatmapPeaks,
        ...(storyboardSpec ? { storyboardSpec } : {}),
      },
    };
  }

  if (data.type === 'CHAPTERMIND_TRANSCRIPT_RESULT') {
    if (!isValidVideoId(payload.videoId)) return null;
    const cues = sanitizeList(payload.cues, BRIDGE_LIMITS.maxCues, sanitizeCue);
    if (!cues) return null;
    const error = str(payload.error, BRIDGE_LIMITS.maxErrorChars) ?? undefined;
    // Optional (older MAIN scripts omit it); anything unknown is dropped and counts as weak.
    const source = TRANSCRIPT_SOURCES.has(payload.source as TranscriptSource)
      ? (payload.source as TranscriptSource)
      : undefined;
    return {
      type: 'CHAPTERMIND_TRANSCRIPT_RESULT',
      payload: {
        videoId: payload.videoId,
        cues,
        ...(error ? { error } : {}),
        ...(source ? { source } : {}),
      },
    };
  }

  return null;
}

export const BRIDGE_PROTOCOL_VERSION = 1;
export const HANDSHAKE_TYPE = 'CHAPTERMIND_HANDSHAKE';
export const HANDSHAKE_ACK_TYPE = 'CHAPTERMIND_HANDSHAKE_ACK';

/** The one window.postMessage the isolated script sends: it carries the private port. */
export function isHandshakeOffer(data: unknown): boolean {
  return (
    isObject(data) &&
    data.source === 'chaptermind-isolated' &&
    data.type === HANDSHAKE_TYPE &&
    data.v === BRIDGE_PROTOCOL_VERSION
  );
}

/** The MAIN script's reply on the private port once it has claimed it. */
export function isHandshakeAck(data: unknown): boolean {
  return (
    isObject(data) &&
    data.source === 'chaptermind-main' &&
    data.type === HANDSHAKE_ACK_TYPE &&
    data.v === BRIDGE_PROTOCOL_VERSION
  );
}

/** Validates a message received by the MAIN-world script from the isolated content script. */
export function validateIsolatedWorldMessage(data: unknown): IsolatedWorldMessage | null {
  if (!isObject(data) || data.source !== 'chaptermind-isolated') return null;
  if (data.type === 'CHAPTERMIND_REQUEST_VIDEO_DATA') return { type: data.type };
  if (data.type === 'CHAPTERMIND_FETCH_TRANSCRIPT') {
    if (!isValidVideoId(data.videoId)) return null;
    return { type: data.type, videoId: data.videoId, forceRefresh: data.forceRefresh === true };
  }
  if (data.type === 'CHAPTERMIND_SEEK_TO') {
    if (!isSeconds(data.seconds)) return null;
    return { type: data.type, seconds: data.seconds };
  }
  return null;
}
