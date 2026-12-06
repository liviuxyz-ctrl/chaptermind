/** F4: chrome.storage.session holder for unsaved ("Try without saving") analyses. */
import {
  EPHEMERAL_CAP,
  EPHEMERAL_MAX_BYTES,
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

export const EPHEMERAL_QUOTA_ERROR =
  'This unsaved analysis is too large to hold for the session (browser session storage is full). ' +
  'Turn on saving to the Library and analyze again.';

function isQuotaError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /quota/i.test(text);
}

/**
 * Holds the entry as the newest record. The store is capped by count and approximate size; if the
 * write still hits the storage quota, every older record is evicted and the write is retried once.
 * Returns the evicted videoIds.
 */
export function storeEphemeralEntry(
  entry: EphemeralEntry,
  now = Date.now(),
  maxBytes = EPHEMERAL_MAX_BYTES
): Promise<string[]> {
  return serialized(async () => {
    const { store, evicted } = putEphemeral(await readStore(), entry, now, EPHEMERAL_CAP, maxBytes);
    try {
      await writeStore(store);
      return evicted;
    } catch (err) {
      if (!isQuotaError(err)) throw err;
      const newest = store.records.slice(-1);
      const dropped = store.records.slice(0, -1).map((r) => r.videoId);
      try {
        await writeStore({ records: newest });
      } catch (retryErr) {
        if (isQuotaError(retryErr)) throw new Error(EPHEMERAL_QUOTA_ERROR);
        throw retryErr;
      }
      return [...evicted, ...dropped];
    }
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
