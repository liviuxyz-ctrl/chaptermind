/**
 * F4 "Try without saving": pure logic for analyses that live only for the browser session.
 * The service worker keeps them in chrome.storage.session (see background/services/ephemeral-store.ts);
 * everything here is storage-free so it can be unit-tested.
 */
import type { ExtensionSettings, KnowledgeEntry } from './types';

export const EPHEMERAL_SESSION_KEY = 'chaptermind_ephemeral_v1';
export const EPHEMERAL_CAP = 20;

/** An analysis result that has not been saved to the Library. */
export type EphemeralEntry = KnowledgeEntry & { ephemeral: true };

export interface EphemeralRecord {
  videoId: string;
  storedAt: number;
  entry: EphemeralEntry;
}

/** Newest last. At most one record per videoId. */
export interface EphemeralStore {
  records: EphemeralRecord[];
}

export function emptyEphemeralStore(): EphemeralStore {
  return { records: [] };
}

export function markEphemeral(entry: KnowledgeEntry): EphemeralEntry {
  return { ...entry, ephemeral: true };
}

export function isEphemeralEntry(entry: unknown): entry is EphemeralEntry {
  return Boolean(entry && typeof entry === 'object' && (entry as { ephemeral?: unknown }).ephemeral === true);
}

/** The exact entry, without the session-only marker, ready for the normal save path. */
export function unmarkEphemeral(entry: EphemeralEntry | KnowledgeEntry): KnowledgeEntry {
  const { ephemeral: _drop, ...rest } = entry as EphemeralEntry;
  void _drop;
  return rest;
}

/** Accepts whatever came out of storage; drops malformed records and duplicate videoIds (last wins). */
export function normalizeEphemeralStore(raw: unknown, cap = EPHEMERAL_CAP): EphemeralStore {
  const list = raw && typeof raw === 'object' ? (raw as { records?: unknown }).records : undefined;
  if (!Array.isArray(list)) return emptyEphemeralStore();
  const byId = new Map<string, EphemeralRecord>();
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const rec = r as Partial<EphemeralRecord>;
    if (typeof rec.videoId !== 'string' || !rec.videoId) continue;
    if (typeof rec.storedAt !== 'number' || !Number.isFinite(rec.storedAt)) continue;
    if (!isEphemeralEntry(rec.entry) || rec.entry.videoId !== rec.videoId) continue;
    byId.delete(rec.videoId);
    byId.set(rec.videoId, { videoId: rec.videoId, storedAt: rec.storedAt, entry: rec.entry });
  }
  const records = [...byId.values()].sort((a, b) => a.storedAt - b.storedAt);
  return { records: records.slice(Math.max(0, records.length - Math.max(1, cap))) };
}

/**
 * Stores (or replaces) the entry for its videoId as the newest record and evicts the oldest
 * records beyond `cap`. Returns the new store and the evicted videoIds.
 */
export function putEphemeral(
  store: EphemeralStore,
  entry: EphemeralEntry,
  now: number,
  cap = EPHEMERAL_CAP
): { store: EphemeralStore; evicted: string[] } {
  const limit = Math.max(1, Math.floor(cap));
  const rest = store.records.filter((r) => r.videoId !== entry.videoId);
  const records = [...rest, { videoId: entry.videoId, storedAt: now, entry }];
  const overflow = Math.max(0, records.length - limit);
  return {
    store: { records: records.slice(overflow) },
    evicted: records.slice(0, overflow).map((r) => r.videoId),
  };
}

export function getEphemeral(store: EphemeralStore, videoId: string): EphemeralEntry | null {
  return store.records.find((r) => r.videoId === videoId)?.entry ?? null;
}

export function removeEphemeral(
  store: EphemeralStore,
  videoId: string
): { store: EphemeralStore; removed: boolean } {
  const records = store.records.filter((r) => r.videoId !== videoId);
  return { store: { records }, removed: records.length !== store.records.length };
}

/** Which message the panel's Analyze button should send. Missing setting = today's behaviour (save). */
export function analyzeMessageType(
  settings: Pick<ExtensionSettings, 'analyzeSavesByDefault'> | Partial<ExtensionSettings>
): 'ANALYZE_VIDEO_API' | 'ANALYZE_EPHEMERAL' {
  return settings.analyzeSavesByDefault === false ? 'ANALYZE_EPHEMERAL' : 'ANALYZE_VIDEO_API';
}
