/**
 * Module-level mutable state shared by more than one service-worker module. It lives as long as the
 * service worker (nothing here is persisted). State owned by a single module stays private to it.
 */
import type { Chapter, SponsorSegment, TranscriptCue, VideoMetadata } from '../shared/types';
import type { OpenRouterKeyInfo } from '../shared/openrouter';

/** Transcript fingerprint -> videoId, so a transcript already accepted for one video is refused for another (G-4). Lives as long as the service worker. */
const seenTranscriptFingerprints = new Map<string, string>();

let keyInfoCache: { keyFingerprint: string; info: OpenRouterKeyInfo } | null = null;

const sponsorCache = new Map<string, { fetchedAt: number; segments: SponsorSegment[] }>();

export interface HeadlessCaptureResult {
  meta: VideoMetadata | null;
  transcript: TranscriptCue[];
  youtubeChapters: Chapter[];
  error?: string;
}

const pendingHeadlessCaptures = new Map<
  string,
  {
    tabId: number;
    resolve: (result: HeadlessCaptureResult) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

const inFlightQueueVideoIds = new Set<string>();

export function getSeenTranscriptFingerprints(): Map<string, string> {
  return seenTranscriptFingerprints;
}

export function getKeyInfoCache(): { keyFingerprint: string; info: OpenRouterKeyInfo } | null {
  return keyInfoCache;
}

export function setKeyInfoCache(next: { keyFingerprint: string; info: OpenRouterKeyInfo } | null): void {
  keyInfoCache = next;
}

export function getSponsorCache(): Map<string, { fetchedAt: number; segments: SponsorSegment[] }> {
  return sponsorCache;
}

export function getPendingHeadlessCaptures(): typeof pendingHeadlessCaptures {
  return pendingHeadlessCaptures;
}

export function getInFlightQueueVideoIds(): Set<string> {
  return inFlightQueueVideoIds;
}
