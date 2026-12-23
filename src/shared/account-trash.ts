import type { KnowledgeEntry } from './types';
import { fingerprint } from './account-providers';

export const syncOwnerKey = 'cm.sync.active-owner';
export const syncLock = 'cm-library-sync';
export const syncStateKey = (owner: string) => 'cm.sync.1.' + owner;
const sessionKey = 'cm.sync.verified-session';

export type LibraryStamp = {
  revision: number;
  hash: string;
  momentsThrough?: number;
  momentIds?: string[];
  purgedTrash?: boolean;
  // A local purge can remove the entire video before the next account refresh.
  trash?: { at: number; revision: number };
};
export type LibraryState = { items: Record<string, LibraryStamp> };

type Binding = { owner: string; expires: number; accountKey: string; version: string };

// The background Library handler can run after the user has left the panel. A remembered
// opt-in alone cannot identify a currently signed-in account. Keep the binding in session
// storage and compare it with the current grant before attributing an action to anyone.
export async function bindLibrarySession(owner: string, expires: number, accountKey: string, bearer: string) {
  const binding: Binding = { owner, expires, accountKey, version: await fingerprint([bearer]) };
  await chrome.storage.session.set({ [sessionKey]: binding });
}

export async function currentOwner(): Promise<string | undefined> {
  const binding: Binding | undefined = (await chrome.storage.session?.get(sessionKey))?.[sessionKey];
  if (!binding?.owner || binding.expires <= Date.now() || !binding.accountKey.startsWith('chaptermind.account.v1:')) return;
  const token = (await chrome.storage.session.get(binding.accountKey))[binding.accountKey];
  if (!token || await fingerprint([token]) !== binding.version) return;
  if ((await chrome.storage.local.get(syncOwnerKey))[syncOwnerKey] === binding.owner) return binding.owner;
}

/** Record only an explicit Trash action for an already-synced revision. Never infer one from
 * a missing IndexedDB row. Restore cancels a pending action. Keep the same lock as the panel
 * so that its progress writes cannot replace a newly recorded intent. */
export async function changeLibraryTrash(entry: KnowledgeEntry, save: () => Promise<void>) {
  const owner = await currentOwner();
  if (!owner) return save();
  const key = syncStateKey(owner);
  return navigator.locks.request(syncLock, async () => {
    if (owner !== await currentOwner()) throw new Error('Account changed. Try again.');
    const state: (LibraryState & { enabled: boolean }) | undefined = (await chrome.storage.local.get(key))[key];
    const stamp = state?.items?.[entry.videoId];
    if (!state?.enabled || !stamp?.revision) return save();
    const previous = stamp.trash;
    if (entry.trashedAt) stamp.trash = { at: entry.trashedAt, revision: stamp.revision };
    else delete stamp.trash;
    await chrome.storage.local.set({ [key]: state });
    try {
      await save();
    } catch (error) {
      if (previous) stamp.trash = previous;
      else delete stamp.trash;
      await chrome.storage.local.set({ [key]: state });
      throw error;
    }
  });
}
