/**
 * F3 Weekly digest and F5 Clip collections. Extension pages only (the sender policy already rejects
 * these types from content scripts; each handler re-checks). Collection writes are serialised so
 * concurrent edits never lose each other, and every successful write broadcasts
 * CLIP_COLLECTIONS_UPDATED. No network: DIGEST_PUSH_GITHUB is intentionally not provided because
 * github-sync.ts exposes no single-file write.
 */
import { getAllEntries } from '../../shared/kb-storage';
import { reviewedClipVersion, saveClipEdit, withClipWrite } from '../../shared/account-clips';
import {
  buildDigest,
  digestFilename,
  isDigestPreset,
  renderDigestMarkdown,
  resolveDigestPeriod,
  type DigestPeriod,
} from '../../shared/digest';
import {
  CLIP_COLLECTIONS_STORAGE_KEY,
  addItem,
  collectionFilename,
  createCollection,
  deleteCollection,
  removeItem,
  renameCollection,
  renderCollectionMarkdown,
  reorderItem,
  sanitizeClipCollections,
  type ClipCollectionsState,
  type ReduceResult,
} from '../../shared/clip-collections';
import type { KnowledgeEntry } from '../../shared/types';
import { loadSettings } from '../services/settings-store';
import type { HandlerContext, PartialHandlerRegistry } from '../router';

const EXTENSION_ONLY = { ok: false as const, error: 'Only ChapterMind pages can use Library features.' };
const STALE_CLIP = { ok: false as const, error: 'This collection changed. Close the editor and review the latest copy.' };
/** Longest explicit digest window (a little over a year). */
const MAX_DIGEST_WINDOW_MS = 400 * 86_400_000;

function newId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

export async function loadClipCollections(): Promise<ClipCollectionsState> {
  const stored = await chrome.storage.local.get(CLIP_COLLECTIONS_STORAGE_KEY);
  return sanitizeClipCollections(stored[CLIP_COLLECTIONS_STORAGE_KEY]);
}

let collectionsWrite: Promise<unknown> = Promise.resolve();

type MutationResult = { ok: true; state: ClipCollectionsState } | { ok: false; error: string };

/** Load → reduce → store → broadcast, one at a time. */
function mutateCollections(id: string, expected: string | undefined,
    reduce: (state: ClipCollectionsState, now: number) => ReduceResult, nameOnly = false): Promise<MutationResult> {
  const run = collectionsWrite.then(() => withClipWrite(async (): Promise<MutationResult> => {
    const current = await loadClipCollections();
    if (expected !== undefined) {
      const reviewed = current.collections.find(c => c.id === id);
      if (!reviewed || await reviewedClipVersion(reviewed, nameOnly) !== expected) return STALE_CLIP;
    }
    const result = reduce(current, Date.now());
    if (!result.ok) return result;
    if (result.state === current) return result;
    await saveClipEdit(current, result.state);
    chrome.runtime
      .sendMessage({ type: 'CLIP_COLLECTIONS_UPDATED', collections: result.state.collections })
      ?.catch?.(() => {});
    return result;
  }));
  collectionsWrite = run.catch(() => {});
  return run;
}

function guard(ctx: HandlerContext): boolean {
  return ctx.fromExtensionPage;
}

function respond(result: MutationResult, collectionId?: string) {
  if (!result.ok) return { ok: false as const, error: result.error };
  const collection = collectionId ? result.state.collections.find((c) => c.id === collectionId) : undefined;
  return { ok: true as const, collections: result.state.collections, ...(collection ? { collection } : {}) };
}

export const featuresLibraryHandlers = {
  DIGEST_BUILD: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const now = Date.now();
    const weekStartsOn =
      typeof msg.weekStartsOn === 'number' && Number.isInteger(msg.weekStartsOn) && msg.weekStartsOn >= 0 && msg.weekStartsOn <= 6
        ? msg.weekStartsOn
        : 1;
    let period: DigestPeriod;
    const hasRange = typeof msg.from === 'number' && typeof msg.to === 'number';
    if (hasRange) {
      const from = msg.from as number;
      const to = msg.to as number;
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_DIGEST_WINDOW_MS) {
        return { ok: false as const, error: 'Invalid digest period.' };
      }
      period = { from, to, label: '' };
    } else {
      if (msg.preset !== undefined && !isDigestPreset(msg.preset)) {
        return { ok: false as const, error: 'Unknown digest period.' };
      }
      period = resolveDigestPeriod(msg.preset ?? 'this_week', now, weekStartsOn);
    }
    const [entries, settings] = await Promise.all([getAllEntries(), loadSettings()]);
    const digest = buildDigest(entries, {
      from: period.from,
      to: period.to,
      now,
      categories: settings.kbCategories,
      ...(period.preset ? { preset: period.preset, label: period.label } : {}),
    });
    return { ok: true as const, digest, markdown: renderDigestMarkdown(digest), filename: digestFilename(digest) };
  },

  CLIP_COLLECTIONS_GET: async (_msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const state = await loadClipCollections();
    return { ok: true as const, collections: state.collections };
  },

  CLIP_COLLECTION_SAVE: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    if (msg.id !== undefined && typeof msg.id !== 'string') return { ok: false as const, error: 'Invalid collection ID.' };
    const id = msg.id ?? newId();
    const creating = msg.id === undefined;
    const result = await mutateCollections(id, msg.expected, (s, now) =>
      creating ? createCollection(s, { id, name: msg.name, now }) : renameCollection(s, { id, name: msg.name, now }),
      !creating
    );
    return respond(result, id);
  },

  CLIP_COLLECTION_DELETE: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const id = String(msg.id);
    return respond(await mutateCollections(id, msg.expected, (s) => deleteCollection(s, { id })));
  },

  CLIP_COLLECTION_ITEM_ADD: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const collectionId = String(msg.collectionId);
    const result = await mutateCollections(collectionId, msg.expected, (s, now) =>
      addItem(s, { collectionId, itemId: newId(), item: msg.item, now })
    );
    return respond(result, collectionId);
  },

  CLIP_COLLECTION_ITEM_REMOVE: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const collectionId = String(msg.collectionId);
    const result = await mutateCollections(collectionId, msg.expected, (s, now) =>
      removeItem(s, { collectionId, itemId: String(msg.itemId), now })
    );
    return respond(result, collectionId);
  },

  CLIP_COLLECTION_REORDER: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const collectionId = String(msg.collectionId);
    const result = await mutateCollections(collectionId, msg.expected, (s, now) =>
      reorderItem(s, { collectionId, itemId: String(msg.itemId), toIndex: msg.toIndex, now })
    );
    return respond(result, collectionId);
  },

  CLIP_COLLECTION_EXPORT: async (msg, ctx) => {
    if (!guard(ctx)) return EXTENSION_ONLY;
    const state = await loadClipCollections();
    const collection = state.collections.find((c) => c.id === msg.id);
    if (!collection) return { ok: false as const, error: 'Collection not found.' };
    if (msg.expected !== undefined && await reviewedClipVersion(collection) !== msg.expected) return STALE_CLIP;
    const entries = new Map<string, KnowledgeEntry>();
    for (const e of await getAllEntries()) entries.set(e.videoId, e);
    return {
      ok: true as const,
      markdown: renderCollectionMarkdown(collection, entries),
      filename: collectionFilename(collection),
    };
  },

  // Broadcast from the worker to extension pages; the worker never answers it.
  CLIP_COLLECTIONS_UPDATED: async () => ({ ok: false }),
} satisfies PartialHandlerRegistry;
