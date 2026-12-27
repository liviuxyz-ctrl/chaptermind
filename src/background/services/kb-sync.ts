/** Library writes and the persisted RAG outbox (saveEntry / removeEntry / drain scheduling). */

import type { ExtensionSettings, KnowledgeEntry } from '../../shared/types';
import {
  deleteEntry,
  getAllEntries,
  getEntry,
  getExpiredTrashIds,
  putEntry,
} from '../../shared/kb-storage';
import {
  assertRagOriginPermission,
  deleteVideoFromRag,
  indexEntryToRag,
} from '../../shared/rag-client';
import { createKbRagSync } from '../../shared/kb-rag-sync';
import { createRagOutbox, type OutboxState } from '../../shared/rag-outbox';
import { addActivityLog } from './logs';
import { loadSettings } from './settings-store';
import { noteLibraryWrite } from './library-ids';
import { clearAccountVideo, currentOwner, recordAccountVideo } from '../../shared/account-trash';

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

export const kbSync = createKbRagSync<ExtensionSettings>({
  // Every Library write passes here: drop the cached active-id list (library-ids.ts).
  putEntry: async (entry, original) => {
    try {
      if (original === undefined) await putEntry(entry);
      else await putEntry(entry, original);
    } finally {
      noteLibraryWrite();
    }
  },
  deleteEntry: async (videoId, original) => {
    try {
      await deleteEntry(videoId, original);
    } finally {
      noteLibraryWrite();
    }
  },
  getEntry,
  loadSettings,
  indexEntry: (settings, entry) => indexEntryToRag(settings.ragEndpointUrl, ragAuthFrom(settings), entry),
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

export async function saveEntry(
  entry: KnowledgeEntry,
  settings?: ExtensionSettings,
  original?: KnowledgeEntry | null,
  options?: { trackAccountVideo?: boolean }
): Promise<void> {
  // Insert-only saves from the active signed-in client register a new account video;
  // follow-up edits with a verified original advance an existing pre-sync hash.
  // File and repository imports use kbSync.saveEntries and remain outside automatic account sync.
  const track = options?.trackAccountVideo !== false && original !== undefined;
  const owner = track ? await currentOwner().catch(() => undefined) : undefined;
  await kbSync.saveEntry(entry, settings, original);
  if (owner) await recordAccountVideo(owner, entry, original ?? null).catch(() => {
    // The local save succeeded. Never fall back to uploading every local row.
    if (original === null) {
      void addActivityLog('system', 'warn', 'Saved locally. Check Library sync before sharing this video.');
    }
  });
  void kbSync.drainDue();
}

/**
 * Update an existing Library entry in IndexedDB without queuing a RAG re-index
 * (watch progress, watch status, and Deep Scan mirrors), while keeping pre-sync
 * `newAccountVideos` hashes in step for newly created account-mode videos.
 */
export async function updateEntry(entry: KnowledgeEntry, original: KnowledgeEntry): Promise<void> {
  const owner = await currentOwner().catch(() => undefined);
  await putEntry(entry, original);
  if (owner) await recordAccountVideo(owner, entry, original).catch(() => {});
}

export async function removeEntry(videoId: string, settings?: ExtensionSettings, original?: KnowledgeEntry): Promise<void> {
  const owner = await currentOwner().catch(() => undefined);
  await kbSync.removeEntry(videoId, settings, original);
  if (owner) await clearAccountVideo(owner, videoId).catch(() => {});
  void kbSync.drainDue();
}

export async function purgeExpiredTrash(retentionDays = 30): Promise<void> {
  const entries = await getAllEntries();
  const expiredIds = new Set(getExpiredTrashIds(entries, retentionDays));
  for (const entry of entries) {
    if (expiredIds.has(entry.videoId)) await removeEntry(entry.videoId, undefined, entry);
  }
}
