/** Opt-in persistence for Deep Skip Scan segments per video (capped LRU in chrome.storage.local). */

import type { SponsorCategory, SponsorSegment } from '../../shared/types';
import { getEntry } from '../../shared/kb-storage';
import { sameRanges, scanForPlayback, type SavedScan } from '../../shared/deep-scan';
import { updateEntry } from './kb-sync';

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
  /** Restore the original ranges on Clear only while the Library still matches our own write. */
  original?: SponsorSegment[];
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
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= Math.max(0, startTime)) continue;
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
    if (Array.isArray(r.original)) out[vid]!.original = sanitizeDeepScanSegments(r.original);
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

async function pushToYouTubeTabs(videoId: string, segments: SponsorSegment[], saved: boolean, draftId?: string) {
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
  for (const tab of tabs) {
    if (tab.id) {
      chrome.tabs
        .sendMessage(tab.id, { type: 'APPLY_AI_SPONSORS', videoId, segments, saved, draftId })
        .catch(() => {});
    }
  }
}

export async function getSavedDeepScan(videoId: string): Promise<SavedScan> {
  if (!videoId || videoId.length > 32) return { saved: false, segments: [] };
  const store = await loadStore();
  const rec = store[videoId];
  if (!rec) return { saved: false, segments: [] };
  return { saved: true, segments: rec.segments, mirrored: rec.original !== undefined };
}

/** A matching range ID alone cannot establish what the viewer had before Keep. */
function beforeScan(current: SponsorSegment[], record?: SavedDeepScanRecord): SponsorSegment[] {
  if (!record?.original || !sameRanges(current, record.segments)) return current;
  return record.original;
}

const changed = 'The analysis changed. Refresh this video before editing the scan.';

export function saveDeepScan(
  videoId: string, rawSegments: SponsorSegment[], draftId?: string, expected?: SponsorSegment[]
): Promise<SponsorSegment[]> {
  const run = writeQueue.then(async () => {
    const segments = sanitizeDeepScanSegments(rawSegments);
    const store = await loadStore();
    const existing = await getEntry(videoId);
    const prior = store[videoId];
    const current = existing?.aiSponsors ?? [];
    // A profile-only scan may not have a Library mirror. Otherwise the most
    // recent Library ranges are authoritative, including a change on the phone.
    const active = scanForPlayback(prior ? {
      saved: true, segments: prior.segments, mirrored: prior.original !== undefined,
    } : null, existing ?? null) ?? current;
    if (existing?.trashedAt || (expected && !sameRanges(expected, active))) throw new Error(changed);
    const original = beforeScan(current, prior);
    // Never replace an analysis if its original data could not be restored losslessly.
    const canMirror = Boolean(existing) && sameRanges(original, sanitizeDeepScanSegments(original));
    const record = { savedAt: Date.now(), segments, ...(canMirror ? { original } : {}) };
    await chrome.storage.local.set({ [DEEP_SCAN_STORAGE_KEY]: pruneStore({ ...store, [videoId]: record }) });

    if (existing && canMirror) {
      try {
        await updateEntry({ ...existing, aiSponsors: segments, updatedAt: Date.now() }, existing);
      } catch (error) {
        if (expected) {
          // Revert the local undo snapshot as well. The pending tab review is
          // still open, so a failed Keep can be retried without another AI call.
          await chrome.storage.local.set({ [DEEP_SCAN_STORAGE_KEY]: store });
          throw error;
        }
      }
    }

    await pushToYouTubeTabs(videoId, segments, true, draftId);
    return segments;
  });
  writeQueue = run.catch(() => {});
  return run;
}

export function clearSavedDeepScan(videoId: string, expected?: SponsorSegment[]): Promise<SponsorSegment[]> {
  const run = writeQueue.then(async () => {
    const store = await loadStore();
    const existing = await getEntry(videoId);
    const current = existing?.aiSponsors ?? [];
    const prior = store[videoId];
    if (existing?.trashedAt || (expected && (!prior || !sameRanges(expected, prior.segments)))) {
      throw new Error(changed);
    }
    const segments = beforeScan(current, store[videoId]);
    if (existing && !sameRanges(segments, current)) {
      // A simultaneous edit rejects this write. Leave the kept scan available for retry.
      await updateEntry({ ...existing, aiSponsors: segments, updatedAt: Date.now() }, existing);
    }
    if (videoId in store) {
      delete store[videoId];
      await chrome.storage.local.set({ [DEEP_SCAN_STORAGE_KEY]: store });
    }
    await pushToYouTubeTabs(videoId, segments, false);
    return segments;
  });
  writeQueue = run.catch(() => {});
  return run;
}
