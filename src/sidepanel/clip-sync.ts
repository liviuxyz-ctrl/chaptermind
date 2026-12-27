import type { librarySession } from './account';
import { signedEdits } from '../shared/account-edits';
import {
  clipHash, clipIndex, clipRead, clipReceipt, clipSnapshot, clipStamps, removalsKey, withClipWrite,
  type ClipRemoval, type ClipState, type ClipStamp,
} from '../shared/account-clips';
import {
  CLIP_COLLECTION_LIMITS as limits, CLIP_COLLECTIONS_STORAGE_KEY as storageKey, type ClipCollection,
} from '../shared/clip-collections';

type Call = Awaited<ReturnType<typeof librarySession>>;
type Copy = ClipCollection | null;
type Versions = { id: string; localHash: string; remoteHash: string; revision: number };
export type ClipConflict = Versions & { local: Copy; remote: Copy };
export type ClipDecision = Versions & { keep: 'local' | 'remote' };

type Change = {
  id: string;
  revision: number;
  hash: string;
  localHash: string;
  pull?: Copy;
  sent?: boolean;
};

function matches(view: Versions, choice: ClipDecision) {
  return view.id === choice.id && view.localHash === choice.localHash && view.remoteHash === choice.remoteHash &&
    view.revision === choice.revision;
}

function plan(view: ClipConflict, base?: ClipStamp, removed?: ClipRemoval, decision?: ClipDecision) {
  if (view.localHash === view.remoteHash) return 'same';
  if (decision?.id === view.id) {
    if (!matches(view, decision)) return 'review';
    return decision.keep === 'local' ? 'send' : 'receive';
  }
  if (!base) {
    if (!view.local && !removed) return 'receive';
    if (view.local && !view.remote && view.revision === 0 && !removed) return 'send';
    return 'review';
  }
  if (base.revision === view.revision) {
    // An absent local list is not proof of an intentional deletion.
    if (!view.local && !removed?.confirmed) return 'review';
    return 'send';
  }
  if (view.local && view.localHash === base.hash && view.revision > base.revision) return 'receive';
  return 'review';
}

function sameRemoval(a?: ClipRemoval, b?: ClipRemoval) {
  return a?.hash === b?.hash && a?.confirmed === b?.confirmed;
}

/** One pass under the existing account lock. Only use the separate short clip lock for
 * the final local merge, allowing the service worker to continue editing while offline. */
export async function syncClips(call: Call, owner: string, state: ClipState, check: () => void,
    persist: (extra: Record<string, unknown>) => Promise<void>, decision?: ClipDecision) {
  const bases = new Map(clipStamps(state).map(item => [item.id, item]));
  const approved = state.accountOnly ? await signedEdits('clips', owner) : undefined;
  const snapshot = await clipSnapshot(owner);
  const local = new Map(snapshot.collections.map(item => [item.id, item]));
  const removed = new Map(snapshot.removed.map(item => [item.id, item]));
  check();
  const index = clipIndex(await call('clipIndex'));
  check();
  const changes: Change[] = [];
  const conflicts: ClipConflict[] = [];
  let count = 0, pending = 0, capacity = 0, localOnly = 0, remoteCount = index.size;
  let unavailable = false;
  const request = async (op: string, values: object) => {
    try { return await call(op, values); }
    catch (issue) {
      // Revision conflicts are per list. A lost connection, revoked grant or rate limit
      // must not trigger one more failing request for every collection this pass.
      if (!(issue instanceof Error && issue.message === 'Sync 409')) unavailable = true;
      throw issue;
    }
  };
  // Process deletes before additions so a full list on either side can make room.
  const keys = new Set([...removed.keys(), ...bases.keys(), ...local.keys(), ...index.keys()]);
  const ordered = [...keys].sort((a, b) => Number(local.has(a)) - Number(local.has(b)));
  for (const id of ordered) {
    check();
    const browser = local.get(id) ?? null;
    const intent = removed.get(id);
    const base = bases.get(id);
    const indexed = index.get(id);
    // Do not send an unlinked list identifier, even to look up a tombstone.
    if (approved && !indexed && !base && (!browser || !await approved(id, await clipHash(browser)))) {
      if (browser) localOnly++;
      continue;
    }
    const localHash = await clipHash(browser);
    if (base && indexed === base.revision && localHash === base.hash && !intent) {
      count++;
      continue;
    }
    if (unavailable) { pending++; continue; }

    try {
      check();
      const { revision, collection: remote } = clipRead(await request('clipRead', { id }), id, indexed);
      const remoteHash = await clipHash(remote);
      check();
      // Never retire a known removal on a missing index row alone. Confirm a newer tombstone.
      if (!browser && !remote && base && revision <= base.revision) throw new Error('Unconfirmed deletion');
      if (base && revision === base.revision && base.hash !== remoteHash) throw new Error('Invalid collection revision');
      const view: ClipConflict = { id, localHash, remoteHash, revision, local: browser, remote };
      const mode = plan(view, base, intent, decision);
      const reviewed = decision?.keep === 'local' && matches(view, decision);
      const automatic = !approved || reviewed || (browser
        ? await approved(id, localHash)
        : !!base && intent?.confirmed && intent.hash === base.hash);
      if (mode === 'review' || (mode === 'send' && !automatic)) {
        conflicts.push(view);
        continue;
      }
      if (mode === 'send') {
        if (!remote && browser && remoteCount >= limits.collections) { capacity++; continue; }
        // Never dispatch an edit selected from a stale menu or an obsolete conflict prompt.
        const current = await clipSnapshot(owner);
        if (!sameRemoval(intent, current.removed.find(item => item.id === id)) ||
            await clipHash(current.collections.find(item => item.id === id) ?? null) !== localHash) {
          pending++;
          continue;
        }
        if (approved && !reviewed && browser && !await (await signedEdits('clips', owner))(id, localHash)) {
          pending++;
          continue;
        }
        await call.check();
        check();
        const saved = await request('clipWrite', { id, revision, collection: browser });
        const next = clipReceipt(saved, revision);
        changes.push({ id, revision: next, hash: localHash, localHash, sent: true });
        if (!browser) --remoteCount;
        else if (!remote) ++remoteCount;
      } else {
        changes.push({ id, revision, hash: remoteHash, localHash, ...(mode === 'receive' ? { pull: remote } : {}) });
      }
    } catch {
      check();
      // A stale CAS or lost reply leaves the old stamp intact. Compare both copies again next pass.
      pending++;
    }
  }

  if (changes.length) await withClipWrite(async () => {
    check();
    const live = await clipSnapshot(owner);
    const lists = new Map(live.collections.map(item => [item.id, item]));
    const actions = new Map(live.removed.map(item => [item.id, item]));
    let apply = false, consumed = false, advanced = false;
    for (const change of changes.sort((a, b) => Number(a.pull !== null) - Number(b.pull !== null))) {
      const { id, hash, revision, pull } = change;
      const same = await clipHash(lists.get(id) ?? null) === change.localHash &&
        sameRemoval(removed.get(id), actions.get(id));
      if (!same) {
        pending++;
        // A late local edit remains dirty against exactly what was sent. Never replace that edit.
        if (!change.sent) continue;
      }
      if (same && pull !== undefined) {
        if (!pull) lists.delete(id);
        else if (!lists.has(id) && lists.size >= limits.collections) { capacity++; continue; }
        else lists.set(id, pull);
        apply = true;
      }
      if (hash) bases.set(id, { id, revision, hash });
      else bases.delete(id);
      advanced = true;
      if (same && hash) count++;
      if (same && actions.delete(id)) consumed = true;
    }
    if (!advanced) return;
    const extras: Record<string, unknown> = {};
    if (apply) extras[storageKey] = { version: 1, collections: [...lists.values()] };
    if (consumed) extras[removalsKey(owner)] = [...actions.values()];
    await call.check();
    check();
    const previous = state.stamps;
    state.stamps = [...bases.values()];
    try {
      // Store merged content and its common revisions in one chrome.storage.local update.
      await persist(extras);
    } catch (error) {
      state.stamps = previous;
      throw error;
    }
  });
  check();
  return { count, conflicts, pending, capacity, ...(state.accountOnly ? { localOnly } : {}) };
}
