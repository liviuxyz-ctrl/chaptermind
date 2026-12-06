/**
 * Video ids of the active (not trashed) Library entries, cached for the worker's lifetime.
 *
 * Every YouTube page load asks for them (KB_IDS_GET) and every queue change sends them to every
 * YouTube tab (broadcastQueueUpdated). Each answer used to read the whole Library, transcripts
 * included, out of IndexedDB just to keep the ids: with a large Library, opening or restoring
 * several YouTube tabs at once ran one full read per tab in parallel.
 *
 * The cache is dropped on every Library write (all writes go through kb-sync.ts in this worker),
 * and concurrent callers share one read.
 */
import type { KnowledgeEntry } from '../../shared/types';
import { getActiveEntries, getAllEntries } from '../../shared/kb-storage';

let generation = 0;
let cached: { generation: number; ids: string[] } | null = null;
let inFlight: { generation: number; promise: Promise<string[]> } | null = null;

/** Call after every Library write (put or delete). */
export function noteLibraryWrite(): void {
  generation += 1;
}

export async function getActiveVideoIds(read: () => Promise<KnowledgeEntry[]> = getAllEntries): Promise<string[]> {
  const gen = generation;
  if (cached && cached.generation === gen) return [...cached.ids];
  if (inFlight && inFlight.generation === gen) return [...(await inFlight.promise)];
  const promise = read().then((entries) => getActiveEntries(entries).map((e) => e.videoId));
  inFlight = { generation: gen, promise };
  try {
    const ids = await promise;
    // A write during the read moved the generation on: this result is not cached.
    if (generation === gen) cached = { generation: gen, ids };
    return [...ids];
  } finally {
    if (inFlight?.promise === promise) inFlight = null;
  }
}

/** Tests only. */
export function resetActiveVideoIdsCache(): void {
  cached = null;
  inFlight = null;
}
