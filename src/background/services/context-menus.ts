/** "Queue & Analyze" context menu. */

export const CONTEXT_MENU_QUEUE_ID = 'chaptermind-queue-video';

export function ensureContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_QUEUE_ID,
        title: 'ChapterMind: Queue & Analyze (Headless)',
        contexts: ['link', 'image', 'page', 'video'],
        documentUrlPatterns: ['https://www.youtube.com/*'],
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  });
}
