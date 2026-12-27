import type { KnowledgeEntry } from './types';
import { fingerprint } from './account-providers';

import { belongsToAccount, syncOwnerKey, syncStateKey } from './profile-boundary';

export { syncOwnerKey, syncStateKey };
export const syncLock = 'cm-library-sync';
const sessionKey = 'cm.sync.verified-session';

export type LibraryStamp = {
  revision: number;
  hash: string;
  momentsThrough?: number;
  momentIds?: string[];
  purgedTrash?: boolean;
  unlinked?: boolean;
  // A local purge can remove the entire video before the next account refresh.
  trash?: { at: number; revision: number };
};
export type LibraryState = {
  items: Record<string, LibraryStamp>;
  // Account records share a revision independently of consent to send this profile's other data.
  accountLibrary?: 'active' | 'paused';
  newAccountVideos?: Record<string, string>;
};

export function accountLibraryMode(
  state: LibraryState & { enabled: boolean }, owner: string, previous: unknown
): 'account' | 'profile' | 'paused' {
  // Switching to another account always starts in Account-only mode so existing local
  // videos and AI keys from the prior account are never uploaded automatically.
  if (previous && previous !== owner) return 'account';
  if (state.accountLibrary === 'paused') return 'paused';
  if (state.enabled === true) return 'profile';
  // Older builds stored the active owner on opt-in and left it in place when Pause was clicked.
  if (state.accountLibrary !== 'active' && owner === previous) return 'paused';
  return 'account';
}

export async function clearLibrarySession() {
  await chrome.storage.session?.remove?.(sessionKey);
}

/**
 * Activate `owner` as the current signed-in account for this browser profile.
 * If a different account previously used this profile, downgrade full-profile and AI sharing
 * on the incoming account so local data from the previous account is never auto-uploaded.
 */
export async function switchAccountOwner(owner: string) {
  if (!owner || !chrome.storage?.local) return;
  const current = (await chrome.storage.local.get(syncOwnerKey))[syncOwnerKey];
  if (current == null || current === owner) return;
  const run = async () => {
    const key = syncStateKey(owner);
    const saved = await chrome.storage.local.get([syncOwnerKey, key]);
    const previous = saved[syncOwnerKey];
    if (previous == null || previous === owner) return;
    const updates: Record<string, unknown> = { [syncOwnerKey]: owner };
    const existing = saved[key] as (LibraryState & { enabled?: boolean; shareAI?: boolean; enrollingAI?: boolean }) | undefined;
    if (existing?.enabled || existing?.shareAI || existing?.enrollingAI) {
      updates[key] = {
        ...existing,
        enabled: false,
        shareAI: false,
        enrollingAI: false,
        accountLibrary: existing.accountLibrary === 'paused' ? 'paused' : 'active',
      };
    }
    await chrome.storage.local.set?.(updates);
  };
  if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
    await navigator.locks.request(syncLock, run);
  } else {
    await run();
  }
}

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
  if ((await chrome.storage.local.get(syncOwnerKey))[syncOwnerKey] === binding.owner &&
      await belongsToAccount(binding.owner)) return binding.owner;
}

async function updateAccountVideoLocked(
  owner: string,
  entry: KnowledgeEntry,
  original: KnowledgeEntry | null
) {
  if (!owner || !/^[\w-]{11}$/.test(entry.videoId)) return;
  const key = syncStateKey(owner);
  const state: (LibraryState & { enabled: boolean }) | undefined = (await chrome.storage.local.get(key))[key];
  if (!state || state.enabled || state.accountLibrary !== 'active' || state.items[entry.videoId]?.revision) return;
  if (original !== null) {
    const prior = state.newAccountVideos?.[entry.videoId];
    if (!prior || prior !== await fingerprint(original)) return;
  }
  const hash = await fingerprint(entry);
  if (owner !== await currentOwner()) return;
  state.newAccountVideos ??= {};
  state.newAccountVideos[entry.videoId] = hash;
  await chrome.storage.local.set({ [key]: state });
}

// Bind newly created videos to this signed-in account, and advance the hash on subsequent
// verified updates made by the same signed-in account before the first sync uploads it.
// Do not infer consent from dates, unlinked rows, imports, sign-out or a mismatched hash.
export async function recordAccountVideo(
  owner: string,
  entry: KnowledgeEntry,
  original: KnowledgeEntry | null = null
) {
  if (!owner || !/^[\w-]{11}$/.test(entry.videoId)) return;
  await navigator.locks.request(syncLock, async () => {
    await updateAccountVideoLocked(owner, entry, original);
  });
}

export async function clearAccountVideo(owner: string, videoId: string) {
  if (!owner || !/^[\w-]{11}$/.test(videoId)) return;
  await navigator.locks.request(syncLock, async () => {
    const key = syncStateKey(owner);
    const state: (LibraryState & { enabled: boolean }) | undefined = (await chrome.storage.local.get(key))[key];
    if (!state?.newAccountVideos || !(videoId in state.newAccountVideos)) return;
    if (owner !== await currentOwner()) return;
    delete state.newAccountVideos[videoId];
    await chrome.storage.local.set({ [key]: state });
  });
}

/** Record only an explicit Trash action for an already-synced revision. Never infer one from
 * a missing IndexedDB row. Restore cancels a pending action. Keep the same lock as the panel
 * so that its progress writes cannot replace a newly recorded intent. */
export async function changeLibraryTrash(
  entry: KnowledgeEntry,
  save: () => Promise<void>,
  original?: KnowledgeEntry
) {
  const owner = await currentOwner();
  if (!owner) return save();
  const key = syncStateKey(owner);
  return navigator.locks.request(syncLock, async () => {
    if (owner !== await currentOwner()) throw new Error('Account changed. Try again.');
    const state: (LibraryState & { enabled: boolean }) | undefined = (await chrome.storage.local.get(key))[key];
    const stamp = state?.items?.[entry.videoId];
    if (!state || (!state.enabled && (state.accountLibrary !== 'active' || stamp?.unlinked)) || !stamp?.revision) {
      await save();
      if (original) await updateAccountVideoLocked(owner, entry, original).catch(() => {});
      return;
    }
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
