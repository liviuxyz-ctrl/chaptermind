import type { Feedback } from './brief';
import type { InboxSnapshot } from './inbox';

export interface Review {
  spaceId: string;
  watchId: string;
  snapshotKey: string;
  input: InboxSnapshot;
  feedback: Feedback[];
  seenAt: number | null;
  reviewed?: { actionCount: number; order: 'priority' | 'newest'; ids: string[] };
  version: number;
}

export function latestAction(feedback: Feedback[]) {
  const undone = new Set(feedback.filter(f => f.action === 'undo').map(f => f.targetId));
  return feedback.slice().reverse().find(f => f.action !== 'undo' && !undone.has(f.id));
}

export type Change = Feedback | { action: 'seen'; order: 'priority' | 'newest'; ids: string[] };

// Separate origin-local database for the synthetic exercise. Never open the Library.
// Compare versions inside the write transaction so a stale tab cannot undo a newer decision.
export function storeReview(initial: Review, change?: Change): Promise<Review> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('cm-offline-morning-v1', 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.result.createObjectStore('reviews');
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('reviews', 'readwrite');
      const store = tx.objectStore('reviews');
      const key = [initial.spaceId, initial.watchId, initial.snapshotKey];
      const read = store.get(key);
      let result: Review;
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Stale review')); };
      read.onsuccess = () => {
        const saved: Review | undefined = read.result;
        if (!saved && !change) {
          store.add(initial, key);
          result = initial;
          return;
        }
        if (!saved || saved.spaceId !== initial.spaceId || saved.watchId !== initial.watchId ||
            saved.snapshotKey !== initial.snapshotKey || !Array.isArray(saved.feedback)) {
          tx.abort();
          return;
        }
        result = saved;
        if (!change) return;
        if (saved.version !== initial.version) { tx.abort(); return; }
        if (change.action === 'seen') {
          result.reviewed = { actionCount: saved.feedback.length, order: change.order, ids: change.ids };
          result.seenAt = Date.now();
        } else {
          const undo = change.action === 'undo';
          const valid = undo
            ? change.targetId && latestAction(saved.feedback)?.id === change.targetId
            : saved.input.events.some(e => e.itemId === change.itemId && e.revision === change.revision && e.feedId === change.feedId);
          if (!valid || change.spaceId !== saved.spaceId || change.watchId !== saved.watchId ||
              saved.feedback.some(f => f.id === change.id)) { tx.abort(); return; }
          result.feedback.push(change);
        }
        result.version++;
        store.put(result, key);
      };
    };
  });
}
