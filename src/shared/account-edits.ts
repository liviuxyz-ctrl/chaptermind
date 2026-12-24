import { currentOwner, syncStateKey, type LibraryState } from './account-trash';
import { fingerprint } from './account-providers';
import type { WatchState } from './account-watch';
import type { ClipState } from './account-clips';

type Area = 'topics' | 'pins' | 'clips';
type Shared = LibraryState & { enabled?: boolean; watch?: WatchState; clips?: ClipState };
type Stored = [scope: string, version: string];
const key = (area: Area) => 'cm.sync.edit.' + area;
const safe = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

async function entries(area: Area) {
  const values: unknown = (await chrome.storage.local.get(key(area)))[key(area)];
  if (!Array.isArray(values)) return new Map<string, string>();
  return new Map<string, string>(values.filter((item): item is Stored => Array.isArray(item) && item.length === 2 &&
    safe(item[0]) && typeof item[1] === 'string' && /^[a-f0-9]{64}$/.test(item[1])));
}

const version = (area: Area, owner: string, id: string, hash: string) => fingerprint([area, owner, id, hash]);

// Missing intent never grants permission. Only a value written by the signed-in editor
// can leave the browser automatically. Device-local lists, imports and guest edits stay local.
export async function signedEdits(area: Area, owner: string) {
  const saved = await entries(area);
  return async (id: string, hash: string) => !!owner && saved.has(id) && saved.get(id) === await version(area, owner, id, hash);
}

type Edit = {
  area: Area;
  id: string;
  before: string;
  after: string;
  empty: boolean;
  videos?: string[];
};

/** Include the returned fields in the same storage write as the edit. The service worker
 * already serializes writes independently for each area. There is no network access here. */
export async function markSignedEdit({ area, id, before, after, empty, videos = [] }: Edit) {
  if (before === after || !safe(id)) return {};
  const field = key(area);
  const intent = await entries(area);
  const prior = intent.get(id);
  intent.delete(id);
  const cleared = prior ? { [field]: [...intent] } : {};
  if (!/^[a-f0-9]{64}$/.test(after)) return cleared;
  try {
    const owner = await currentOwner();
    if (!owner) return cleared;
    const k = syncStateKey(owner);
    const state: Shared | undefined = (await chrome.storage.local.get(k))[k];
    if (state?.accountLibrary !== 'active') return cleared;
    const clips = area === 'clips';
    if (clips ? !state.clips?.enabled || !state.clips.accountOnly : !state.watch?.accountOnly) return cleared;
    const base = clips ? state.clips!.stamps.find(s => s.id === id)
      : area === 'topics' ? state.watch!.topics : state.watch!.pins[id];
    // A rename or topic edit cannot launder unrelated local material into the account.
    if (!(base ? base.hash === before : empty) && prior !== await version(area, owner, id, before)) return cleared;
    if (videos.some(video => !state.items[video]?.revision || state.items[video]?.unlinked)) return cleared;
    const digest = await version(area, owner, id, after);
    if (owner !== await currentOwner()) return cleared;
    intent.set(id, digest);
    return { [field]: [...intent].slice(-200) };
  } catch {
    // Saving locally is still useful if session storage is unavailable.
    return cleared;
  }
}
