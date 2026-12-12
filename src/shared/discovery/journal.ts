import { buildBrief, type BriefInput, type Feedback } from './brief';
import { latestAction, type Change } from './reviews';

export interface Journal {
  input: BriefInput;
  feedback: Feedback[];
  version: number;
  readOnly?: { previouslyReviewed: boolean; reviewedAt?: string };
  reviewed?: { order: 'priority' | 'newest'; ids: string[]; titles: string[]; actionCount: number; reviewedAt?: string };
}

interface Morning {
  key: string;
  input: BriefInput;
  receipts: NonNullable<Journal['reviewed']>[];
}

// One small record for the two synthetic mornings. Both share the same write fence.
interface Timeline {
  mornings: Morning[];
  feedback: Feedback[];
  version: number;
}

function applyChange(day: Morning, timeline: Timeline, change: Change) {
  const { input } = day;
  const { feedback } = timeline;
  const brief = buildBrief({ ...input, feedback });
  if (change.action === 'seen') {
    const { order, ids } = change;
    if (order !== 'priority' && order !== 'newest') throw new Error('Invalid order');
    const stories = order === 'priority' ? brief.ranked : brief.newest;
    if (!Array.isArray(ids) || ids.length !== stories.length || stories.some((s, i) => s.id !== ids[i])) {
      throw new Error('Stale order');
    }
    day.receipts.push({
      reviewedAt: new Date().toISOString(),
      order, ids: stories.map(s => s.id), titles: stories.map(s => s.lead.title), actionCount: feedback.length,
    });
    return;
  }

  const { id, spaceId, watchId, action, feedId, itemId, revision, targetId } = change;
  if (spaceId !== input.spaceId || watchId !== input.watchId || typeof id !== 'string' || !id.trim() ||
      feedback.some(f => f.id === id) || change.topic !== undefined) throw new Error('Invalid feedback');
  const matches = (f: Pick<Feedback, 'feedId' | 'itemId' | 'revision'>) =>
    f.feedId === feedId && f.itemId === itemId && f.revision === revision;
  if (action === 'undo') {
    // A hidden subject or an earlier revision can only be verified against the log.
    const last = latestAction(feedback);
    if (!last || last.id !== targetId || !matches(last)) throw new Error('Invalid undo');
  } else {
    const visible = [...brief.ranked, ...brief.newest, brief.next];
    if (!['known', 'useful', 'mute', 'wrongTopic', 'save', 'misleading'].includes(action) ||
        targetId !== undefined || !visible.some(s => s?.members.some(matches))) throw new Error('Invalid subject');
  }
  feedback.push({ id, spaceId, watchId, action, feedId, itemId, revision, targetId });
}

function withTimeline<T>(scope: string[], inspect: boolean, work: (timeline: Timeline, save: () => void) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('cm-offline-cross-morning-v1', 1);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error('Journal database blocked'));
    };
    open.onupgradeneeded = () => {
      if (blocked) open.transaction?.abort();
      else open.result.createObjectStore('timelines');
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      let tx: IDBTransaction;
      let store: IDBObjectStore;
      let read: IDBRequest;
      try {
        if (blocked) return;
        tx = db.transaction('timelines', inspect ? 'readonly' : 'readwrite');
        store = tx.objectStore('timelines');
        read = store.get(scope);
      } catch (error) {
        reject(error);
        return;
      } finally {
        db.close(); // The outstanding transaction can finish.
      }
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('Journal write failed'));
      read.onsuccess = () => {
        try {
          const timeline: Timeline = read.result ?? { mornings: [], feedback: [], version: 0 };
          const foreign = (value: Pick<Feedback, 'spaceId' | 'watchId'>) =>
            value.spaceId !== scope[0] || value.watchId !== scope[1];
          if (!Number.isSafeInteger(timeline.version) || timeline.version < timeline.feedback.length ||
              timeline.feedback.some(foreign) || timeline.mornings.some(m =>
                foreign(m.input) || m.input.feedback.length || buildBrief(m.input).snapshotKey !== m.key)) {
            throw new Error('Invalid stored journal');
          }
          result = work(timeline, () => store.put(timeline, scope));
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    };
  });
}

// Only the explicitly started local exercise can recover its last review while the collector sleeps.
export function lastLocalReview(spaceId: string, watchId: string) {
  if (!/^local-lab-[a-zA-Z0-9]{6}$/.test(watchId)) throw new Error('Invalid local watch');
  return withTimeline([spaceId, watchId], true, timeline => timeline.mornings
    .flatMap(day => day.receipts).sort((a, b) => (a.reviewedAt ?? '').localeCompare(b.reviewedAt ?? '')).at(-1));
}

function transact(input: BriefInput, edit?: { version: number; change: Change }, inspect = false): Promise<Journal> {
  const { snapshotKey, coverage, due } = buildBrief(input);
  if (!due || coverage === 'Denied' || (!inspect && coverage !== 'Current') || !Number.isFinite(input.now) || input.feedback.length) {
    throw new Error('Invalid morning input');
  }
  const scope = [input.spaceId, input.watchId];
  return withTimeline<Journal>(scope, inspect, (timeline, save) => {
    let day = timeline.mornings.find(m => m.key === snapshotKey);
    if (inspect) {
      // A degraded or simulated read must never initialize or replace a reviewed morning.
      const prior = day?.receipts.at(-1);
      return { input, feedback: timeline.feedback, version: timeline.version,
        readOnly: { previouslyReviewed: !!prior, reviewedAt: prior?.reviewedAt } };
    }
    if (edit) {
      if (!day || timeline.version !== edit.version) throw new Error('Stale journal');
      applyChange(day, timeline, edit.change);
      timeline.version++;
      save();
    } else if (!day) {
      day = { key: snapshotKey, input, receipts: [] };
      timeline.mornings.push(day);
      save();
    }
    return {
      input: day.input, feedback: timeline.feedback, version: timeline.version, reviewed: day.receipts.at(-1),
    };
  });
}

/** Supply an authorized synthetic input without feedback. The first cutoff for each key wins. */
export async function openJournal(input: BriefInput): Promise<Journal> {
  return transact(structuredClone(input));
}

export async function inspectJournal(input: BriefInput): Promise<Journal> {
  return transact(structuredClone(input), undefined, true);
}

export async function updateJournal(journal: Journal, change: Change): Promise<Journal> {
  if (journal.readOnly) throw new Error('Read-only morning');
  return transact(structuredClone(journal.input), { version: journal.version, change: structuredClone(change) });
}
