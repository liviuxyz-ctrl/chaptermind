/** "Queue & Analyze" context menu, and "Snap frame (screenshot)" while the Snap frame preview is on. */

export const CONTEXT_MENU_QUEUE_ID = 'chaptermind-queue-video';
/**
 * Snap frame (preview) screenshot path. Picking a context-menu item grants `activeTab` for the tab,
 * which is what chrome.tabs.captureVisibleTab needs. YouTube shows its own menu when the player is
 * right-clicked once, so the item is also on the page around the player.
 */
export const CONTEXT_MENU_SNAP_FRAME_ID = 'chaptermind-snap-frame';
export const SNAP_FRAME_MENU_TITLE = 'ChapterMind: Snap frame (screenshot)';

function ignoreError() {
  void chrome.runtime.lastError;
}

/** Adds or removes the Snap frame item to match the `frameArtifactsEnabled` setting. */
export function syncSnapFrameMenu(enabled: boolean) {
  if (!chrome.contextMenus) return;
  if (!enabled) {
    chrome.contextMenus.remove(CONTEXT_MENU_SNAP_FRAME_ID, ignoreError);
    return;
  }
  chrome.contextMenus.create(
    {
      id: CONTEXT_MENU_SNAP_FRAME_ID,
      title: SNAP_FRAME_MENU_TITLE,
      contexts: ['page', 'video'],
      documentUrlPatterns: ['https://www.youtube.com/watch*'],
    },
    ignoreError // "duplicate id" when it is already there
  );
}

export function ensureContextMenus(snapFrameEnabled?: () => Promise<boolean>) {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    ignoreError();
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_QUEUE_ID,
        title: 'ChapterMind: Queue & Analyze (Headless)',
        contexts: ['link', 'image', 'page', 'video'],
        documentUrlPatterns: ['https://www.youtube.com/*'],
      },
      ignoreError
    );
    void snapFrameEnabled?.()
      .then((on) => {
        if (on) syncSnapFrameMenu(true);
      })
      .catch(() => {});
  });
}
