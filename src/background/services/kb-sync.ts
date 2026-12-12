import { invalidateEntryVersions, versionForEntry } from './entry-version';
/** Library writes and the persisted RAG outbox (saveEntry / removeEntry / drain scheduling). */

import type { ExtensionSettings, KnowledgeEntry } from '../../shared/types';
import {
  deleteEntry,
  editVideo,
  getAllEntries,
  getEntry,
  getExpiredTrashIds,
  putEntry,
  updateEntryAtomic,
} from '../../shared/kb-storage';
import {
  assertRagOriginPermission,
  deleteVideoFromRag,
  indexEntryToRag,
} from '../../shared/rag-client';
import { createKbRagSync } from '../../shared/kb-rag-sync';
import { createRagOutbox, type OutboxState } from '../../shared/rag-outbox';
import { addActivityLog } from './logs';
import { workerInferenceFetch } from './worker-inference';
import { loadSettings } from './settings-store';
import { WATCHLIST_REVISION_KEY } from '../../shared/watchlist-scope';
import { noteLibraryWrite } from './library-ids';

export const RAG_OUTBOX_KEY = 'chaptermind_rag_outbox_v1';
export const RAG_OUTBOX_ALARM = 'chaptermind-rag-outbox';

export function ragAuthFrom(settings: ExtensionSettings) {
  return {
    apiKey: settings.ragApiKey,
    cfAccessClientId: settings.ragCfAccessClientId,
    cfAccessClientSecret: settings.ragCfAccessClientSecret,
  };
}

/**
 * The only path for Library writes: persists the entry and keeps the RAG index in step
 * (index on save, delete on trash / permanent delete). RAG failures are logged, never thrown.
 */
export const ragOutbox = createRagOutbox({
  read: async () => (await chrome.storage.local.get(RAG_OUTBOX_KEY))[RAG_OUTBOX_KEY],
  write: (state: OutboxState) => chrome.storage.local.set({ [RAG_OUTBOX_KEY]: state }),
});

export async function notifyWatchlistWrite(): Promise<void> {
  // Notification failure must not turn a committed Library write into a failed save.
  await chrome.storage.local.set({ [WATCHLIST_REVISION_KEY]: crypto.randomUUID() }).catch(() => {});
}

export async function commitLibraryWrite<T>(write: () => Promise<T>): Promise<T> {
  let saved: T;
  try {
    saved = await write();
  } finally {
    noteLibraryWrite();
  }
  await notifyWatchlistWrite();
  return saved;
}

export const kbSync = createKbRagSync<ExtensionSettings>({
  putEntry: (entry) => commitLibraryWrite(() => putEntry(entry)),
  deleteEntry: async (videoId) => {
    try {
      await deleteEntry(videoId);
    } finally {
      noteLibraryWrite();
    }
    await notifyWatchlistWrite();
  },
  getEntry,
  loadSettings,
  indexEntry: (settings, entry) => indexEntryToRag(settings.ragEndpointUrl, ragAuthFrom(settings), entry, workerInferenceFetch),
  deleteFromIndex: (settings, videoId) =>
    deleteVideoFromRag(settings.ragEndpointUrl, ragAuthFrom(settings), videoId),
  log: (level, message, videoId) => addActivityLog('ai', level, message, videoId),
  outbox: ragOutbox,
  hasPermission: async (settings) => {
    try {
      await assertRagOriginPermission(settings.ragEndpointUrl);
      return true;
    } catch (err) {
      return !(err instanceof Error && err.name === 'RagPermissionError');
    }
  },
  onOutboxChange: () => scheduleRagOutboxDrain(),
});

let ragOutboxTimer: ReturnType<typeof setTimeout> | null = null;
let ragOutboxScheduleQueued = false;

/**
 * Keep a retry tick alive while the outbox has records: a 1-minute chrome.alarms alarm (survives
 * service-worker suspension) when the "alarms" permission is present, plus an in-memory timer for
 * the next due record. Without chrome.alarms the outbox still drains on worker start and on every save.
 */
export function scheduleRagOutboxDrain(): void {
  if (ragOutboxScheduleQueued) return;
  ragOutboxScheduleQueued = true;
  queueMicrotask(() => {
    ragOutboxScheduleQueued = false;
    void (async () => {
      const status = await kbSync.outboxStatus();
      if (ragOutboxTimer !== null) {
        clearTimeout(ragOutboxTimer);
        ragOutboxTimer = null;
      }
      const alarms = (chrome as { alarms?: typeof chrome.alarms }).alarms;
      if (status.pending === 0) {
        await alarms?.clear?.(RAG_OUTBOX_ALARM);
        return;
      }
      if (alarms?.create) {
        const existing = await alarms.get?.(RAG_OUTBOX_ALARM);
        if (!existing) await alarms.create(RAG_OUTBOX_ALARM, { periodInMinutes: 1 });
      }
      if (!status.blocked && status.nextAttemptAt !== null) {
        const wait = Math.min(Math.max(status.nextAttemptAt - Date.now(), 1_000), 10 * 60_000);
        ragOutboxTimer = setTimeout(() => {
          ragOutboxTimer = null;
          void kbSync.drainDue();
        }, wait);
      }
    })().catch(() => {});
  });
}

/** Schedule index and watchlist updates only for the committed snapshot. */
export async function saveAnalysisUpdate(
  videoId: string,
  update: (current: KnowledgeEntry | undefined) => KnowledgeEntry,
  settings: ExtensionSettings
): Promise<KnowledgeEntry> {
  const saved = await commitLibraryWrite(() => updateEntryAtomic(videoId, update));
  void kbSync.syncEntry(saved, settings);
  void kbSync.drainDue();
  return saved;
}

export async function saveEntry(entry: KnowledgeEntry, settings?: ExtensionSettings): Promise<void> {
  if (entry.trashedAt) await invalidateEntryVersions([entry.videoId]);
  await kbSync.saveEntry(entry, settings);
  void kbSync.drainDue();
}

export async function removeEntry(videoId: string, settings?: ExtensionSettings): Promise<void> {
  await invalidateEntryVersions([videoId]);
  await kbSync.removeEntry(videoId, settings);
  void kbSync.drainDue();
}

/** A scan identifies candidates only. Recheck each trash timestamp under the
 * same video lock used by restore, and hold it through the actual deletion. */
export async function purgeTrashCandidates(
  candidates: KnowledgeEntry[], settings?: ExtensionSettings, reviewed?: Record<string, string>
): Promise<number> {
  let deletedCount = 0;
  for (const { videoId, trashedAt } of candidates) {
    await editVideo(videoId, async () => {
      const current = await getEntry(videoId);
      if (!current?.trashedAt || current.trashedAt !== trashedAt) return;
      if (reviewed && reviewed[videoId] !== await versionForEntry(videoId)) return;
      await removeEntry(videoId, settings);
      deletedCount++;
    });
  }
  return deletedCount;
}

export async function purgeExpiredTrash(retentionDays = 30): Promise<number> {
  const entries = await getAllEntries();
  const expiredIds = new Set(getExpiredTrashIds(entries, retentionDays));
  return purgeTrashCandidates(entries.filter(entry => expiredIds.has(entry.videoId)));
}
