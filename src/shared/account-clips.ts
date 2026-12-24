import { fingerprint } from './account-providers';
import { markSignedEdit } from './account-edits';
import { currentOwner, syncOwnerKey, syncStateKey } from './account-trash';
import { checkedRevision } from './account-watch';
import {
  CLIP_COLLECTION_LIMITS as limits, CLIP_COLLECTIONS_STORAGE_KEY as storageKey,
  type ClipCollection, type ClipCollectionItem, type ClipCollectionsState,
} from './clip-collections';

export type ClipStamp = { id: string; revision: number; hash: string };
export type ClipState = { enabled: boolean; stamps: ClipStamp[]; accountOnly?: boolean };
export type ClipRemoval = { id: string; hash: string; confirmed: boolean };
export type ClipSnapshot = { collections: ClipCollection[]; removed: ClipRemoval[] };
export const removalsKey = (owner: string) => 'cm.sync.clips.removed.' + owner;
const writeLock = 'cm-local-clip-collections';

/** Never hold the local edit lock across an account request. The background queue remains
 * authoritative for local-only clients. Account sync also requires Web Locks. */
export async function withClipWrite<T>(run: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? await locks.request(writeLock, run) : run();
}

function fail(): never { throw new Error('Invalid collection data'); }
function row(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key))) fail();
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) fail();
  return value;
}
function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail();
  return value;
}
function number(value: unknown, limit: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > limit) fail();
  return value;
}
function plain(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value || value.length > max || value !== value.trim() ||
      /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]|[^\S ]|  /u.test(value)) fail();
  return value;
}
function unique<T extends { id: string }>(items: T[]) {
  if (new Set(items.map(item => item.id)).size !== items.length) fail();
  return items;
}

/** Fixed field order for comparable digests across storage, the account and Android.
 * Never use the local repair/sanitization path to prepare a write to either side. */
export function checkedCollection(value: unknown): ClipCollection {
  const source = row(value, ['id', 'name', 'createdAt', 'updatedAt', 'items']);
  if (!Array.isArray(source.items) || source.items.length > limits.itemsPerCollection) fail();
  const ranges = new Set<string>();
  const items = unique(source.items.map((raw): ClipCollectionItem => {
    const item = row(raw, ['id', 'videoId', 'startSec', 'endSec', 'clipId', 'note']);
    const videoId = id(item.videoId);
    if (videoId.length !== 11) fail();
    const next: ClipCollectionItem = { id: id(item.id), videoId, startSec: number(item.startSec, limits.maxSec) };
    if ('endSec' in item) {
      next.endSec = number(item.endSec, limits.maxSec);
      if (next.endSec <= next.startSec) fail();
    }
    const key = videoId + ':' + next.startSec + ':' + (next.endSec ?? 0);
    if (ranges.has(key)) fail();
    ranges.add(key);
    if ('clipId' in item) next.clipId = plain(item.clipId, 128);
    if ('note' in item) next.note = plain(item.note, limits.noteChars);
    return next;
  }));
  const collection = { id: id(source.id), name: plain(source.name, limits.nameChars),
    createdAt: number(source.createdAt, 8_640_000_000_000_000),
    updatedAt: number(source.updatedAt, 8_640_000_000_000_000), items };
  if (new TextEncoder().encode(JSON.stringify(collection)).byteLength > 450_000) fail();
  return collection;
}

export function clipIndex(value: unknown): Map<string, number> {
  const { collections } = row(value, ['collections']);
  if (!Array.isArray(collections) || collections.length > limits.collections) fail();
  const result = new Map<string, number>();
  for (const raw of collections) {
    const entry = row(raw, ['id', 'revision']);
    const key = id(entry.id);
    if (result.has(key)) fail();
    result.set(key, checkedRevision(entry.revision, 1));
  }
  return result;
}

export function clipRead(value: unknown, expected: string, indexed?: number) {
  const entry = row(value, ['id', 'revision', 'collection']);
  const revision = checkedRevision(entry.revision);
  if (id(entry.id) !== expected) fail();
  const collection = entry.collection === null ? null : checkedCollection(entry.collection);
  if (collection ? collection.id !== expected || !revision || indexed !== revision : indexed !== undefined) fail();
  return { collection, revision };
}

export function clipReceipt(value: unknown, previous: number) {
  const reply = row(value, ['revision']);
  if (checkedRevision(reply.revision, 1) !== previous + 1) fail();
  return previous + 1;
}

export function clipStamps(state: ClipState): ClipStamp[] {
  if (state.enabled !== true || !Array.isArray(state.stamps)) fail();
  return unique(state.stamps.map(raw => {
    const entry = row(raw, ['id', 'revision', 'hash']);
    return { id: id(entry.id), revision: checkedRevision(entry.revision, 1), hash: hash(entry.hash) };
  }));
}

export function localCollections(value: unknown): ClipCollection[] {
  if (value === undefined) return [];
  const data = row(value, ['version', 'collections']);
  if (data.version !== 1 || !Array.isArray(data.collections) || data.collections.length > limits.collections) fail();
  return unique(data.collections.map(checkedCollection));
}

function removals(input: unknown): ClipRemoval[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) fail();
  return unique(input.map(raw => {
    const entry = row(raw, ['id', 'hash', 'confirmed']);
    if (typeof entry.confirmed !== 'boolean') fail();
    return { id: id(entry.id), hash: hash(entry.hash), confirmed: entry.confirmed };
  }));
}

export function clipHash(collection: ClipCollection | null) {
  return collection ? fingerprint(checkedCollection(collection)) : Promise.resolve('');
}

/** Bind a menu action to its rendered copy, including order and notes even if two edits
 * share an updatedAt. Local-only collections may predate the stricter account format. */
export function reviewedClipVersion(collection: ClipCollection, nameOnly = false) {
  const { id, name, createdAt, updatedAt, items } = collection;
  // Rename edits only the name on the latest list. Other pages can still add clips
  // while the editor is open. A competing rename or a replacement list must fail.
  if (nameOnly) return fingerprint([id, createdAt, name]);
  return fingerprint([id, name, createdAt, updatedAt, items.map(item =>
    [item.id, item.videoId, item.startSec, item.endSec, item.clipId, item.note])]);
}

function sharing(state?: { enabled?: boolean; accountLibrary?: string; clips?: ClipState }) {
  return state?.accountLibrary !== 'paused' && state?.clips?.enabled === true &&
    (state.enabled === true || state.accountLibrary === 'active' && state.clips.accountOnly === true);
}

export async function clipSnapshot(owner: string): Promise<ClipSnapshot> {
  const key = removalsKey(owner);
  const local = await chrome.storage.local.get([storageKey, key, syncStateKey(owner)]);
  const state = local[syncStateKey(owner)];
  if (!sharing(state) || owner !== await currentOwner()) fail();
  return { collections: localCollections(local[storageKey]), removed: removals(local[key]) };
}

/** A local save and its explicit deletion intent must survive panel closure together.
 * Without a current session, deletion waits for review. A missing row alone never authorizes a remote delete. */
export async function saveClipEdit(before: ClipCollectionsState, next: ClipCollectionsState) {
  const changes: Record<string, unknown> = { [storageKey]: next };
  // Reducers preserve untouched list identities. A service-worker edit affects one list.
  const edited = next.collections.filter(item => !before.collections.includes(item));
  const deleted = before.collections.find(list => !next.collections.some(other => other.id === list.id));
  const changed = deleted ?? (edited.length === 1 ? edited[0] : undefined);
  if (changed) {
    const old = before.collections.find(item => item.id === changed.id);
    // Invalid legacy payloads can remain on the device. Never attest to a repaired copy.
    const previous = await clipHash(old ?? null).catch(() => undefined);
    const after = await clipHash(deleted ? null : changed).catch(() => undefined);
    if (previous !== undefined && after !== undefined) {
      Object.assign(changes, await markSignedEdit({
        area: 'clips', id: changed.id, before: previous, after, empty: !old,
        videos: changed.items.map(item => item.videoId),
      }));
    }
  }
  if (deleted) {
    const owner: unknown = (await chrome.storage.local.get(syncOwnerKey))[syncOwnerKey];
    if (typeof owner === 'string' && owner) {
      const state = (await chrome.storage.local.get(syncStateKey(owner)))[syncStateKey(owner)];
      if (sharing(state)) {
        const key = removalsKey(owner);
        const old = removals((await chrome.storage.local.get(key))[key]).filter(item => item.id !== deleted.id);
        const hash = await Promise.resolve().then(() => clipHash(deleted)).catch(() => undefined);
        // An older local-only clip may be outside the account format. Keep its deletion local.
        if (!hash) return chrome.storage.local.set(changes);
        const confirmed = owner === await currentOwner().catch(() => undefined);
        changes[key] = [...old, { id: deleted.id, hash, confirmed }];
      }
    }
  }
  await chrome.storage.local.set(changes);
}
