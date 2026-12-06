/**
 * Side panel: a QUEUE_UPDATED broadcast reloads the whole Library (KB_LIST with transcripts and a
 * full render) only when a job newly finished or the saved videos changed, not on every queue step
 * once some job in the list is done.
 */
import { describe, expect, it } from 'vitest';
import { queueUpdateNeedsLibraryReload } from '../src/sidepanel/queue-reload';
import type { QueueJob } from '../src/shared/types';

const job = (videoId: string, status: QueueJob['status']): QueueJob =>
  ({ videoId, status, url: '', title: videoId, addedAt: 0, updatedAt: 0 }) as QueueJob;

describe('queueUpdateNeedsLibraryReload', () => {
  it('a queue run of 10 videos next to one finished job reloads once per finished video, not per step', () => {
    let jobs: QueueJob[] = [job('done0000000', 'done')];
    const ids = new Set(['done0000000']);
    let prevIds: Set<string> | null = new Set(ids);
    let reloads = 0;
    let broadcasts = 0;
    const broadcast = (next: QueueJob[]) => {
      broadcasts += 1;
      if (queueUpdateNeedsLibraryReload(jobs, next, prevIds, [...ids])) reloads += 1;
      prevIds = new Set(ids);
      jobs = next;
    };
    for (let i = 1; i <= 10; i++) {
      const id = `video${String(i).padStart(6, '0')}`;
      const others = jobs.filter((j) => j.videoId !== id);
      for (const status of ['queued', 'fetching_transcript', 'fetching_transcript', 'analyzing'] as const) {
        broadcast([job(id, status), ...others]);
      }
      ids.add(id);
      broadcast([job(id, 'done'), ...others]);
    }
    expect(broadcasts).toBe(50);
    // Before: every one of the 50 broadcasts reloaded the Library (a 'done' job was in the list).
    expect(reloads).toBe(10);
  });

  it('a trash or restore made elsewhere (saved ids change) reloads', () => {
    const jobs = [job('aaaaaaaaaaa', 'done')];
    expect(queueUpdateNeedsLibraryReload(jobs, jobs, new Set(['aaaaaaaaaaa', 'bbbbbbbbbbb']), ['aaaaaaaaaaa'])).toBe(true);
    expect(queueUpdateNeedsLibraryReload(jobs, jobs, new Set(['aaaaaaaaaaa']), ['bbbbbbbbbbb'])).toBe(true);
    expect(queueUpdateNeedsLibraryReload(jobs, jobs, new Set(['aaaaaaaaaaa']), ['aaaaaaaaaaa'])).toBe(false);
  });

  it('without a previous id list only newly finished jobs count', () => {
    expect(queueUpdateNeedsLibraryReload([], [job('aaaaaaaaaaa', 'queued')], null, ['x'])).toBe(false);
    expect(queueUpdateNeedsLibraryReload([job('aaaaaaaaaaa', 'analyzing')], [job('aaaaaaaaaaa', 'done')], null, undefined)).toBe(true);
    expect(queueUpdateNeedsLibraryReload([job('aaaaaaaaaaa', 'done')], [job('aaaaaaaaaaa', 'done')], null, undefined)).toBe(false);
  });
});
