export const syncOwnerKey = 'cm.sync.active-owner';
export const syncStateKey = (owner: string) => 'cm.sync.1.' + owner;

const prefix = syncStateKey('');

/** A sign-in cannot reassign a profile's unpartitioned videos, topics or provider settings. */
export async function belongsToAccount(owner: string): Promise<boolean> {
  if (!owner || !chrome.storage.local) return false;
  const local = chrome.storage.local;
  const current: unknown = (await local.get(syncOwnerKey))[syncOwnerKey];
  if (current != null && current !== owner) return false;

  // Older builds could replace the active owner via the sign-in checkbox. A second owner
  // stamp is enough to quarantine that mixed profile, even when the active id now matches.
  const keys = typeof local.getKeys === 'function' ? await local.getKeys() : Object.keys(await local.get(null));
  return !keys.some(key => key.startsWith(prefix) && key !== syncStateKey(owner));
}
