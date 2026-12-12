// Same-content restore is still a new target for a pending operation. Keep
// the local identity out of synced/exported entries and scoped to this browser
// session. An extension reload invalidates pending writes conservatively.
const key = (videoId: string) => 'cm.library.target.v1.' + videoId;

// Caller holds editVideo. The token can survive a suspended service worker.
export async function versionForEntry(videoId: string): Promise<string> {
  const name = key(videoId);
  const existing = (await chrome.storage.session.get(name))[name];
  if (typeof existing === 'string') return existing;
  const version = crypto.randomUUID();
  await chrome.storage.session.set({ [name]: version });
  return version;
}

// Invalidate before destructive writes under the same edit or batch lock.
// A failed write may require retrying an analysis but cannot admit a stale one.
export async function invalidateEntryVersions(videoIds: string[]): Promise<void> {
  if (videoIds.length) await chrome.storage.session.remove(videoIds.map(key));
}
