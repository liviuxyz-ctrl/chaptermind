/** Opt-in persistence for Deep Skip Scan segments per video (capped LRU in chrome.storage.local). */

import type { SponsorCategory, SponsorSegment } from '../../shared/types';
import { editVideo, getEntry, putEntry } from '../../shared/kb-storage';

export const DEEP_SCAN_STORAGE_KEY = 'chaptermind_deep_scans';
const MAX_SAVED_VIDEOS = 150;
const MAX_SEGMENTS_PER_VIDEO = 60;

const VALID_CATEGORIES = new Set<SponsorCategory>([
  'sponsor',
  'selfpromo',
  'interaction',
  'intro',
  'outro',
  'preview',
  'hook',
  'filler',
  'poi_highlight',
  'chapter',
  'music_offtopic',
  'exclusive_access',
]);

export interface SavedDeepScanRecord {
  savedAt: number;
  segments: SponsorSegment[];
}

export type DeepScanStore = Record<string, SavedDeepScanRecord>;

let writeQueue: Promise<unknown> = Promise.resolve();

export function sanitizeDeepScanSegments(list: unknown): SponsorSegment[] {
  if (!Array.isArray(list)) return [];
  const out: SponsorSegment[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const startTime = Number(r.startTime);
    const endTime = Number(r.endTime);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) continue;
    const cat = typeof r.category === 'string' && VALID_CATEGORIES.has(r.category as SponsorCategory)
      ? (r.category as SponsorCategory)
      : 'filler';
    const uuid =
      typeof r.uuid === 'string' && r.uuid.trim()
        ? r.uuid.trim().slice(0, 80)
        : `ai-scan-${Math.round(startTime)}-${Math.round(endTime)}`;
    out.push({
      uuid,
      category: cat,
      actionType: 'skip',
      startTime: Math.max(0, startTime),
      endTime: Math.max(0, endTime),
      ...(typeof r.description === 'string' && r.description.trim()
        ? { description: r.description.trim().slice(0, 240) }
        : {}),
      source: 'ai',
      ...(r.disabled === true ? { disabled: true } : {}),
    });
    if (out.length >= MAX_SEGMENTS_PER_VIDEO) break;
  }
  return out.sort((a, b) => a.startTime - b.startTime);
}

function sanitizeStore(raw: unknown): DeepScanStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: DeepScanStore = {};
  for (const [vid, rec] of Object.entries(raw as Record<string, unknown>)) {
    if (!vid || vid.length > 32 || !rec || typeof rec !== 'object') continue;
    const r = rec as Record<string, unknown>;
    const segments = sanitizeDeepScanSegments(r.segments);
    const savedAt = typeof r.savedAt === 'number' && Number.isFinite(r.savedAt) ? r.savedAt : Date.now();
    out[vid] = { savedAt, segments };
  }
  return out;
}

function pruneStore(store: DeepScanStore): DeepScanStore {
  const entries = Object.entries(store);
  if (entries.length <= MAX_SAVED_VIDEOS) return store;
  entries.sort((a, b) => b[1].savedAt - a[1].savedAt);
  return Object.fromEntries(entries.slice(0, MAX_SAVED_VIDEOS));
}

async function loadStore(): Promise<DeepScanStore> {
  const stored = await chrome.storage.local.get(DEEP_SCAN_STORAGE_KEY);
  return sanitizeStore(stored[DEEP_SCAN_STORAGE_KEY]);
}

async function pushToYouTubeTabs(videoId: string, segments: SponsorSegment[], saved: boolean) {
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
  for (const tab of tabs) {
    if (tab.id) {
      chrome.tabs
        .sendMessage(tab.id, { type: 'APPLY_AI_SPONSORS', videoId, segments, saved })
        .catch(() => {});
    }
  }
}

export async function getSavedDeepScan(
  videoId: string
): Promise<{ saved: boolean; segments: SponsorSegment[] }> {
  if (!videoId || videoId.length > 32) return { saved: false, segments: [] };
  const store = await loadStore();
  const rec = store[videoId];
  if (!rec) return { saved: false, segments: [] };
  return { saved: true, segments: rec.segments };
}

export function saveDeepScan(videoId: string, rawSegments: SponsorSegment[]): Promise<SponsorSegment[]> {
  const run = writeQueue.then(async () => {
    const segments = sanitizeDeepScanSegments(rawSegments);
    const store = await loadStore();
    store[videoId] = { savedAt: Date.now(), segments };
    await chrome.storage.local.set({ [DEEP_SCAN_STORAGE_KEY]: pruneStore(store) });

    // Keep Library entry in sync if this video is already saved there.
    await editVideo(videoId, async () => {
      const existing = await getEntry(videoId);
      if (existing && !existing.trashedAt) {
        await putEntry({ ...existing, aiSponsors: segments, updatedAt: Date.now() });
      }
    }).catch(() => {});

    await pushToYouTubeTabs(videoId, segments, true);
    return segments;
  });
  writeQueue = run.catch(() => {});
  return run;
}

export function clearSavedDeepScan(videoId: string): Promise<void> {
  const run = writeQueue.then(async () => {
    const store = await loadStore();
    if (videoId in store) {
      delete store[videoId];
      await chrome.storage.local.set({ [DEEP_SCAN_STORAGE_KEY]: store });
    }
    const existing = await getEntry(videoId).catch(() => null);
    await pushToYouTubeTabs(videoId, existing?.aiSponsors ?? [], false);
  });
  writeQueue = run.catch(() => {});
  return run;
}
