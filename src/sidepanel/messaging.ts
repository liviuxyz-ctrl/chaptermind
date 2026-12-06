/** Runtime / tab messaging helpers and the YouTube-tab resolution logic. */
import type { ActiveVideoState, RuntimeMessage } from '../shared/types';
import { extractYouTubeVideoId } from '../shared/youtube-url';
import {
  activeTabId,
  videoState,
  tabStateByTabId,
  openYouTubeTabs,
  setActiveTabId,
  setOpenYouTubeTabs,
  setVideoState,
} from './store';
import { hideBanner } from './components/banner';
import { filterIncomingState, renderOpenTabsBar, renderWatchingTab } from './tabs/now';
import { renderTranscriptTab } from './tabs/transcript';

export function sendMessage<T = unknown>(msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (res && typeof res === 'object' && 'error' in res && res.error) {
        reject(new Error(String((res as { error: unknown }).error)));
        return;
      }
      resolve(res as T);
    });
  });
}

/**
 * Like sendMessage, but resolves with the reply as-is (including `{ ok: false, code, error }`)
 * so callers can branch on a reply code; rejects only when the message could not be delivered.
 */
export function sendMessageRaw<T = unknown>(msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(res as T);
    });
  });
}

export function sendTabMessage<T = unknown>(tabId: number, msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(res as T);
    });
  });
}

export async function refreshActiveVideo() {
  hideBanner();
  if (activeTabId) {
    await sendTabMessage(activeTabId, { type: 'REFRESH_VIDEO' }).catch(() => {});
  }
  await syncActiveYouTubeTab();
}

export async function resolveTargetYouTubeTabId(): Promise<number | null> {
  const targetVideoId = videoState?.meta?.videoId;
  const ytTabs = await chrome.tabs.query({
    url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
  });

  if (targetVideoId) {
    const exactCurrentWin = ytTabs.find(
      (t) => t.id === activeTabId && t.url?.includes(targetVideoId)
    );
    if (exactCurrentWin?.id) return exactCurrentWin.id;

    const exactAny = ytTabs.find((t) => t.url?.includes(targetVideoId));
    if (exactAny?.id) {
      setActiveTabId(exactAny.id);
      return exactAny.id;
    }
  }

  if (activeTabId) {
    const stillExists = ytTabs.find((t) => t.id === activeTabId);
    if (stillExists?.id) return stillExists.id;
  }

  const activeTab = ytTabs.find((t) => t.active) ?? ytTabs[0];
  if (activeTab?.id) {
    setActiveTabId(activeTab.id);
    return activeTab.id;
  }
  return null;
}

export async function refreshOpenYouTubeTabs() {
  try {
    const ytTabs = await chrome.tabs.query({
      url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
    });
    const next: typeof openYouTubeTabs = [];
    for (const tab of ytTabs) {
      if (!tab.id || !tab.url || tab.url.includes('cm_headless=1')) continue;
      const videoId = extractYouTubeVideoId(tab.url);
      if (!videoId) continue;
      const cachedTitle = tabStateByTabId.get(tab.id)?.meta?.title;
      const rawTitle =
        cachedTitle ||
        tab.title?.replace(/\s*-\s*YouTube$/, '').replace(/^\(\d+\)\s*/, '').trim() ||
        videoId;
      next.push({
        id: tab.id,
        windowId: tab.windowId,
        videoId,
        title: rawTitle,
        active: Boolean(tab.active),
      });
    }
    setOpenYouTubeTabs(next);
    renderOpenTabsBar();
  } catch {
    // ignore
  }
}

export async function openOrSeekVideo(videoId: string, seconds: number) {
  const targetSec = Math.max(0, Math.floor(seconds));
  const ytTabs = await chrome.tabs.query({
    url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
  });
  const matching = ytTabs.find((t) => t.url?.includes(videoId));
  if (matching?.id) {
    setActiveTabId(matching.id);
    await chrome.tabs.update(matching.id, { active: true }).catch(() => {});
    await sendTabMessage(matching.id, { type: 'SEEK_TO', seconds: targetSec }).catch(() => {});
    return;
  }
  await chrome.tabs.create({
    url: `https://www.youtube.com/watch?v=${videoId}&t=${targetSec}s`,
  });
}

export async function syncActiveYouTubeTab() {
  let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isHeadless = (u?: string) => Boolean(u && u.includes('cm_headless=1'));
  if (!tab?.id || !tab.url?.includes('youtube.com/watch') || isHeadless(tab.url)) {
    const ytTabs = await chrome.tabs.query({
      url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
      currentWindow: true,
    });
    tab = ytTabs.find((t) => !isHeadless(t.url)) ?? undefined;
  }
  setActiveTabId(tab?.id ?? null);

  if (!tab?.id || !tab.url?.includes('youtube.com/') || isHeadless(tab.url)) {
    setVideoState(null);
    renderWatchingTab();
    renderTranscriptTab();
    void refreshOpenYouTubeTabs();
    return;
  }

  try {
    const res = await sendTabMessage<{ state: ActiveVideoState }>(tab.id, {
      type: 'GET_ACTIVE_VIDEO_STATE',
    });
    setVideoState(filterIncomingState(res?.state ?? null));
    if (videoState) {
      tabStateByTabId.set(tab.id, videoState);
    }
  } catch {
    setVideoState(null);
  }

  renderWatchingTab();
  renderTranscriptTab();
  void refreshOpenYouTubeTabs();
}
