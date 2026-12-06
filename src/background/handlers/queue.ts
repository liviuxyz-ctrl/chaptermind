/** Headless queue and capture results. */

import { extractYouTubeVideoId } from '../../shared/youtube-url';
import { getActiveEntries, getAllEntries } from '../../shared/kb-storage';
import { addActivityLog } from '../services/logs';
import { resolvePendingHeadlessCapture } from '../services/capture';
import {
  syncQueueKeepalive,
  loadQueueJobs,
  mutateQueueJobs,
  recoverStaleQueueJobs,
  enqueueHeadlessBatch,
  enqueueHeadlessJob,
  processHeadlessQueue,
} from '../services/queue';
import { getPendingHeadlessCaptures, getInFlightQueueVideoIds } from '../state';
import type { PartialHandlerRegistry } from '../router';

const pendingHeadlessCaptures = getPendingHeadlessCaptures();
const inFlightQueueVideoIds = getInFlightQueueVideoIds();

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
    const pending = pendingHeadlessCaptures.get(msg.videoId);
    if (pending) {
      pendingHeadlessCaptures.delete(msg.videoId);
      clearTimeout(pending.timer);
      chrome.tabs.remove(pending.tabId).catch(() => {});
      pending.reject(new Error('Cancelled by user.'));
    }
    inFlightQueueVideoIds.delete(msg.videoId);
    syncQueueKeepalive();
    addActivityLog('queue', 'warn', 'Cancelled / removed from queue', msg.videoId);
    const { next: jobs } = await mutateQueueJobs((curr) => ({
      next: curr.filter((j) => j.videoId !== msg.videoId),
      changed: true,
    }));
    void processHeadlessQueue();
    return { ok: true, jobs };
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
