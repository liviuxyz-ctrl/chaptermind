/** Headless queue and capture results. */

import { extractYouTubeVideoId } from '../../shared/youtube-url';
import { getActiveEntries, getAllEntries } from '../../shared/kb-storage';
import { addActivityLog } from '../services/logs';
import { resolvePendingHeadlessCapture } from '../services/capture';
import {
  loadQueueJobs,
  mutateQueueJobs,
  recoverStaleQueueJobs,
  enqueueHeadlessBatch,
  enqueueHeadlessJob,
  processHeadlessQueue,
} from '../services/queue';
import { CANCELLED_MESSAGE, cancelJob, clientJobKey, queueJobKey } from '../services/jobs';
import { jobRunner } from '../services/bulk-jobs';
import { getPendingHeadlessCaptures } from '../state';
import type { PartialHandlerRegistry } from '../router';

const pendingHeadlessCaptures = getPendingHeadlessCaptures();

export const queueHandlers = {
  QUEUE_LIST: async () => {
    const jobs = await recoverStaleQueueJobs();
    if (jobs.some((j) => j.status === 'queued')) {
      void processHeadlessQueue();
    }
    return { jobs };
  },

  QUEUE_ADD: async (msg) => {
    const job = await enqueueHeadlessJob(msg.urlOrId, msg.title, msg.channelName);
    const jobs = await loadQueueJobs();
    return { ok: Boolean(job), job, jobs };
  },

  QUEUE_ADD_BATCH: async (msg) => {
    const added = await enqueueHeadlessBatch(msg.items);
    const jobs = await loadQueueJobs();
    return { ok: added.length > 0, addedCount: added.length, jobs };
  },

  QUEUE_ADD_OPEN_TABS: async (msg) => {
    const ytTabs = await chrome.tabs.query({
      url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
    });
    const existingEntries = msg.onlyUnsaved !== false ? getActiveEntries(await getAllEntries()) : [];
    const savedIds = new Set(existingEntries.map((e) => e.videoId));
    const seenVid = new Set<string>();
    const batchItems: Array<{ urlOrId: string; title?: string; channelName?: string }> = [];
    let skippedSavedCount = 0;

    for (const tab of ytTabs) {
      if (!tab.url || tab.url.includes('cm_headless=1')) continue;
      const vid = extractYouTubeVideoId(tab.url);
      if (!vid || seenVid.has(vid)) continue;
      seenVid.add(vid);
      if (savedIds.has(vid)) {
        skippedSavedCount += 1;
        continue;
      }
      batchItems.push({
        urlOrId: vid,
        title: tab.title?.replace(/\s*-\s*YouTube$/, '').trim() || undefined,
      });
    }

    const added = await enqueueHeadlessBatch(batchItems);
    const jobs = await loadQueueJobs();
    return {
      ok: true,
      queuedCount: added.length,
      skippedSavedCount,
      jobs,
    };
  },

  QUEUE_REMOVE: async (msg) => {
    addActivityLog('queue', 'warn', 'Cancelled / removed from queue', msg.videoId);
    // Drop the stored job first: once the run below stops and leaves the in-flight set, a
    // stale-job recovery must not find it still stored as running and queue it again.
    const { next: jobs } = await mutateQueueJobs((curr) => ({
      next: curr.filter((j) => j.videoId !== msg.videoId),
      changed: true,
    }));
    // Then stop the run at whatever stage it is in (capture, AI call, before save). Its id stays
    // in the in-flight set until the run has returned, so the concurrency cap still holds.
    cancelJob(queueJobKey(msg.videoId));
    const pending = pendingHeadlessCaptures.get(msg.videoId);
    if (pending) {
      pendingHeadlessCaptures.delete(msg.videoId);
      clearTimeout(pending.timer);
      chrome.tabs.remove(pending.tabId).catch(() => {});
      pending.reject(new Error(CANCELLED_MESSAGE));
    }
    void processHeadlessQueue();
    return { ok: true, jobs };
  },

  /**
   * Cancels a persisted bulk job (#23; the stored state becomes 'cancelled', so it also holds after
   * a worker restart), or else a panel job started with a client jobId (ANALYZE_VIDEO_API,
   * DEEP_SKIP_SCAN, PLAN_WATCH_CUT).
   */
  CANCEL_JOB: async (msg) => {
    if (typeof msg.jobId !== 'string' || !msg.jobId) return { ok: false, cancelled: false };
    const persisted = await jobRunner.cancel(msg.jobId);
    if (persisted.found) {
      if (persisted.cancelled) addActivityLog('ai', 'warn', 'Cancelled by user');
      return { ok: true, cancelled: persisted.cancelled };
    }
    const cancelled = cancelJob(clientJobKey(msg.jobId));
    if (cancelled) addActivityLog('ai', 'warn', 'Cancelled by user');
    return { ok: true, cancelled };
  },

  QUEUE_CLEAR_DONE: async () => {
    const { next: jobs } = await mutateQueueJobs((curr) => ({
      next: curr.filter(
        (j) =>
          j.status === 'queued' ||
          j.status === 'fetching_transcript' ||
          j.status === 'analyzing'
      ),
      changed: true,
    }));
    return { ok: true, jobs };
  },

  HEADLESS_TRANSCRIPT_CAPTURED: async (msg, { sender }) => {
    const accepted = resolvePendingHeadlessCapture(msg.videoId, sender.tab?.id, {
      meta: msg.meta,
      transcript: msg.transcript,
      youtubeChapters: msg.youtubeChapters,
      error: msg.error,
    });
    return { ok: accepted };
  },
} satisfies PartialHandlerRegistry;
