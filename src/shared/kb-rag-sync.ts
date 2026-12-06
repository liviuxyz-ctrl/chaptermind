import type { ExtensionSettings, KnowledgeEntry } from './types';

/**
 * One place where Library writes keep the RAG search index in step (review R-1, R-7, G-13).
 * Every path that changes an entry's indexed content or metadata goes through `saveEntry`,
 * every permanent delete goes through `removeEntry`. RAG work is serialised (so a save followed
 * by a trash never ends with a stale index), never throws, and is a no-op when RAG is not set up.
 */

export type RagSettings = Pick<ExtensionSettings, 'ragEnabled' | 'ragAutoIndex' | 'ragEndpointUrl'>;

export type RagSyncOutcome = 'indexed' | 'unchanged' | 'deleted' | 'noop' | 'failed';

export interface KbRagSyncDeps<S extends RagSettings = RagSettings> {
  putEntry(entry: KnowledgeEntry): Promise<void>;
  deleteEntry(videoId: string): Promise<void>;
  loadSettings(): Promise<S>;
  indexEntry(settings: S, entry: KnowledgeEntry): Promise<{ skipped: boolean; chunkCount: number }>;
  deleteFromIndex(settings: S, videoId: string): Promise<void>;
  log(level: 'success' | 'warn', message: string, videoId?: string): void;
}

export interface KbWriteResult {
  /** Resolves once the RAG index/delete for this write has finished (never rejects). */
  rag: Promise<RagSyncOutcome>;
}

export function isRagConfigured(settings: RagSettings): boolean {
  return Boolean(settings.ragEnabled && (settings.ragEndpointUrl ?? '').trim());
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createKbRagSync<S extends RagSettings>(deps: KbRagSyncDeps<S>) {
  let chain: Promise<unknown> = Promise.resolve();

  function enqueue(task: () => Promise<RagSyncOutcome>): Promise<RagSyncOutcome> {
    const run = chain.then(task, task).catch(() => 'failed' as const);
    chain = run;
    return run;
  }

  async function indexNow(settings: S, entry: KnowledgeEntry): Promise<RagSyncOutcome> {
    if (!isRagConfigured(settings)) return 'noop';
    // Trashed entries must never be (re)indexed; make sure they are gone instead.
    if (entry.trashedAt) return deleteNow(settings, entry.videoId);
    if (!settings.ragAutoIndex) return 'noop';
    try {
      const res = await deps.indexEntry(settings, entry);
      if (res.skipped) return 'unchanged';
      deps.log('success', `RAG indexed ${res.chunkCount} chunks`, entry.videoId);
      return 'indexed';
    } catch (err) {
      deps.log('warn', `RAG index skipped: ${errMessage(err)}`, entry.videoId);
      return 'failed';
    }
  }

  async function deleteNow(settings: S, videoId: string): Promise<RagSyncOutcome> {
    if (!isRagConfigured(settings)) return 'noop';
    try {
      await deps.deleteFromIndex(settings, videoId);
      return 'deleted';
    } catch (err) {
      deps.log('warn', `RAG delete failed (video may still appear in search): ${errMessage(err)}`, videoId);
      return 'failed';
    }
  }

  /** Index (or, for trashed entries, delete) an entry that is already persisted. */
  function syncEntry(entry: KnowledgeEntry, settings?: S): Promise<RagSyncOutcome> {
    return enqueue(async () => indexNow(settings ?? (await deps.loadSettings()), entry));
  }

  /** Persist an entry, then schedule its RAG index update. Storage errors still throw. */
  async function saveEntry(entry: KnowledgeEntry, settings?: S): Promise<KbWriteResult> {
    await deps.putEntry(entry);
    return { rag: syncEntry(entry, settings) };
  }

  /** Permanently delete an entry, then schedule its removal from the RAG index. */
  async function removeEntry(videoId: string, settings?: S): Promise<KbWriteResult> {
    await deps.deleteEntry(videoId);
    return {
      rag: enqueue(async () => deleteNow(settings ?? (await deps.loadSettings()), videoId)),
    };
  }

  return { syncEntry, saveEntry, removeEntry };
}
