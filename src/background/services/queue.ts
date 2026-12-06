/** Headless analysis queue: persisted jobs, serialised mutations, keepalive, runner. */

import type { QueueJob } from '../../shared/types';
import { fetchSponsorBlockSegments } from '../../shared/sponsorblock';
import { extractYouTubeVideoId } from '../../shared/youtube-url';
import { getActiveEntries, getAllEntries } from '../../shared/kb-storage';
import { addActivityLog } from './logs';
import { loadSettings } from './settings-store';
import { analyzeAndSave } from './analysis';
import {
  fetchWatchPageDataHeadless,
  captureViaHeadlessTab,
  tryCaptureFromExistingYouTubeTab,
} from './capture';
import { getInFlightQueueVideoIds } from '../state';

const inFlightQueueVideoIds = getInFlightQueueVideoIds();

export const QUEUE_JOBS_KEY = 'chaptermind_queue_jobs_v1';

export const MAX_CONCURRENT_QUEUE_JOBS = 2;
let queueStorageChain: Promise<void> = Promise.resolve();
let queueKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

export function syncQueueKeepalive() {
  if (inFlightQueueVideoIds.size > 0) {
    if (queueKeepaliveTimer === null) {
      queueKeepaliveTimer = setInterval(() => {
        chrome.runtime?.getPlatformInfo?.(() => {
          void chrome.runtime.lastError;
        });
      }, 20_000);
    }
  } else if (queueKeepaliveTimer !== null) {
    clearInterval(queueKeepaliveTimer);
    queueKeepaliveTimer = null;
  }
}

export async function loadQueueJobs(): Promise<QueueJob[]> {
  try {
    const res = await chrome.storage.local.get(QUEUE_JOBS_KEY);
    const jobs = res[QUEUE_JOBS_KEY];
    return Array.isArray(jobs) ? (jobs as QueueJob[]) : [];
  } catch {
    return [];
  }
}

export async function saveQueueJobs(jobs: QueueJob[]): Promise<void> {
  await chrome.storage.local.set({ [QUEUE_JOBS_KEY]: jobs });
}

export function mutateQueueJobs<T = undefined>(
  mutator: (jobs: QueueJob[]) => { next: QueueJob[]; changed?: boolean; result?: T }
): Promise<{ next: QueueJob[]; result: T | undefined }> {
  const run = queueStorageChain.then(async () => {
    const current = await loadQueueJobs();
    const { next, changed = true, result } = mutator(current);
    if (changed) {
      await saveQueueJobs(next);
      await broadcastQueueUpdated(next);
    }
    return { next, result };
  });
  queueStorageChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export async function broadcastQueueUpdated(jobs?: QueueJob[]): Promise<void> {
  const nextJobs = jobs ?? (await loadQueueJobs());
  const kbVideoIds = getActiveEntries(await getAllEntries()).map((e) => e.videoId);
  chrome.runtime
    .sendMessage({ type: 'QUEUE_UPDATED', jobs: nextJobs, kbVideoIds })
    .catch(() => {});
  const ytTabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
  for (const t of ytTabs) {
    if (t.id) {
      chrome.tabs
        .sendMessage(t.id, { type: 'QUEUE_UPDATED', jobs: nextJobs, kbVideoIds })
        .catch(() => {});
    }
  }
}

export async function recoverStaleQueueJobs(): Promise<QueueJob[]> {
  const now = Date.now();
  const { next } = await mutateQueueJobs((jobs) => {
    let changed = false;
    const updated = jobs.map((job) => {
      const isRunning = job.status === 'fetching_transcript' || job.status === 'analyzing';
      if (!isRunning) return job;
      const notRunningInWorker = !inFlightQueueVideoIds.has(job.videoId);
      const staleTimeout = now - (job.updatedAt || job.addedAt) > 90_000;
      if (notRunningInWorker || staleTimeout) {
        changed = true;
        addActivityLog('queue', 'warn', 'Recovered stale job -> queued', job.videoId);
        return { ...job, status: 'queued' as const, error: undefined, updatedAt: now };
      }
      return job;
    });
    return { next: updated, changed };
  });
  return next;
}

export async function updateQueueJob(
  videoId: string,
  patch: Partial<QueueJob>
): Promise<QueueJob[]> {
  const { next } = await mutateQueueJobs((jobs) => ({
    next: jobs.map((j) =>
      j.videoId === videoId ? { ...j, ...patch, updatedAt: Date.now() } : j
    ),
    changed: true,
  }));
  return next;
}

export async function enqueueHeadlessBatch(
  items: Array<{ urlOrId: string; title?: string; channelName?: string }>
): Promise<QueueJob[]> {
  if (items.length === 0) return [];
  const { result: addedOrActive } = await mutateQueueJobs<QueueJob[]>((jobs) => {
    let working = [...jobs];
    const added: QueueJob[] = [];

    for (const item of items) {
      const clean = item.urlOrId.trim();
      const videoId = /^[A-Za-z0-9_-]{11}$/.test(clean) ? clean : extractYouTubeVideoId(clean);
      if (!videoId) continue;

      const activeExisting = working.find(
        (j) =>
          j.videoId === videoId &&
          (j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing')
      );
      if (activeExisting) {
        added.push(activeExisting);
        continue;
      }

      const now = Date.now();
      const job: QueueJob = {
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: item.title?.trim() || `YouTube Video (${videoId})`,
        channelName: item.channelName,
        status: 'queued',
        addedAt: now,
        updatedAt: now,
      };
      working = [job, ...working.filter((j) => j.videoId !== videoId)].slice(0, 30);
      added.push(job);
    }

    return { next: working, changed: added.length > 0, result: added };
  });

  if ((addedOrActive?.length ?? 0) > 0) {
    addActivityLog(
      'queue',
      'info',
      `Queued ${addedOrActive!.length} video(s)`,
      addedOrActive!.length === 1 ? addedOrActive![0]?.videoId : undefined
    );
    void processHeadlessQueue();
  }
  return addedOrActive ?? [];
}

export async function enqueueHeadlessJob(
  urlOrId: string,
  title?: string,
  channelName?: string
): Promise<QueueJob | null> {
  const res = await enqueueHeadlessBatch([{ urlOrId, title, channelName }]);
  return res[0] ?? null;
}

export async function runSingleHeadlessJob(videoId: string): Promise<void> {
  const startedAt = Date.now();
  try {
    await updateQueueJob(videoId, { status: 'fetching_transcript', error: undefined });
    const settings = await loadSettings();

    const fromOpenTab = await tryCaptureFromExistingYouTubeTab(videoId);
    let capture = fromOpenTab ?? (await fetchWatchPageDataHeadless(videoId));
    if (fromOpenTab) {
      addActivityLog(
        'transcript',
        'info',
        `Captured ${fromOpenTab.transcript.length} cues from open tab`,
        videoId
      );
    } else if (capture.transcript.length > 0) {
      addActivityLog(
        'transcript',
        'info',
        `Watch-HTML fast path extracted ${capture.transcript.length} cues`,
        videoId
      );
    }
    if (capture.meta?.title) {
      await updateQueueJob(videoId, {
        title: capture.meta.title,
        channelName: capture.meta.channelName,
      });
    }

    if (!capture.meta || capture.transcript.length === 0) {
      addActivityLog('transcript', 'info', 'Opening silent &cm_headless=1 tab...', videoId);
      const tabCapture = await captureViaHeadlessTab(videoId);
      capture = {
        meta: tabCapture.meta ?? capture.meta,
        transcript:
          tabCapture.transcript.length > 0 ? tabCapture.transcript : capture.transcript,
        youtubeChapters:
          tabCapture.youtubeChapters.length > 0
            ? tabCapture.youtubeChapters
            : capture.youtubeChapters,
        error: tabCapture.error ?? capture.error,
      };
      if (capture.transcript.length > 0) {
        addActivityLog(
          'transcript',
          'info',
          `Headless tab captured ${capture.transcript.length} cues`,
          videoId
        );
      }
    }

    if (!capture.meta || capture.transcript.length === 0) {
      throw new Error(capture.error || 'No captions/transcript available for this video.');
    }

    await updateQueueJob(videoId, {
      status: 'analyzing',
      title: capture.meta.title,
      channelName: capture.meta.channelName,
    });

    const sponsorSegments = settings.sponsorBlockEnabled
      ? await fetchSponsorBlockSegments(videoId, settings.usePrivacyPrefix)
      : [];
    // #18: same pipeline as ANALYZE_VIDEO_API (strict 'analysis' schema, same settings honoured).
    const entry = await analyzeAndSave(
      settings,
      {
        meta: capture.meta,
        transcript: capture.transcript,
        youtubeChapters: capture.youtubeChapters,
        sponsorSegments,
      },
      { logScope: 'queue', startedAt }
    );

    await updateQueueJob(videoId, {
      status: 'done',
      title: entry.title,
      channelName: entry.channelName,
      chapterCount: entry.chapters.length,
      entityCount: entry.entities.length,
      error: undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addActivityLog('queue', 'error', message, videoId);
    await updateQueueJob(videoId, { status: 'error', error: message });
  }
}

export async function processHeadlessQueue(): Promise<void> {
  if (inFlightQueueVideoIds.size >= MAX_CONCURRENT_QUEUE_JOBS) return;

  const jobs = await recoverStaleQueueJobs();
  const candidates = [...jobs]
    .reverse()
    .filter((j) => j.status === 'queued' && !inFlightQueueVideoIds.has(j.videoId));

  for (const job of candidates) {
    if (inFlightQueueVideoIds.size >= MAX_CONCURRENT_QUEUE_JOBS) break;
    inFlightQueueVideoIds.add(job.videoId);
    syncQueueKeepalive();
    void runSingleHeadlessJob(job.videoId).finally(() => {
      inFlightQueueVideoIds.delete(job.videoId);
      syncQueueKeepalive();
      void processHeadlessQueue();
    });
  }
}
