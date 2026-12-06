/**
 * Module-level mutable state shared by more than one service-worker module. It lives as long as the
 * service worker (nothing here is persisted). State owned by a single module stays private to it.
 */
import type { Chapter, SponsorSegment, TranscriptCue, VideoMetadata } from '../shared/types';
import type { OpenRouterKeyInfo } from '../shared/openrouter';

/** Transcript fingerprint -> videoId, so a transcript already accepted for one video is refused for another (G-4). Lives as long as the service worker. */
const seenTranscriptFingerprints = new Map<string, string>();

let keyInfoCache: { keyFingerprint: string; info: OpenRouterKeyInfo } | null = null;

/** SponsorBlock results per video (10 min TTL in FETCH_SPONSORBLOCK), capped at SPONSOR_CACHE_MAX entries. */
const sponsorCache = new Map<string, { fetchedAt: number; segments: SponsorSegment[] }>();
export const SPONSOR_CACHE_MAX = 300;

/**
 * Map.set with a size cap: the key moves to the newest position and the oldest entries are
 * evicted beyond `max`, so a cache that lives as long as the worker cannot grow without bound.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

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
