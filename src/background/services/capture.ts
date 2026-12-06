/** Headless transcript capture: watch-page fast path, open-tab capture, silent capture tab. */

import type { Chapter, TranscriptCue, VideoMetadata } from '../../shared/types';
import { parseJson3Transcript, parseXmlTranscript } from '../../shared/transcript';
import { extractYouTubeVideoId } from '../../shared/youtube-url';
import { FETCH_TIMEOUTS, fetchTextWithTimeout } from '../../shared/fetch-timeout';
import { isExpectedHeadlessSender } from '../../shared/sender-policy';
import { type HeadlessCaptureResult, getPendingHeadlessCaptures } from '../state';
import { JobCancelledError } from './jobs';

const pendingHeadlessCaptures = getPendingHeadlessCaptures();

/** Query marker of the silent capture tabs (the content script mutes and pauses those). */
export const HEADLESS_URL_PARAM = 'cm_headless';

/**
 * Capture tabs this worker opened and has not closed yet. The pending map, its 45 s timer and this
 * set live only as long as the worker: when it stops mid-capture (extension reload, worker killed)
 * nothing is left to close the tab, so the next worker start closes it (closeOrphanedHeadlessTabs).
 */
const ownedHeadlessTabIds = new Set<number>();

function closeHeadlessTab(tabId: number): void {
  ownedHeadlessTabIds.delete(tabId);
  chrome.tabs.remove(tabId).catch(() => {});
}

/** True for a youtube.com URL opened as a silent capture tab (`cm_headless=1`). */
export function isHeadlessCaptureUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.hostname === 'www.youtube.com' && u.searchParams.get(HEADLESS_URL_PARAM) === '1';
  } catch {
    return false;
  }
}

/**
 * Closes capture tabs no capture of this worker owns: left over by an earlier worker (extension
 * reload or worker stop during a capture) or brought back by session restore. Each is a full
 * YouTube page that nothing would ever close, and the re-queued job opens a new one, so without
 * this every reload during a queue run added up to MAX_CONCURRENT_QUEUE_JOBS tabs. Call on worker
 * start, before the queue runs. Returns the number of tabs closed.
 */
export async function closeOrphanedHeadlessTabs(
  tabs: Pick<typeof chrome.tabs, 'query' | 'remove'> = chrome.tabs
): Promise<number> {
  const list = await tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => [] as chrome.tabs.Tab[]);
  let closed = 0;
  for (const tab of list) {
    if (tab.id === undefined || ownedHeadlessTabIds.has(tab.id)) continue;
    if (!isHeadlessCaptureUrl(tab.url) && !isHeadlessCaptureUrl(tab.pendingUrl)) continue;
    await tabs.remove(tab.id).then(
      () => {
        closed += 1;
      },
      () => {}
    );
  }
  return closed;
}

export function extractBalancedJsonAfter(text: string, marker: string): unknown | null {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf('{', idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export async function fetchWatchPageDataHeadless(videoId: string): Promise<HeadlessCaptureResult> {
  try {
    // One deadline covers the request and the (large) body read.
    const { response: res, text: html } = await fetchTextWithTimeout(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
      {},
      FETCH_TIMEOUTS.medium,
      fetch,
      'YouTube watch page'
    );
    if (!res.ok) {
      return { meta: null, transcript: [], youtubeChapters: [] };
    }
    const playerResp = extractBalancedJsonAfter(html, 'ytInitialPlayerResponse =') as {
      videoDetails?: {
        videoId?: string;
        title?: string;
        author?: string;
        channelId?: string;
        lengthSeconds?: string;
        shortDescription?: string;
      };
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{
            baseUrl?: string;
            languageCode?: string;
            kind?: string;
          }>;
        };
      };
    } | null;

    if (!playerResp?.videoDetails) {
      return { meta: null, transcript: [], youtubeChapters: [] };
    }

    const vd = playerResp.videoDetails;
    const durationSec = Math.max(0, Number(vd.lengthSeconds ?? 0) || 0);
    const meta: VideoMetadata = {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: vd.title?.trim() || `YouTube Video (${videoId})`,
      channelName: vd.author?.trim() || 'Unknown channel',
      channelUrl: vd.channelId ? `https://www.youtube.com/channel/${vd.channelId}` : '',
      durationSec,
      description: vd.shortDescription ?? '',
    };

    const tracks = playerResp.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const preferred =
      tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr') ??
      tracks.find((t) => t.languageCode?.startsWith('en')) ??
      tracks[0];

    let transcript: TranscriptCue[] = [];
    if (preferred?.baseUrl) {
      const json3Url = `${preferred.baseUrl}${preferred.baseUrl.includes('?') ? '&' : '?'}fmt=json3`;
      const cap = await fetchTextWithTimeout(json3Url, {}, FETCH_TIMEOUTS.medium, fetch, 'YouTube captions').catch(
        () => null
      );
      if (cap?.response.ok) {
        const body = cap.text;
        if (body.trim()) {
          try {
            transcript = parseJson3Transcript(JSON.parse(body));
          } catch {
            transcript = parseXmlTranscript(body);
          }
        }
      }
    }

    return { meta, transcript, youtubeChapters: [] };
  } catch {
    return { meta: null, transcript: [], youtubeChapters: [] };
  }
}

export function resolvePendingHeadlessCapture(
  videoId: string,
  senderTabId: number | undefined,
  result: HeadlessCaptureResult
): boolean {
  const pending = pendingHeadlessCaptures.get(videoId);
  // S-10: only the tab opened for this capture may resolve it.
  if (!pending || !isExpectedHeadlessSender(pending.tabId, senderTabId)) return false;
  pendingHeadlessCaptures.delete(videoId);
  clearTimeout(pending.timer);
  closeHeadlessTab(pending.tabId);
  pending.resolve(result);
  return true;
}

/** With a signal, a cancel at any point (even while the tab is being created) closes the tab and rejects. */
export async function captureViaHeadlessTab(
  videoId: string,
  signal?: AbortSignal
): Promise<HeadlessCaptureResult> {
  if (signal?.aborted) throw new JobCancelledError();
  const existing = pendingHeadlessCaptures.get(videoId);
  if (existing) {
    clearTimeout(existing.timer);
    pendingHeadlessCaptures.delete(videoId);
    closeHeadlessTab(existing.tabId);
  }

  const tab = await chrome.tabs.create({
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&${HEADLESS_URL_PARAM}=1`,
    active: false,
  });

  if (!tab.id) {
    throw new Error('Could not open background capture tab.');
  }
  const tabId = tab.id;
  ownedHeadlessTabIds.add(tabId);
  await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
  if (signal?.aborted) {
    closeHeadlessTab(tabId);
    throw new JobCancelledError();
  }

  return await new Promise<HeadlessCaptureResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHeadlessCaptures.delete(videoId);
      closeHeadlessTab(tabId);
      reject(new Error('Timed out waiting for headless YouTube transcript extraction.'));
    }, 45_000);

    const pending = { tabId, resolve, reject, timer };
    pendingHeadlessCaptures.set(videoId, pending);
    signal?.addEventListener(
      'abort',
      () => {
        if (pendingHeadlessCaptures.get(videoId) !== pending) return; // settled or replaced
        pendingHeadlessCaptures.delete(videoId);
        clearTimeout(timer);
        closeHeadlessTab(tabId);
        reject(new JobCancelledError());
      },
      { once: true }
    );
  });
}

export async function tryCaptureFromExistingYouTubeTab(
  videoId: string
): Promise<HeadlessCaptureResult | null> {
  const ytTabs = await chrome.tabs
    .query({ url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'] })
    .catch(() => []);
  for (const tab of ytTabs) {
    if (!tab.id || !tab.url || tab.url.includes('cm_headless=1')) continue;
    if (extractYouTubeVideoId(tab.url) !== videoId) continue;
    try {
      const res = (await chrome.tabs.sendMessage(tab.id, {
        type: 'GET_ACTIVE_VIDEO_STATE',
      })) as
        | { state?: { meta?: VideoMetadata | null; transcript?: TranscriptCue[]; youtubeChapters?: Chapter[] } }
        | undefined;
      const st = res?.state;
      if (st?.meta?.videoId === videoId && Array.isArray(st.transcript) && st.transcript.length > 0) {
        return {
          meta: st.meta,
          transcript: st.transcript,
          youtubeChapters: st.youtubeChapters ?? [],
        };
      }
    } catch {
      // ignore unresponsive tab
    }
  }
  return null;
}
