/**
 * F5 Clip collections: named lists of saved clips (timestamped moments) exported as Markdown.
 * Pure data model + reducers; the service worker stores the whole state under one
 * chrome.storage.local key and serialises writes. Reducers never mutate their input and return
 * `{ ok: false, error }` for invalid input instead of throwing.
 */
import type { KnowledgeEntry } from './types';
import { CONTROL_CHARS_RE, escapeMarkdownInline } from './markdown-escape';
import { buildYouTubeTimestampUrl, formatTimestampLabel } from './youtube-url';

export const CLIP_COLLECTIONS_STORAGE_KEY = 'chaptermind_clip_collections';

export const CLIP_COLLECTION_LIMITS = {
  collections: 50,
  itemsPerCollection: 200,
  nameChars: 80,
  noteChars: 500,
  maxSec: 24 * 3600 * 4,
} as const;

export interface ClipCollectionItem {
  id: string;
  videoId: string;
  /** Optional reference to the saved clip (e.g. its takeaway key); startSec is authoritative. */
  clipId?: string;
  startSec: number;
  endSec?: number;
  note?: string;
}

export interface ClipCollection {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  items: ClipCollectionItem[];
}

export interface ClipCollectionsState {
  version: 1;
  collections: ClipCollection[];
}

export interface ClipItemInput {
  videoId: string;
  clipId?: string;
  startSec: number;
  endSec?: number;
  note?: string;
}

export type ReduceResult = { ok: true; state: ClipCollectionsState } | { ok: false; error: string };

export function emptyClipCollections(): ClipCollectionsState {
  return { version: 1, collections: [] };
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const s = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, max).trim();
}

export function validateCollectionName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'Collection name is required.' };
  const name = cleanText(raw, CLIP_COLLECTION_LIMITS.nameChars + 1);
  if (!name) return { ok: false, error: 'Collection name is required.' };
  if (name.length > CLIP_COLLECTION_LIMITS.nameChars) {
    return { ok: false, error: `Collection name must be at most ${CLIP_COLLECTION_LIMITS.nameChars} characters.` };
  }
  return { ok: true, name };
}

export function validateClipItem(input: unknown): { ok: true; item: Omit<ClipCollectionItem, 'id'> } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Clip is required.' };
  const i = input as Record<string, unknown>;
  if (typeof i.videoId !== 'string' || !VIDEO_ID_RE.test(i.videoId)) return { ok: false, error: 'Invalid video ID.' };
  const start = i.startSec;
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 0 || start > CLIP_COLLECTION_LIMITS.maxSec) {
    return { ok: false, error: 'Invalid clip start time.' };
  }
  const item: Omit<ClipCollectionItem, 'id'> = { videoId: i.videoId, startSec: Math.floor(start) };
  if (i.endSec !== undefined && i.endSec !== null) {
    const end = i.endSec;
    if (typeof end !== 'number' || !Number.isFinite(end) || end <= start || end > CLIP_COLLECTION_LIMITS.maxSec) {
      return { ok: false, error: 'Invalid clip end time.' };
    }
    item.endSec = Math.ceil(end);
  }
  if (i.clipId !== undefined && i.clipId !== null && i.clipId !== '') {
    if (typeof i.clipId !== 'string' || i.clipId.length > 128) return { ok: false, error: 'Invalid clip ID.' };
    item.clipId = cleanText(i.clipId, 128);
  }
  if (i.note !== undefined && i.note !== null) {
    if (typeof i.note !== 'string') return { ok: false, error: 'Invalid note.' };
    if (i.note.length > CLIP_COLLECTION_LIMITS.noteChars * 2) return { ok: false, error: 'Note is too long.' };
    const note = cleanText(i.note, CLIP_COLLECTION_LIMITS.noteChars);
    if (note) item.note = note;
  }
  return { ok: true, item };
}

function findIndex(state: ClipCollectionsState, id: string): number {
  return state.collections.findIndex((c) => c.id === id);
}

function replaceAt(state: ClipCollectionsState, idx: number, next: ClipCollection): ClipCollectionsState {
  const collections = state.collections.slice();
  collections[idx] = next;
  return { version: 1, collections };
}

export function createCollection(
  state: ClipCollectionsState,
  args: { id: string; name: unknown; now: number }
): ReduceResult {
  if (!ID_RE.test(args.id)) return { ok: false, error: 'Invalid collection ID.' };
  if (findIndex(state, args.id) !== -1) return { ok: false, error: 'Collection already exists.' };
  if (state.collections.length >= CLIP_COLLECTION_LIMITS.collections) {
    return { ok: false, error: `You can have at most ${CLIP_COLLECTION_LIMITS.collections} collections.` };
  }
  const v = validateCollectionName(args.name);
  if (!v.ok) return v;
  const c: ClipCollection = { id: args.id, name: v.name, createdAt: args.now, updatedAt: args.now, items: [] };
  return { ok: true, state: { version: 1, collections: [...state.collections, c] } };
}

export function renameCollection(
  state: ClipCollectionsState,
  args: { id: string; name: unknown; now: number }
): ReduceResult {
  const idx = findIndex(state, args.id);
  if (idx === -1) return { ok: false, error: 'Collection not found.' };
  const v = validateCollectionName(args.name);
  if (!v.ok) return v;
  return { ok: true, state: replaceAt(state, idx, { ...state.collections[idx]!, name: v.name, updatedAt: args.now }) };
}

export function deleteCollection(state: ClipCollectionsState, args: { id: string }): ReduceResult {
  const idx = findIndex(state, args.id);
  if (idx === -1) return { ok: false, error: 'Collection not found.' };
  return { ok: true, state: { version: 1, collections: state.collections.filter((c) => c.id !== args.id) } };
}

export function addItem(
  state: ClipCollectionsState,
  args: { collectionId: string; itemId: string; item: unknown; now: number }
): ReduceResult {
  const idx = findIndex(state, args.collectionId);
  if (idx === -1) return { ok: false, error: 'Collection not found.' };
  if (!ID_RE.test(args.itemId)) return { ok: false, error: 'Invalid item ID.' };
  const c = state.collections[idx]!;
  if (c.items.some((it) => it.id === args.itemId)) return { ok: false, error: 'Item already exists.' };
  if (c.items.length >= CLIP_COLLECTION_LIMITS.itemsPerCollection) {
    return { ok: false, error: `A collection can hold at most ${CLIP_COLLECTION_LIMITS.itemsPerCollection} clips.` };
  }
  const v = validateClipItem(args.item);
  if (!v.ok) return v;
  const dup = c.items.some(
    (it) => it.videoId === v.item.videoId && it.startSec === v.item.startSec && it.endSec === v.item.endSec
  );
  if (dup) return { ok: false, error: 'This clip is already in the collection.' };
  const item: ClipCollectionItem = { id: args.itemId, ...v.item };
  return { ok: true, state: replaceAt(state, idx, { ...c, items: [...c.items, item], updatedAt: args.now }) };
}

export function removeItem(
  state: ClipCollectionsState,
  args: { collectionId: string; itemId: string; now: number }
): ReduceResult {
  const idx = findIndex(state, args.collectionId);
  if (idx === -1) return { ok: false, error: 'Collection not found.' };
  const c = state.collections[idx]!;
  if (!c.items.some((it) => it.id === args.itemId)) return { ok: false, error: 'Clip not found.' };
  return {
    ok: true,
    state: replaceAt(state, idx, { ...c, items: c.items.filter((it) => it.id !== args.itemId), updatedAt: args.now }),
  };
}

/** Move one item to `toIndex` (clamped to the list). Moving to its own position is a no-op success. */
export function reorderItem(
  state: ClipCollectionsState,
  args: { collectionId: string; itemId: string; toIndex: number; now: number }
): ReduceResult {
  const idx = findIndex(state, args.collectionId);
  if (idx === -1) return { ok: false, error: 'Collection not found.' };
  if (typeof args.toIndex !== 'number' || !Number.isInteger(args.toIndex)) return { ok: false, error: 'Invalid position.' };
  const c = state.collections[idx]!;
  const from = c.items.findIndex((it) => it.id === args.itemId);
  if (from === -1) return { ok: false, error: 'Clip not found.' };
  const to = Math.max(0, Math.min(c.items.length - 1, args.toIndex));
  if (to === from) return { ok: true, state };
  const items = c.items.slice();
  const [moved] = items.splice(from, 1);
  items.splice(to, 0, moved!);
  return { ok: true, state: replaceAt(state, idx, { ...c, items, updatedAt: args.now }) };
}

/** Rebuild a valid state from whatever was in storage (drops invalid rows, enforces caps). */
export function sanitizeClipCollections(raw: unknown): ClipCollectionsState {
  const out = emptyClipCollections();
  const list = raw && typeof raw === 'object' ? (raw as { collections?: unknown }).collections : undefined;
  if (!Array.isArray(list)) return out;
  const seen = new Set<string>();
  for (const rc of list) {
    if (out.collections.length >= CLIP_COLLECTION_LIMITS.collections) break;
    if (!rc || typeof rc !== 'object') continue;
    const c = rc as Record<string, unknown>;
    if (typeof c.id !== 'string' || !ID_RE.test(c.id) || seen.has(c.id)) continue;
    const name = validateCollectionName(c.name);
    if (!name.ok) continue;
    const items: ClipCollectionItem[] = [];
    const itemIds = new Set<string>();
    for (const ri of Array.isArray(c.items) ? c.items : []) {
      if (items.length >= CLIP_COLLECTION_LIMITS.itemsPerCollection) break;
      const id = ri && typeof ri === 'object' ? (ri as { id?: unknown }).id : undefined;
      if (typeof id !== 'string' || !ID_RE.test(id) || itemIds.has(id)) continue;
      const v = validateClipItem(ri);
      if (!v.ok) continue;
      itemIds.add(id);
      items.push({ id, ...v.item });
    }
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    seen.add(c.id);
    out.collections.push({ id: c.id, name: name.name, createdAt: num(c.createdAt), updatedAt: num(c.updatedAt), items });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

export type EntriesById = Map<string, KnowledgeEntry> | Record<string, KnowledgeEntry | undefined>;

function lookup(entries: EntriesById, id: string): KnowledgeEntry | undefined {
  if (entries instanceof Map) return entries.get(id);
  return Object.prototype.hasOwnProperty.call(entries, id) ? entries[id] : undefined;
}

/** The saved clip text at (about) this moment, if any. */
function clipTextFor(entry: KnowledgeEntry, item: ClipCollectionItem): string {
  const t = (entry.keyTakeaways ?? []).find((k) => k && Math.abs(k.timestampSec - item.startSec) <= 3);
  return t && typeof t.text === 'string' ? t.text : '';
}

export function renderCollectionMarkdown(collection: ClipCollection, entriesById: EntriesById): string {
  const esc = escapeMarkdownInline;
  const lines: string[] = [`# ${esc(collection.name)}`, ''];
  const n = collection.items.length;
  lines.push(`${n} clip${n === 1 ? '' : 's'}`, '');
  collection.items.forEach((item, i) => {
    const entry = lookup(entriesById, item.videoId);
    const missing = !entry || Boolean(entry.trashedAt);
    const range = `${formatTimestampLabel(item.startSec)}${item.endSec !== undefined ? `–${formatTimestampLabel(item.endSec)}` : ''}`;
    const url = buildYouTubeTimestampUrl(item.videoId, item.startSec);
    const title = entry?.title?.trim() || `YouTube video ${item.videoId}`;
    const label = `${esc(title)} @ ${range}`;
    let line = `${i + 1}. ${url ? `[${label}](${url})` : label}`;
    if (missing) line += ' _(no longer in Library)_';
    lines.push(line);
    if (entry && !missing && entry.channelName) lines.push(`   - Channel: ${esc(entry.channelName, 120)}`);
    const clipText = entry && !missing ? clipTextFor(entry, item) : '';
    if (clipText) lines.push(`   - Clip: ${esc(clipText, 400)}`);
    if (item.note) lines.push(`   - Note: ${esc(item.note, CLIP_COLLECTION_LIMITS.noteChars)}`);
  });
  return `${lines.join('\n').trimEnd()}\n`;
}

export function collectionFilename(collection: ClipCollection): string {
  const slug = collection.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  return `clips-${slug || collection.id}.md`;
}
