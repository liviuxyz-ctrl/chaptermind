/** Library CRUD, trash, categories, tags, bulk import and clip highlights. */

import type { KnowledgeEntry } from '../../shared/types';
import {
  getActiveEntries,
  getAllEntries,
  getEntry,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeTag,
  putEntry,
} from '../../shared/kb-storage';
import { computeWatchProgressUpdate, normalizeWatchStatus } from '../../shared/watch-status';
import {
  getActiveSpaceId,
  loadSpaces,
  normalizeStance,
  sanitizeKnowledgeCard,
  saveSpaces,
  setActiveSpaceId,
} from '../../shared/spaces';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { maybeAutoPushGithub } from '../services/github';
import { kbSync, saveEntry, removeEntry, purgeExpiredTrash } from '../services/kb-sync';
import { broadcastQueueUpdated } from '../services/queue';
import { getActiveVideoIds } from '../services/library-ids';
import { runJobAndWait } from '../services/bulk-jobs';
import type { PartialHandlerRegistry } from '../router';

export const libraryHandlers = {
  KB_GET: async (msg) => {
    const entry = await getEntry(msg.videoId);
    return { entry };
  },

  KB_LIST: async () => {
    const settings = await loadSettings();
    await purgeExpiredTrash(settings.trashRetentionDays);
    const entries = await getAllEntries();
    return { entries };
  },

  KB_DELETE: async (msg) => {
    await removeEntry(msg.videoId);
    await broadcastQueueUpdated();
    return { ok: true };
  },

  KB_SET_CATEGORY: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const category = normalizeCategoryPath(msg.category);
    const updated: KnowledgeEntry = {
      ...entry,
      category: category || undefined,
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated };
  },

  KB_SET_WATCH_STATUS: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const watchStatus = normalizeWatchStatus(msg.watchStatus);
    const updated: KnowledgeEntry = {
      ...entry,
      watchStatus,
      ...(watchStatus === 'watched' && (!entry.watchedPercent || entry.watchedPercent < 100)
        ? { watchedPercent: 100, watchedSec: entry.durationSec || entry.watchedSec }
        : watchStatus === 'unwatched'
          ? { watchedPercent: 0, watchedSec: 0 }
          : {}),
      updatedAt: Date.now(),
    };
    await putEntry(updated);
    return { ok: true, entry: updated };
  },

  KB_UPDATE_WATCH_PROGRESS: async (msg) => {
    const settings = await loadSettings();
    if (settings.autoTrackWatchProgress === false) return { ok: true, changed: false };
    const entry = await getEntry(msg.videoId);
    if (!entry || entry.trashedAt) return { ok: true, changed: false };
    const update = computeWatchProgressUpdate(entry, msg.currentTimeSec, msg.durationSec);
    if (!update.changed) return { ok: true, changed: false };
    const updated: KnowledgeEntry = {
      ...entry,
      watchedSec: update.watchedSec,
      watchedPercent: update.watchedPercent,
      watchStatus: update.watchStatus,
    };
    await putEntry(updated);
    return { ok: true, changed: true, entry: updated };
  },

  KB_SET_STANCE: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const stance = normalizeStance(msg.stance);
    const myTake = typeof msg.myTake === 'string' ? msg.myTake.trim().slice(0, 600) : entry.myTake;
    const updated: KnowledgeEntry = {
      ...entry,
      stance,
      myTake: myTake || undefined,
      updatedAt: Date.now(),
    };
    // Re-sync with RAG so excluded entries are muted and disagree/adopt notes update.
    await saveEntry(updated);
    return { ok: true, entry: updated };
  },

  KB_SET_SPACE: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const spaceId = (msg.spaceId || '').trim().slice(0, 48);
    const updated: KnowledgeEntry = {
      ...entry,
      spaceId: spaceId || undefined,
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated };
  },

  KB_SAVE_CARD: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const clean = sanitizeKnowledgeCard(msg.card);
    if (!clean) return { ok: false, error: 'Invalid knowledge card.' };
    const existing = entry.knowledgeCards ?? [];
    const idx = existing.findIndex((c) => c.id === clean.id);
    const nextCards = idx >= 0
      ? existing.map((c, i) => (i === idx ? clean : c))
      : [clean, ...existing].slice(0, 40);
    const updated: KnowledgeEntry = {
      ...entry,
      knowledgeCards: nextCards,
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated, card: clean };
  },

  KB_DELETE_CARD: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const nextCards = (entry.knowledgeCards ?? []).filter((c) => c.id !== msg.cardId);
    const updated: KnowledgeEntry = {
      ...entry,
      knowledgeCards: nextCards,
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated };
  },

  SPACES_GET: async () => {
    const [spaces, activeSpaceId] = await Promise.all([loadSpaces(), getActiveSpaceId()]);
    return { ok: true, spaces, activeSpaceId };
  },

  SPACES_SAVE: async (msg) => {
    const spaces = await saveSpaces(msg.spaces);
    const activeSpaceId = msg.activeSpaceId
      ? await setActiveSpaceId(msg.activeSpaceId)
      : await getActiveSpaceId();
    return { ok: true, spaces, activeSpaceId };
  },

  KB_SET_TAGS: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const cleanTags = Array.from(
      new Set((msg.tags ?? []).map((t) => normalizeTag(String(t))).filter(Boolean))
    ).slice(0, 20);
    const updated: KnowledgeEntry = {
      ...entry,
      tags: cleanTags,
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated };
  },

  KB_BULK_SET_CATEGORY: async (msg) => {
    const category = normalizeCategoryPath(msg.category);
    let updatedCount = 0;
    const now = Date.now();
    const settings = await loadSettings();
    for (const vid of msg.videoIds ?? []) {
      const entry = await getEntry(vid);
      if (!entry) continue;
      const updated = {
        ...entry,
        category: category || undefined,
        updatedAt: now,
      };
      await saveEntry(updated, settings);
      updatedCount += 1;
    }
    return { ok: true, updatedCount };
  },

  /** #23: runs as the persisted 'kb-auto-categorize-all' job; answers when it has finished. */
  KB_AUTO_CATEGORIZE_ALL: async (msg) => {
    const job = await runJobAndWait('kb-auto-categorize-all', {
      onlyUncategorized: msg.onlyUncategorized !== false,
    });
    return {
      ok: true,
      categorized: job.stats.categorized ?? 0,
      totalCandidates: job.total,
      failed: job.failedCount,
      jobId: job.id,
    };
  },

  /** #23: runs as the persisted 'kb-auto-tag-all' job; answers when it has finished. */
  KB_AUTO_TAG_ALL: async () => {
    const job = await runJobAndWait('kb-auto-tag-all');
    return { ok: true, updated: job.stats.updated ?? 0, total: job.total, failed: job.failedCount, jobId: job.id };
  },

  KB_DELETE_TAG_GLOBAL: async (msg) => {
    const target = normalizeTag(msg.tag);
    if (!target) return { ok: true, updatedCount: 0 };
    const settings = await loadSettings();
    const active = getActiveEntries(await getAllEntries());
    let updatedCount = 0;
    const now = Date.now();
    for (const entry of active) {
      const nextTags = (entry.tags ?? []).filter((t) => normalizeTag(t) !== target);
      if (nextTags.length === (entry.tags ?? []).length) continue;
      await saveEntry(
        {
          ...entry,
          tags: nextTags,
          updatedAt: now,
        },
        settings
      );
      updatedCount += 1;
    }
    if (updatedCount > 0) {
      addActivityLog('system', 'info', `Removed #${target} from ${updatedCount} video(s)`);
      void maybeAutoPushGithub(settings).catch(() => {});
    }
    return { ok: true, updatedCount };
  },

  KB_TRASH: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const updated: KnowledgeEntry = {
      ...entry,
      trashedAt: Date.now(),
      updatedAt: Date.now(),
    };
    // saveEntry removes trashed entries from the RAG index.
    await saveEntry(updated);
    await broadcastQueueUpdated();
    return { ok: true, entry: updated };
  },

  KB_RESTORE: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const updated: KnowledgeEntry = { ...entry, updatedAt: Date.now() };
    delete updated.trashedAt;
    await saveEntry(updated);
    await broadcastQueueUpdated();
    return { ok: true, entry: updated };
  },

  KB_EMPTY_TRASH: async () => {
    const trashed = getTrashedEntries(await getAllEntries());
    const settings = await loadSettings();
    for (const item of trashed) {
      await removeEntry(item.videoId, settings);
    }
    await broadcastQueueUpdated();
    return { ok: true, deletedCount: trashed.length };
  },

  KB_IMPORT_BULK: async (msg) => {
    const settings = await loadSettings();
    // #17: every entry and its index/delete op are persisted before anything is sent.
    await kbSync.saveEntries(msg.entries, settings);
    return { ok: true, count: msg.entries.length };
  },

  SAVE_CLIP_HIGHLIGHT: async (msg) => {
    const existing = await getEntry(msg.meta.videoId);
    const now = Date.now();
    const takeaway = {
      text: msg.text.trim(),
      timestampSec: Math.max(0, Math.round(msg.timestampSec)),
    };
    if (existing) {
      const already = existing.keyTakeaways.some(
        (t) => Math.abs(t.timestampSec - takeaway.timestampSec) <= 3 && t.text === takeaway.text
      );
      if (!already) {
        await saveEntry({
          ...existing,
          keyTakeaways: [...existing.keyTakeaways, takeaway],
          updatedAt: now,
        });
      }
    } else {
      await saveEntry({
        videoId: msg.meta.videoId,
        url: msg.meta.url,
        title: msg.meta.title,
        channelName: msg.meta.channelName,
        channelUrl: msg.meta.channelUrl,
        durationSec: msg.meta.durationSec,
        savedAt: now,
        updatedAt: now,
        aiProviderUsed: 'clip-highlight',
        tldr: takeaway.text,
        chapters: [],
        aiSponsors: [],
        sponsorBlockCount: 0,
        sponsorTimeStrippedSec: 0,
        keyTakeaways: [takeaway],
        entities: [],
        tags: ['clip-highlight'],
        cleanedTranscript: [],
      });
    }
    addActivityLog('system', 'success', `Saved clip highlight @ ${Math.round(msg.timestampSec)}s`, msg.meta.videoId);
    return { ok: true };
  },

  // Asked on every YouTube page load: served from the cached id list, not a full Library read.
  KB_IDS_GET: async () => ({ ids: await getActiveVideoIds() }),
} satisfies PartialHandlerRegistry;
