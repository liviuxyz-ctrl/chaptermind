/**
 * F4 "Try without saving": pure logic for analyses that live only for the browser session.
 * The service worker keeps them in chrome.storage.session (see background/services/ephemeral-store.ts);
 * everything here is storage-free so it can be unit-tested.
 */
import type { ExtensionSettings, KnowledgeEntry } from './types';

export const EPHEMERAL_SESSION_KEY = 'chaptermind_ephemeral_v1';
export const EPHEMERAL_CAP = 20;
/**
 * Approximate byte budget for the whole session store. chrome.storage.session allows about 10 MB
 * per extension (shared with other session keys), and entries carry full transcripts.
 */
export const EPHEMERAL_MAX_BYTES = 6 * 1024 * 1024;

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

/** Approximate serialized size in bytes (UTF-8 length of the JSON), as storage quotas count it. */
export function approxSerializedBytes(value: unknown): number {
  let json: string;
  try {
    json = JSON.stringify(value) ?? '';
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  let bytes = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Evicts the oldest records until the store fits in `maxBytes`. The newest record is always kept,
 * even when it alone is over the budget (the write may still succeed; the caller handles a quota error).
 */
export function capEphemeralBytes(
  store: EphemeralStore,
  maxBytes = EPHEMERAL_MAX_BYTES
): { store: EphemeralStore; evicted: string[] } {
  const sizes = store.records.map((r) => approxSerializedBytes(r) + 1);
  let total = sizes.reduce((a, b) => a + b, 2);
  let drop = 0;
  while (drop < store.records.length - 1 && total > maxBytes) {
    total -= sizes[drop]!;
    drop++;
  }
  return {
    store: { records: store.records.slice(drop) },
    evicted: store.records.slice(0, drop).map((r) => r.videoId),
  };
}

/**
 * Stores (or replaces) the entry for its videoId as the newest record and evicts the oldest
 * records beyond `cap`, then the oldest until the store fits in `maxBytes`.
 * Returns the new store and the evicted videoIds.
 */
export function putEphemeral(
  store: EphemeralStore,
  entry: EphemeralEntry,
  now: number,
  cap = EPHEMERAL_CAP,
  maxBytes = EPHEMERAL_MAX_BYTES
): { store: EphemeralStore; evicted: string[] } {
  const limit = Math.max(1, Math.floor(cap));
  const rest = store.records.filter((r) => r.videoId !== entry.videoId);
  const records = [...rest, { videoId: entry.videoId, storedAt: now, entry }];
  const overflow = Math.max(0, records.length - limit);
  const bySize = capEphemeralBytes({ records: records.slice(overflow) }, maxBytes);
  return {
    store: bySize.store,
    evicted: [...records.slice(0, overflow).map((r) => r.videoId), ...bySize.evicted],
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
