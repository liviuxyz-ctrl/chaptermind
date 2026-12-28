/**
 * Service-worker entry (bundled by scripts/build.mjs). Bootstrap only: every listener is registered
 * synchronously at the top level (MV3), and start-up work runs once per worker start. Message
 * handling lives in ./router and ./handlers; shared logic in ./services.
 */
import type { RuntimeMessage } from '../shared/types';
import { extractYouTubeVideoId } from '../shared/youtube-url';
import { evaluateSenderPolicy } from '../shared/sender-policy';
import { RAG_OUTBOX_ALARM, kbSync, scheduleRagOutboxDrain } from './services/kb-sync';
import { recoverStaleQueueJobs, enqueueHeadlessJob, processHeadlessQueue } from './services/queue';
import { closeOrphanedHeadlessTabs } from './services/capture';
import { CONTEXT_MENU_QUEUE_ID, CONTEXT_MENU_SNAP_FRAME_ID, ensureContextMenus } from './services/context-menus';
import { loadSettings, saveSettings } from './services/settings-store';
import { hasWebTabAccess } from './services/bridge-store';
import { createFrameArtifactFromScreenshot } from './handlers/frame-artifact';
import { JOBS_ALARM } from './services/job-runner';
import { jobRunner } from './services/bulk-jobs';
import { getPendingHeadlessCaptures } from './state';
import { dispatch } from './router';

// Keep local credentials out of content scripts on every service worker startup.
void chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });

const pendingHeadlessCaptures = getPendingHeadlessCaptures();

const EXTENSION_ORIGIN = chrome.runtime.getURL('');

async function checkWebTabAccess() {
  const settings = await loadSettings();
  if (settings.webTabsEnabled && !(await hasWebTabAccess())) {
    await saveSettings({}, { webTabsEnabled: false });
  }
}

// Revoking site access in Chrome must also retire an open handoff and its menu actions.
chrome.permissions?.onRemoved?.addListener(() => void checkWebTabAccess().catch(() => {}));
void checkWebTabAccess().catch(() => {});

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === CONTEXT_MENU_SNAP_FRAME_ID) {
      if (typeof tab?.id === 'number') snapFrameFromMenu(tab.id);
      return;
    }
    if (info.menuItemId !== CONTEXT_MENU_QUEUE_ID) return;
    const rawUrl = info.linkUrl || info.pageUrl || tab?.url || '';
    const videoId = extractYouTubeVideoId(rawUrl);
    if (!videoId) return;
    const fallbackTitle = !info.linkUrl && tab?.title ? tab.title.replace(/\s*-\s*YouTube$/, '') : undefined;
    void enqueueHeadlessJob(videoId, fallbackTitle);
  });
}

/** Whether the Snap frame preview is on (the right-click item exists only then). */
const snapFrameEnabled = () => loadSettings().then((s) => s.frameArtifactsEnabled === true);

/**
 * Snap frame (screenshot) from the right-click menu. The click granted activeTab for this tab, so
 * captureVisibleTab is allowed. The side panel is opened in the same click (sidePanel.open needs
 * the user gesture) and gets the result as FRAME_SNAP_RESULT.
 */
function snapFrameFromMenu(tabId: number) {
  chrome.sidePanel?.open?.({ tabId })?.catch?.(() => {});
  void (async () => {
    // Let the native menu close so it is not in the screenshot.
    await new Promise((r) => setTimeout(r, 200));
    chrome.runtime.sendMessage({ type: 'FRAME_SNAP_STARTED' }).catch(() => {});
    const reply = await createFrameArtifactFromScreenshot(tabId).catch((err: unknown) => ({
      ok: false as const,
      code: 'encode-failed',
      error: err instanceof Error ? err.message : String(err),
    }));
    // A side panel opened by this click may still be loading: retry while nobody is listening.
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await chrome.runtime.sendMessage({ type: 'FRAME_SNAP_RESULT', reply });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((closedTabId) => {
    void chrome.storage.session.remove('cm.playback.' + closedTabId).catch(() => {});
    for (const [videoId, pending] of pendingHeadlessCaptures.entries()) {
      if (pending.tabId === closedTabId) {
        pendingHeadlessCaptures.delete(videoId);
        clearTimeout(pending.timer);
        pending.reject(new Error('Background capture tab was closed before transcript finished.'));
      }
    }
  });
}

chrome.runtime.onInstalled?.addListener(() => {
  ensureContextMenus(snapFrameEnabled);
});

// Capture tabs left by an earlier worker are closed first, so the re-queued jobs below never run
// next to the tab their previous attempt opened (see closeOrphanedHeadlessTabs).
const orphanedCaptureTabsClosed = closeOrphanedHeadlessTabs().catch(() => 0);

function resumeHeadlessQueue(): void {
  void orphanedCaptureTabsClosed
    .then(() => recoverStaleQueueJobs())
    .then((jobs) => {
      if (jobs.some((j) => j.status === 'queued')) {
        void processHeadlessQueue();
      }
    })
    .catch(() => {});
}

chrome.runtime.onStartup?.addListener(() => {
  ensureContextMenus(snapFrameEnabled);
  resumeHeadlessQueue();
});

// #17: retry queued search-index work on the alarm tick (when the "alarms" permission exists) and
// on every service-worker start (covers suspension mid-queue and the no-alarms fallback).
(chrome as { alarms?: typeof chrome.alarms }).alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === RAG_OUTBOX_ALARM) void kbSync.drainDue();
  // #23: pick up bulk jobs whose worker was killed (also done on every worker start below).
  if (alarm.name === JOBS_ALARM) void jobRunner.resume();
});
void kbSync.drainDue().finally(() => scheduleRagOutboxDrain());
void jobRunner.resume();

ensureContextMenus(snapFrameEnabled);
resumeHeadlessQueue();

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, sender, sendResponse) => {
  // Only accept messages from this extension, and only the types each sender origin may send
  // (extension pages: all; YouTube content script / AI-site bridge: their own small allow-lists).
  const decision = evaluateSenderPolicy(msg, sender, chrome.runtime.id, EXTENSION_ORIGIN);
  if (decision.action === 'ignore') return false;
  if (decision.action === 'reject') {
    sendResponse({ ok: false, error: decision.error });
    return false;
  }

  dispatch(msg, sender, decision.context)
    .then((result) => sendResponse(result))
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return true;
});
