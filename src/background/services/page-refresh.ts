import { HOME_RADAR_KEY } from '../../shared/home-radar';
import { watchlistScopeChanged } from '../../shared/watchlist-scope';

type Changes = Record<string, chrome.storage.StorageChange>;

// Storage events include both versions of every changed value. Only a trusted
// extension context can inspect them. Tabs fetch their own filtered projection.
export async function refreshPageViews(changes: Changes): Promise<void> {
  const badges = watchlistScopeChanged(changes);
  const home = !!(changes[HOME_RADAR_KEY] || changes.chaptermind_settings ||
    Object.keys(changes).some(key => key.startsWith('cm.discovery.')));
  if (!badges && !home) return;
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
  await Promise.all(tabs.map(async tab => {
    if (tab.id === undefined || tab.incognito || !tab.url) return;
    let url: URL;
    try { url = new URL(tab.url); } catch { return; }
    if (url.origin !== 'https://www.youtube.com' || url.searchParams.has('cm_headless')) return;
    if (!badges && url.pathname !== '/') return;
    const type = badges ? 'WATCHLIST_REFRESH' : 'HOME_REFRESH';
    await chrome.tabs.sendMessage(tab.id, { type }, { frameId: 0 }).catch(() => {});
  }));
}

export function registerPageRefresh(): void {
  const local = chrome.storage.local;
  // Install at every worker start, including extension reloads.
  void local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {
    console.error('ChapterMind could not restrict local extension storage.');
  });
  local.onChanged?.addListener(changes => { void refreshPageViews(changes); });
}
