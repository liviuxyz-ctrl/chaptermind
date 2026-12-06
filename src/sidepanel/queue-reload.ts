/**
 * When a QUEUE_UPDATED broadcast should reload the Library (KB_LIST: every entry with its
 * transcript, then a full Library render).
 *
 * The panel used to reload on every broadcast while any job in the list was 'done'. Finished jobs
 * stay in the list, and the queue sends a broadcast for every step of every job (and for every
 * trash / restore), so once one job had finished, each later step reloaded the whole Library,
 * several times per queued video. Now it reloads only when a job has newly finished or the set of
 * saved videos changed.
 */
import type { QueueJob } from '../shared/types';

export function queueUpdateNeedsLibraryReload(
  prevJobs: readonly QueueJob[],
  nextJobs: readonly QueueJob[],
  prevLibraryIds: ReadonlySet<string> | null,
  nextLibraryIds: readonly string[] | undefined
): boolean {
  const doneBefore = new Set(prevJobs.filter((j) => j.status === 'done').map((j) => j.videoId));
  if (nextJobs.some((j) => j.status === 'done' && !doneBefore.has(j.videoId))) return true;
  if (!prevLibraryIds || !nextLibraryIds) return false;
  const next = new Set(nextLibraryIds);
  if (next.size !== prevLibraryIds.size) return true;
  for (const id of next) if (!prevLibraryIds.has(id)) return true;
  return false;
}
