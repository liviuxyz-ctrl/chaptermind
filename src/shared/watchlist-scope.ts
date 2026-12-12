import { ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY } from './spaces';

// IndexedDB writes don't trigger chrome.storage events. Publish an opaque revision
// so open badge views can forget scores even when the set of video IDs is unchanged.
export const WATCHLIST_REVISION_KEY = 'chaptermind_watchlist_revision_v1';

export function watchlistScopeChanged(changes: Record<string, chrome.storage.StorageChange>): boolean {
  return !!(changes[ACTIVE_SPACE_STORAGE_KEY] || changes[SPACES_STORAGE_KEY] || changes[WATCHLIST_REVISION_KEY]);
}

export function observeWatchlistScope(invalidate: () => void): void {
  chrome.storage.local.onChanged.addListener((changes) => {
    if (watchlistScopeChanged(changes)) {
      invalidate();
    }
  });
}
