import type { librarySession } from './account';
import { DEFAULT_SETTINGS } from '../shared/types';
import { fingerprint } from '../shared/account-providers';
import { signedEdits } from '../shared/account-edits';
import { PROTECTED_SPANS_STORAGE_KEY, type ProtectedSpan, type ProtectedSpanStore } from '../shared/protected-spans';
import {
  checkedPins, checkedRevision, isVideo, localTopics, pinsVersion, planWatch, removalKey, topicsVersion, watchIndex,
  watchPins, type PinIntent, type Stamp, type Topics, type WatchConflict, type WatchDecision, type WatchState,
} from '../shared/account-watch';

type Call = Awaited<ReturnType<typeof librarySession>>;
export type WatchClient = {
  topics: () => Promise<Topics>;
  readPins: typeof readPins;
  saveTopics: (owner: string, previous: string, topics: Topics) => Promise<Topics>;
  savePins: (owner: string, previous: string, videoId: string, spans: ProtectedSpan[]) => Promise<ProtectedSpan[]>;
};

type SyncInput = {
  conflict: WatchConflict;
  stamp?: Stamp;
  pristine: boolean;
  removed: boolean;
  write: () => Promise<unknown>;
  apply: () => Promise<string>;
};

const batch = 8;
function example(values: string[]) {
  if (!values.length) return 'none';
  const head = values.slice(0, 3).map(v => v.length <= 45 ? v : v.slice(0, 44) + '…').join(', ');
  return head + (values.length > 3 ? ' and ' + (values.length - 3) + ' more' : '');
}

function topicsSummary(topics: Topics) {
  return 'Interests ' + example(topics.topicsCare) + '. Ignored ' + example(topics.topicsIgnore) +
    '. Exceptions ' + example(topics.topicsAllow) + '. ' + (topics.hideIgnoredChapters ? 'Hide' : 'Show') + ' ignored chapters.';
}

function pinSummary(rows: ProtectedSpan[]) {
  const clock = (s: number) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  return example(rows.map(row => clock(row.startSec) + '–' + clock(row.endSec) + (row.title ? ' ' + row.title : '')));
}
const fail = (): never => { throw new Error('conflict'); };

export async function readPins() {
  const values = await chrome.storage.local.get([PROTECTED_SPANS_STORAGE_KEY, removalKey]);
  const stored: ProtectedSpanStore = values[PROTECTED_SPANS_STORAGE_KEY] ?? {};
  const removed: Record<string, PinIntent> = values[removalKey] ?? {};
  if (typeof stored !== 'object' || Array.isArray(stored)) fail();
  return { stored, removed };
}

const own = <T>(entries: Record<string, T>, key: string) => Object.hasOwn(entries, key) ? entries[key] : undefined;
const spansFor = (store: ProtectedSpanStore, video: string) =>
  Object.hasOwn(store, video) ? checkedPins(store[video]?.spans) : [];

/** Called under the account sync lock. A stamp records only the last common
 * revision and digest. No topic, pin title, or grant is put into sync state. */
export async function syncWatch(call: Call, owner: string, state: WatchState, check: () => void,
    client: WatchClient, decision?: WatchDecision) {
  const account = await fingerprint([owner]);
  check();
  const index = watchIndex(await call('watchIndex'));
  check();
  const conflicts: WatchConflict[] = [];
  let pending = 0;
  let changed = 0;
  let localOnly = 0;
  const approvedPins = state.accountOnly ? await signedEdits('pins', owner) : undefined;

  async function reconcile({ conflict, stamp, pristine, removed, write, apply }: SyncInput) {
    check();
    const mode = planWatch(conflict, stamp, pristine, removed, decision);
    const { remoteHash, revision, version } = conflict;
    if (mode === 'review') {
      conflicts.push(conflict);
      return stamp;
    }
    if (mode === 'upload') {
      const reviewed = decision?.keep === 'local' && conflict.scope === decision.scope && version === decision.version
        && remoteHash === decision.remoteHash && revision === decision.revision;
      if (state.accountOnly && !reviewed && !removed) {
        const approved = await signedEdits(conflict.scope === 'topics' ? 'topics' : 'pins', owner);
        if (!await approved(conflict.scope, version)) {
          if (stamp || revision) conflicts.push(conflict);
          else localOnly++;
          return stamp;
        }
      }
      const result = await write() as { revision?: number };
      check();
      if (checkedRevision(result?.revision) !== revision + 1) fail();
      changed++;
      return { revision: revision + 1, hash: version };
    }
    if (mode === 'download') {
      await call.check();
      check();
      if (await apply() !== remoteHash) fail();
      check();
      changed++;
    }
    return revision ? { revision, hash: remoteHash } : undefined;
  }

  try {
    const local = localTopics(await client.topics());
    const version = await topicsVersion(local);
    const { settings, revision } = index.topics;
    const defaults = await topicsVersion(DEFAULT_SETTINGS);
    const remoteHash = settings ? await topicsVersion(settings) : defaults;
    const label = 'Topics · ' + (local.topicsCare.length + local.topicsIgnore.length) + ' here · ' +
      (settings ? settings.topicsCare.length + settings.topicsIgnore.length : 0) + ' in account';
    state.topics = await reconcile({
      conflict: { scope: 'topics', label, version, revision, remoteHash,
        summary: 'Browser — ' + topicsSummary(local) + ' Account — ' + topicsSummary(settings ?? DEFAULT_SETTINGS) },
      stamp: state.topics, pristine: version === defaults, removed: false,
      write: async () => {
        if (await topicsVersion(await client.topics()) !== version) fail();
        check();
        return call('setTopics', { revision, settings: local });
      },
      apply: async () => topicsVersion(await client.saveTopics(owner, version, settings ?? fail())),
    });
  } catch {
    check();
    pending++;
  }

  const { stored, removed } = await client.readPins();
  const ids = [...new Set([...Object.keys(stored), ...index.pins.keys(), ...Object.keys(state.pins)])]
    .filter(isVideo).sort();
  const start = state.cursor ? ids.indexOf(state.cursor) + 1 : 0;
  const order = [...ids.slice(start), ...ids.slice(0, start)];
  // Review the requested conflict first even if the user has hundreds of pinned videos.
  if (decision && isVideo(decision.scope) && order.includes(decision.scope))
    order.unshift(...order.splice(order.indexOf(decision.scope), 1));
  let attempts = 0;
  for (const video of order) {
    check();
    try {
      const stamp = own(state.pins, video);
      const local = spansFor(stored, video);
      const version = await pinsVersion(local);
      const known = index.pins.get(video);
      if (stamp?.hash === version && (known === stamp.revision || (!local.length && !known))) continue;
      if (approvedPins && !stamp && !known && !await approvedPins(video, version)) {
        // A local-only video must not be disclosed by an account lookup either.
        if (local.length) localOnly++;
        continue;
      }
      if (attempts >= batch) { pending++; continue; }
      state.cursor = video;
      attempts++;
      const { revision, spans } = watchPins(await call('watchPins', { video }), video, known);
      const remoteHash = await pinsVersion(spans);
      const title = local[0]?.title || spans[0]?.title || 'Pinned sections';
      const label = title + ' · ' + local.length + ' here · ' + spans.length + ' in account';
      const removal = own(removed, video);
      const common = await reconcile({
        conflict: { scope: video, label, version, revision, remoteHash,
          summary: 'Browser — ' + pinSummary(local) + '. Account — ' + pinSummary(spans) + '.' }, stamp,
        pristine: !local.length, removed: removal?.account === account && removal.revision === stamp?.revision,
        write: async () => {
          if (await pinsVersion(spansFor((await client.readPins()).stored, video)) !== version) fail();
          check();
          return call('setPins', { revision, video, spans: local });
        },
        apply: async () => pinsVersion(await client.savePins(owner, version, video, spans)),
      });
      if (common) state.pins[video] = common;
    } catch (issue) {
      check();
      pending++;
      if (issue instanceof Error && /^Sync (401|403|429|5\d\d)$/.test(issue.message)) break;
    }
  }
  return { conflicts, pending, changed, ...(state.accountOnly ? { localOnly } : {}) };
}
