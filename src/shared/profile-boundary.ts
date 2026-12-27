export const syncOwnerKey = 'cm.sync.active-owner';
export const syncStateKey = (owner: string) => 'cm.sync.1.' + owner;

/** Verify that an in-flight operation still belongs to the profile's active signed-in account. */
export async function belongsToAccount(owner: string): Promise<boolean> {
  if (!owner || !chrome.storage.local) return false;
  const current: unknown = (await chrome.storage.local.get(syncOwnerKey))[syncOwnerKey];
  return current == null || current === owner;
}
