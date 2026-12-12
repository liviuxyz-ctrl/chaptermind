import { importChannel } from './channel';

type ReadHandle = Pick<FileSystemFileHandle, 'kind' | 'getFile'> & {
  queryPermission(options: { mode: 'read' }): Promise<PermissionState>;
};
type Picker = (options: {
  multiple: false;
  types: { description: string; accept: Record<string, string[]> }[];
  excludeAcceptAllOption: true;
}) => Promise<ReadHandle[]>;
type Link = { version: string; handle?: ReadHandle };
type Result = 'unlinked' | 'unchanged' | 'updated' | 'permission' | 'unavailable' | 'invalid';

const lock = 'cm.discovery.file-link.v1';
const dbName = 'cm.discovery.file-link';
const store = 'links';
const picker = () => (window as Window & { showOpenFilePicker?: Picker }).showOpenFilePicker;

export function supportsChannelLink(): boolean {
  return typeof window !== 'undefined' && typeof picker() === 'function' &&
    typeof navigator.locks?.request === 'function' && typeof indexedDB !== 'undefined';
}

// Store the structured-cloned handle only, never a path or a copy of the file.
// A version survives unlink so a picker still open in another tab cannot relink it.
async function link(next?: Link): Promise<Link | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<Link | undefined>((resolve, reject) => {
      const tx = db.transaction(store, next ? 'readwrite' : 'readonly');
      const rows = tx.objectStore(store);
      const req = next ? rows.put(next, 'channel') : rows.get('channel');
      tx.oncomplete = () => resolve(next ?? req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function ingest(handle: ReadHandle): Promise<Result> {
  if (handle.kind !== 'file') return 'unavailable';
  try {
    if (await handle.queryPermission({ mode: 'read' }) !== 'granted') return 'permission';
    const file = await handle.getFile();
    if (await handle.queryPermission({ mode: 'read' }) !== 'granted') return 'permission';
    try {
      return Boolean(await importChannel(file)) ? 'updated' : 'unchanged';
    } catch (error) {
      if (error instanceof DOMException) throw error;
      return 'invalid';
    }
  } catch (error) {
    return error instanceof DOMException && error.name === 'NotAllowedError' ? 'permission' : 'unavailable';
  }
}

export async function pickChannelFile(): Promise<'linked' | 'cancelled'> {
  if (!supportsChannelLink()) throw new Error('File linking is unavailable.');
  try {
    // Open synchronously under user activation. Never hold a Web Lock across a native dialog.
    const selection = picker()!.call(window, {
      multiple: false, excludeAcceptAllOption: true,
      types: [{ description: 'Channel snapshot', accept: { 'application/json': ['.json'] } }],
    }).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return [];
      throw error;
    });
    const [handles, version] = await Promise.all([
      selection,
      navigator.locks.request(lock, async () => (await link())?.version),
    ]);
    if (!handles.length) return 'cancelled';
    return await navigator.locks.request(lock, async () => {
      if ((await link())?.version !== version) return 'cancelled';
      const handle = handles[0]!;
      const result = await ingest(handle);
      if (result !== 'updated' && result !== 'unchanged') throw new Error();
      await link({ handle, version: crypto.randomUUID() });
      return 'linked';
    });
  } catch {
    throw new Error('Could not link the file. Select a readable, valid channel snapshot.');
  }
}

export async function refreshChannelFile(): Promise<Result> {
  try {
    return await navigator.locks.request(lock, async () => {
      const current = await link();
      return current?.handle ? ingest(current.handle) : 'unlinked';
    });
  } catch {
    return 'unavailable';
  }
}

export async function unlinkChannelFile(): Promise<void> {
  try {
    await navigator.locks.request(lock, async () => {
      await link({ version: crypto.randomUUID() });
    });
  } catch {
    throw new Error('Could not remove the file link.');
  }
}
