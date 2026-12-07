/**
 * Local-only IndexedDB store for captured Snap Frame photos, keyed by FrameArtifact.id.
 * Kept strictly separate from KnowledgeEntry so photos are NEVER uploaded to Cloudflare D1,
 * NEVER included in GitHub Markdown backups, and NEVER bloat JSON exports.
 */

const DB_NAME = 'chaptermind_frame_thumbs_db';
const DB_VERSION = 1;
const STORE_NAME = 'thumbs';
const MAX_THUMBS = 200;
const MAX_DATA_URL_CHARS = 900_000;

interface ThumbRecord {
  id: string;
  dataUrl: string;
  savedAt: number;
}

function hasIdb(): boolean {
  return typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIdb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveFrameThumb(id: string, dataUrl: string): Promise<void> {
  if (!id || !dataUrl || dataUrl.length > MAX_DATA_URL_CHARS || !dataUrl.startsWith('data:image/')) return;
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ id, dataUrl, savedAt: Date.now() } satisfies ThumbRecord);
      const allReq = store.getAll();
      allReq.onsuccess = () => {
        const rows = (allReq.result as ThumbRecord[] | undefined) ?? [];
        if (rows.length > MAX_THUMBS) {
          rows.sort((a, b) => a.savedAt - b.savedAt);
          for (const old of rows.slice(0, rows.length - MAX_THUMBS)) {
            store.delete(old.id);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

export async function getFrameThumb(id: string): Promise<string | null> {
  if (!id) return null;
  const db = await openDb();
  if (!db) return null;
  try {
    return await new Promise<string | null>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        const rec = req.result as ThumbRecord | undefined;
        resolve(typeof rec?.dataUrl === 'string' && rec.dataUrl.startsWith('data:image/') ? rec.dataUrl : null);
      };
      req.onerror = () => resolve(null);
    });
  } finally {
    db.close();
  }
}

export async function deleteFrameThumb(id: string): Promise<void> {
  if (!id) return;
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

export async function listFrameThumbIds(): Promise<string[]> {
  const db = await openDb();
  if (!db) return [];
  try {
    return await new Promise<string[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAllKeys();
      req.onsuccess = () => resolve((req.result as string[] | undefined) ?? []);
      req.onerror = () => resolve([]);
    });
  } finally {
    db.close();
  }
}
