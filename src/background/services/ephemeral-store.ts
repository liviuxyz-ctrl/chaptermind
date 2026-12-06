/** F4: chrome.storage.session holder for unsaved ("Try without saving") analyses. */
import {
  EPHEMERAL_CAP,
  EPHEMERAL_SESSION_KEY,
  getEphemeral,
  normalizeEphemeralStore,
  putEphemeral,
  removeEphemeral,
  type EphemeralEntry,
  type EphemeralStore,
} from '../../shared/ephemeral-analysis';

let chain: Promise<unknown> = Promise.resolve();

/** Serialises read-modify-write cycles so two concurrent analyses cannot drop each other. */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

async function readStore(): Promise<EphemeralStore> {
  const got = await chrome.storage.session.get(EPHEMERAL_SESSION_KEY).catch(() => ({}));
  return normalizeEphemeralStore((got as Record<string, unknown>)[EPHEMERAL_SESSION_KEY], EPHEMERAL_CAP);
}

async function writeStore(store: EphemeralStore): Promise<void> {
  await chrome.storage.session.set({ [EPHEMERAL_SESSION_KEY]: store });
}

export function storeEphemeralEntry(entry: EphemeralEntry, now = Date.now()): Promise<string[]> {
  return serialized(async () => {
    const { store, evicted } = putEphemeral(await readStore(), entry, now, EPHEMERAL_CAP);
    await writeStore(store);
    return evicted;
  });
}

export function readEphemeralEntry(videoId: string): Promise<EphemeralEntry | null> {
  return serialized(async () => getEphemeral(await readStore(), videoId));
}

export function deleteEphemeralEntry(videoId: string): Promise<boolean> {
  return serialized(async () => {
    const { store, removed } = removeEphemeral(await readStore(), videoId);
    if (removed) await writeStore(store);
    return removed;
  });
}
