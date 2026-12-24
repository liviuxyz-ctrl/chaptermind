/** Pinned spans store (#21). */

import {
  MAX_PROTECTED_VIDEOS,
  PROTECTED_SPANS_STORAGE_KEY,
  getVideoProtectedSpans,
  sanitizeProtectedStore,
  setSpanProtected,
  type ProtectedSpan,
  type ProtectedSpanStore,
} from '../../shared/protected-spans';
import { fingerprint } from '../../shared/account-providers';
import { markSignedEdit } from '../../shared/account-edits';
import { currentOwner, syncStateKey } from '../../shared/account-trash';
import { checkedPins, isVideo, pinsVersion, removalKey, type PinIntent, type WatchState } from '../../shared/account-watch';

// #21: pinned spans per video. Writes are serialised so concurrent pins never lose each other.
let protectedSpansWrite: Promise<unknown> = Promise.resolve();

export async function loadProtectedStore(): Promise<ProtectedSpanStore> {
  const stored = await chrome.storage.local.get(PROTECTED_SPANS_STORAGE_KEY);
  return sanitizeProtectedStore(stored[PROTECTED_SPANS_STORAGE_KEY]);
}

type Removals = Record<string, PinIntent>;

async function persist(store: ProtectedSpanStore, videoId: string, intent?: PinIntent,
    previous?: ProtectedSpan[]): Promise<ProtectedSpan[]> {
  const removals: Removals = { ...(await chrome.storage.local.get(removalKey))[removalKey] };
  delete removals[videoId];
  if (intent) removals[videoId] = intent;
  // Dropping an old intent can only require a review, never authorize a removal.
  for (const id of Object.keys(removals).slice(0, -MAX_PROTECTED_VIDEOS)) delete removals[id];
  const spans = getVideoProtectedSpans(store, videoId);
  const fields: Record<string, unknown> = { [PROTECTED_SPANS_STORAGE_KEY]: store, [removalKey]: removals };
  try {
    Object.assign(fields, await markSignedEdit({
      area: 'pins', id: videoId, before: previous ? await pinsVersion(previous) : 'download',
      after: previous ? await pinsVersion(spans) : '', empty: previous?.length === 0,
    }));
  } catch { /* Unrecognized older pins remain local. */ }
  await chrome.storage.local.set(fields);
  const update = { type: 'PROTECTED_SPANS_UPDATED' as const, videoId, spans };
  chrome.runtime.sendMessage(update).catch(() => {});
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  for (const tab of tabs) {
    if (tab.id) chrome.tabs.sendMessage(tab.id, update).catch(() => {});
  }
  return spans;
}

async function removed(videoId: string): Promise<PinIntent | undefined> {
  const owner = await currentOwner();
  if (!owner || !isVideo(videoId)) return;
  const key = syncStateKey(owner);
  const state: { watch?: WatchState } | undefined = (await chrome.storage.local.get(key))[key];
  const stamp = state?.watch?.pins?.[videoId];
  if (stamp?.revision) return { account: await fingerprint([owner]), revision: stamp.revision };
}

export function updateProtectedSpan(videoId: string, span: ProtectedSpan, on: boolean): Promise<ProtectedSpan[]> {
  const run = protectedSpansWrite.then(async () => {
    const before = await loadProtectedStore();
    const store = setSpanProtected(before, videoId, span, on);
    const last = !on && getVideoProtectedSpans(before, videoId).length && !getVideoProtectedSpans(store, videoId).length;
    return persist(store, videoId, last ? await removed(videoId) : undefined,
      getVideoProtectedSpans(before, videoId));
  });
  protectedSpansWrite = run.catch(() => {});
  return run;
}

/** Use the same queue as a pin click. Decline a full cache or changed video
 * instead of replacing another video's protections or overwriting an edit. */
export function replaceProtectedSpans(owner: string, videoId: string, previous: string,
    spans: ProtectedSpan[]): Promise<ProtectedSpan[]> {
  const run = protectedSpansWrite.then(async () => {
    if (!owner || !isVideo(videoId)) throw new Error('Invalid video');
    const next = checkedPins(spans);
    const store = await loadProtectedStore();
    if (await pinsVersion(getVideoProtectedSpans(store, videoId)) !== previous || await currentOwner() !== owner)
      throw new Error('conflict');
    if (!next.length) delete store[videoId];
    else {
      if (!Object.hasOwn(store, videoId) && Object.keys(store).length >= MAX_PROTECTED_VIDEOS)
        throw new Error('No room for pins');
      store[videoId] = { updatedAt: Date.now(), spans: next };
    }
    return persist(store, videoId);
  });
  protectedSpansWrite = run.catch(() => {});
  return run;
}
