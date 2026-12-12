import { invalidateEntryVersions, versionForEntry, versionsForEntries } from '../services/entry-version';
/** Library CRUD, trash, categories, tags, bulk import and clip highlights. */

import { planImport, staleImport } from '../../shared/kb-import';
import type { KnowledgeEntry } from '../../shared/types';
import {
  commitImport,
  editLibraryBatch,
  editVideo,
  filterByTag,
  getActiveEntries,
  getAllEntries,
  getEntry,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeViewerTag,
  putEntry,
} from '../../shared/kb-storage';
import { computeWatchProgressUpdate, normalizeWatchStatus } from '../../shared/watch-status';
import {
  DEFAULT_SPACES,
  SPACES_STORAGE_KEY,
  sanitizeSpace,
  getActiveSpaceId,
  loadSpaces,
  normalizeStance,
  readSpaceDirectory,
  spaceEditPrecondition,
  resolveEntrySpaceId,
  sanitizeKnowledgeCard,
  saveSpaces,
  setActiveSpaceId,
  type KnowledgeCard,
} from '../../shared/spaces';
import { formatTimestamp } from '../../shared/chapters';
import { addActivityLog } from '../services/logs';
import { runAi } from '../services/ai';
import { loadSettings } from '../services/settings-store';
import { maybeAutoPushGithub } from '../services/github';
import { commitLibraryWrite, kbSync, notifyWatchlistWrite, saveEntry, removeEntry, purgeExpiredTrash, purgeTrashCandidates } from '../services/kb-sync';
import { broadcastQueueUpdated } from '../services/queue';
import { getActiveVideoIds, noteLibraryWrite } from '../services/library-ids';
import { runJobAndWait } from '../services/bulk-jobs';
import type { PartialHandlerRegistry } from '../router';

const staleTrash = { ok: false, code: 'stale-trash', error: 'Trash changed. Review it again before continuing.' };

async function matchesTrash(videoId: string, version: string, entry?: KnowledgeEntry | null) {
  return !!entry?.trashedAt && typeof version === 'string' && version === await versionForEntry(videoId);
}

export const libraryHandlers = {
  KB_GET: async (msg) => {
    const entry = await getEntry(msg.videoId);
    return { entry };
  },

  KB_LIST: async (msg) => {
    const settings = await loadSettings();
    await purgeExpiredTrash(settings.trashRetentionDays);
    if (!msg.withTrashVersions) return { entries: await getAllEntries() };
    return editLibraryBatch(async () => {
      const entries = await getAllEntries();
      const trashVersions = await versionsForEntries(getTrashedEntries(entries).map(e => e.videoId));
      return { entries, trashVersions };
    });
  },

  KB_DELETE: (msg) => editVideo(msg.videoId, async () => {
    if (!await matchesTrash(msg.videoId, msg.trashVersion, await getEntry(msg.videoId))) return staleTrash;
    await removeEntry(msg.videoId);
    await broadcastQueueUpdated();
    return { ok: true };
  }),

  KB_SET_CATEGORY: (msg) => editVideo(msg.videoId, async () => {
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
  }),

  KB_SET_WATCH_STATUS: (msg) => editVideo(msg.videoId, async () => {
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
    // Watch state stays local. A stale Studio tab may still edit a trashed
    // item, so retire any outstanding confirmation before the local write.
    if (entry.trashedAt) await invalidateEntryVersions([entry.videoId]);
    await putEntry(updated);
    return { ok: true, entry: updated };
  }),

  KB_UPDATE_WATCH_PROGRESS: (msg) => editVideo(msg.videoId, async () => {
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
  }),

  KB_SET_STANCE: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    // A note-only edit carries its original text. Chrome drops undefined
    // properties in messages, so an explicit empty string means clear.
    const noteOnly = msg.expectedMyTake !== undefined;
    if (noteOnly && (typeof msg.myTake !== 'string' || (entry.myTake ?? '') !== msg.expectedMyTake)) {
      return { ok: false, error: 'Note changed elsewhere. Copy your draft and reload before saving.' };
    }
    const stance = noteOnly ? entry.stance : normalizeStance(msg.stance);
    const myTake = typeof msg.myTake === 'string' ? msg.myTake.trim() : entry.myTake;
    if (typeof msg.myTake === 'string' && myTake && myTake.length > 600) {
      return { ok: false, error: 'Note exceeds 600 characters. Shorten it before saving.' };
    }
    const updated: KnowledgeEntry = {
      ...entry,
      stance,
      myTake: myTake || undefined,
      updatedAt: Date.now(),
    };
    // Re-sync with RAG so excluded entries are muted and disagree/adopt notes update.
    await saveEntry(updated);
    return { ok: true, entry: updated };
  }),

  KB_SET_SPACE: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry || entry.trashedAt) return { ok: false, error: 'Video is no longer in the active Library.' };
    const { spaceId, expectedSpaceId } = msg;
    if ((expectedSpaceId !== undefined && expectedSpaceId !== spaceEditPrecondition(entry)) ||
        !await readSpaceDirectory(spaceId)) {
      return { ok: false, error: 'Space changed or unavailable. Refresh the Library and choose again.' };
    }
    const updated: KnowledgeEntry = {
      ...entry,
      spaceId,
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated };
  }),

  KB_SAVE_CARD: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const clean = sanitizeKnowledgeCard(msg.card);
    if (!clean) return { ok: false, error: 'Invalid knowledge card.' };
    clean.origin = 'viewer';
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
  }),

  KB_DELETE_CARD: (msg) => editVideo(msg.videoId, async () => {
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
  }),

  KB_EXTRACT_CARDS: async (msg) => {
    const entry = typeof msg.videoId === 'string' ? await getEntry(msg.videoId) : null;
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const [settings, allSpaces] = await Promise.all([loadSettings(), loadSpaces()]);
    const spId = resolveEntrySpaceId(entry, allSpaces);
    const sp = allSpaces.find((s) => s.id === spId) ?? allSpaces[0]!;
    const isSimple = sp.mode === 'simple';

    const takeawaysBlock = (entry.keyTakeaways ?? [])
      .slice(0, 12)
      .map((t) => `- [${formatTimestamp(t.timestampSec)}] ${t.text}`)
      .join('\n');
    const chaptersBlock = (entry.chapters ?? [])
      .slice(0, 14)
      .map((c) => `- [${formatTimestamp(c.startTime)}] ${c.title}${c.summary ? `: ${c.summary}` : ''}`)
      .join('\n');

    const prompt = [
      `Extract 2 to 4 crisp, high-signal knowledge cards for the "${sp.name}" Space (${sp.mode.toUpperCase()} mode).`,
      `Use kind values matching these labels: t1="${sp.kindLabels.t1}", t2="${sp.kindLabels.t2}", t3="${sp.kindLabels.t3}", t4="${sp.kindLabels.t4}".`,
      isSimple
        ? 'IMPORTANT: This is a SIMPLE Space — OMIT the "code" field completely. Keep cards clean, concise prose.'
        : 'For architecture or workflow cards (t3), you may include an optional "code" field with a short Mermaid "graph LR" chain (e.g. "graph LR\\n  A --> B --> C") or brief code snippet.',
      'Return ONLY valid JSON: { "cards": [ { "kind": "t1", "title": "...", "body": "...", "ts": "01:20", "code": "..." } ] }',
      '',
      `Title: ${entry.title}`,
      `Channel: ${entry.channelName}`,
      `Summary: ${entry.tldr || 'N/A'}`,
      takeawaysBlock ? `Key Takeaways:\n${takeawaysBlock}` : '',
      chaptersBlock ? `Chapters:\n${chaptersBlock}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const { text: raw, label } = await runAi(settings, prompt, true, 'any', undefined, 'chapters');
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    const body = (fence?.[1] ?? raw).trim();
    const firstBrace = body.indexOf('{');
    const lastBrace = body.lastIndexOf('}');
    if (firstBrace < 0 || lastBrace <= firstBrace) {
      return { ok: false, error: 'AI reply did not contain valid JSON cards.' };
    }
    let parsed: { cards?: unknown };
    try {
      parsed = JSON.parse(body.slice(firstBrace, lastBrace + 1)) as { cards?: unknown };
    } catch {
      return { ok: false, error: 'Could not parse AI cards JSON.' };
    }
    // Keep inference outside the lock. Reject a changed source, but merge
    // unrelated edits and deduplicate against the latest cards at commit.
    return editVideo(entry.videoId, async () => {
      const current = await getEntry(entry.videoId);
      if (!current || current.trashedAt || current.spaceId !== entry.spaceId ||
          resolveEntrySpaceId(current, allSpaces) !== spId || current.savedAt !== entry.savedAt ||
          current.title !== entry.title || current.channelName !== entry.channelName || current.tldr !== entry.tldr ||
          JSON.stringify(current.chapters) !== JSON.stringify(entry.chapters) ||
          JSON.stringify(current.keyTakeaways) !== JSON.stringify(entry.keyTakeaways)) {
        return { ok: false, error: 'Video changed during extraction. Reload it before trying again.' };
      }
      const existing = current.knowledgeCards ?? [];
      const seenTitles = new Set(existing.map((c) => c.title.trim().toLowerCase()));
      const seenIds = new Set(existing.map(c => c.id));
      const rawList = Array.isArray(parsed.cards) ? parsed.cards : [];
      const extracted: KnowledgeCard[] = [];
      for (let i = 0; i < rawList.length && extracted.length < 5; i++) {
        const candidate = rawList[i];
        if (!candidate || typeof candidate !== 'object') continue;
        const obj = { ...(candidate as Record<string, unknown>) };
        if (!obj.id) obj.id = `ext_${Date.now()}_${i}`;
        if (isSimple) delete obj.code;
        const clean = sanitizeKnowledgeCard(obj);
        if (!clean) continue;
        const key = clean.title.trim().toLowerCase();
        if (seenTitles.has(key) || seenIds.has(clean.id)) continue;
        seenIds.add(clean.id);
        seenTitles.add(key);
        extracted.push({ ...clean, origin: 'extraction' });
      }
      if (extracted.length === 0) {
        return { ok: false, error: 'No new cards could be extracted from this video.' };
      }
      const updated: KnowledgeEntry = {
        ...current,
        spaceId: sp.id,
        knowledgeCards: [...existing, ...extracted],
        updatedAt: Date.now(),
      };
      await saveEntry(updated, settings);
      addActivityLog('ai', 'success', `Auto-extracted ${extracted.length} card(s) (${label})`, entry.videoId);
      return { ok: true, added: extracted.length, entry: updated, model: label };
    });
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

  // The sidepanel may have rendered before another tab edited this video.
  KB_EDIT_TAG: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry || entry.trashedAt) return { ok: false, error: 'Video is no longer in the active Library.' };
    const adding = msg.action === 'add';
    const tag = adding && typeof msg.tag === 'string' ? normalizeViewerTag(msg.tag) : msg.tag;
    if (typeof tag !== 'string' || !tag || (!adding && msg.action !== 'remove')) {
      return { ok: false, error: 'Use up to 40 letters, numbers, spaces or . _ + # - in a tag.' };
    }
    const tags = entry.tags ?? [];
    // Only normalize new input. Existing labels are also the exact removal keys.
    if (tags.includes(tag) === adding) return { ok: true };
    if (adding && tags.length >= 20) {
      return { ok: false, error: 'This video has 20 tags. Remove a tag and try again.' };
    }
    await saveEntry({
      ...entry,
      tags: adding ? [...tags, tag] : tags.filter(value => value !== tag),
      tagsOrigin: 'viewer',
      updatedAt: Date.now(),
    });
    return { ok: true };
  }),

  KB_SET_TAGS: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    if (entry.trashedAt || !Array.isArray(msg.tags)) return { ok: false, error: 'Invalid tag edit.' };
    const cleanTags = Array.from(new Set(msg.tags.map(t => typeof t === 'string' ? normalizeViewerTag(t) : '')));
    if (cleanTags.includes('') || cleanTags.length > 20) {
      return { ok: false, error: 'Enter up to 20 valid tags. Your existing tags were kept.' };
    }
    const updated: KnowledgeEntry = {
      ...entry,
      tags: cleanTags,
      tagsOrigin: 'viewer',
      updatedAt: Date.now(),
    };
    await saveEntry(updated);
    return { ok: true, entry: updated };
  }),

  KB_BULK_SET_CATEGORY: async (msg) => {
    const category = normalizeCategoryPath(msg.category);
    let updatedCount = 0;
    const settings = await loadSettings();
    for (const vid of msg.videoIds ?? []) {
      await editVideo(vid, async () => {
        const entry = await getEntry(vid);
        if (!entry || entry.trashedAt) return;
        await saveEntry({ ...entry, category: category || undefined, updatedAt: Date.now() }, settings);
        updatedCount += 1;
      });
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

  KB_DELETE_TAG_GLOBAL: (msg) => editLibraryBatch(async () => {
    const { tag, expectedVideoIds } = msg;
    const stale = { ok: false, updatedCount: 0, error: 'Tagged videos changed. Review the selection and try again.' };
    if (typeof tag !== 'string' || !tag.trim() || !Array.isArray(expectedVideoIds) || !expectedVideoIds.length) return stale;

    // The exclusive gate prevents a second panel from changing membership between validation and commit.
    const selected = filterByTag(getActiveEntries(await getAllEntries()), tag);
    const expected = new Set(expectedVideoIds);
    if (expected.size !== expectedVideoIds.length || selected.length !== expected.size ||
        selected.some(entry => !expected.has(entry.videoId))) return stale;

    const settings = await loadSettings();
    const before = new Map(selected.map(entry => [entry.videoId, entry]));
    const writes = selected.map(entry => ({
      ...entry, tags: entry.tags!.filter(t => t !== tag), tagsOrigin: 'viewer' as const, updatedAt: Date.now(),
    }));
    try {
      await kbSync.saveEntries(writes, settings, () => commitLibraryWrite(() => commitImport(before, writes)));
    } catch (error) {
      if (error instanceof Error && error.message === staleImport) return stale;
      throw error;
    }
    const updatedCount = writes.length;
    addActivityLog('system', 'info', `Removed #${tag} from ${updatedCount} video(s)`);
    void maybeAutoPushGithub(settings).catch(() => {});
    return { ok: true, updatedCount };
  }),

  KB_TRASH: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry || entry.trashedAt) return staleTrash;
    const updated: KnowledgeEntry = {
      ...entry,
      trashedAt: Date.now(),
      updatedAt: Date.now(),
    };
    // saveEntry removes trashed entries from the RAG index.
    await saveEntry(updated);
    await broadcastQueueUpdated();
    return { ok: true, entry: updated, trashVersion: await versionForEntry(msg.videoId) };
  }),

  KB_RESTORE: (msg) => editVideo(msg.videoId, async () => {
    const entry = await getEntry(msg.videoId);
    if (!entry || !await matchesTrash(msg.videoId, msg.trashVersion, entry)) return staleTrash;
    const updated: KnowledgeEntry = { ...entry, updatedAt: Date.now() };
    delete updated.trashedAt;
    await saveEntry(updated);
    await broadcastQueueUpdated();
    return { ok: true, entry: updated };
  }),

  KB_EMPTY_TRASH: async ({ trashVersions }) => {
    if (!trashVersions || typeof trashVersions !== 'object' || Array.isArray(trashVersions)) return staleTrash;
    const trashed = await editLibraryBatch(async () => {
      const rows = getTrashedEntries(await getAllEntries());
      if (!rows.length || rows.length !== Object.keys(trashVersions).length) return null;
      const current = await versionsForEntries(rows.map(row => row.videoId));
      return rows.every(({ videoId }) => current[videoId] === trashVersions[videoId]) ? rows : null;
    });
    if (!trashed) return staleTrash;
    const settings = await loadSettings();
    const deletedCount = await purgeTrashCandidates(trashed, settings, trashVersions);
    await broadcastQueueUpdated();
    return { ok: true, deletedCount };
  },

  KB_IMPORT_BULK: async (msg) => {
    const apply = async () => {
      const readSpaces = async () => (await chrome.storage.local.get(SPACES_STORAGE_KEY))[SPACES_STORAGE_KEY];
      const raw = await readSpaces();
      const spaces = raw === undefined ? DEFAULT_SPACES : Array.isArray(raw) ? raw.map(sanitizeSpace) : [];
      if (!spaces.length || spaces.some(s => !s)) throw new Error('Review your Spaces before importing.');
      const plan = await planImport(msg.entries, await getAllEntries(), spaces.filter(s => s !== null));
      if (msg.preview) return plan.preview;
      const { expected, writes, counts } = plan.commit(msg.token, msg.replace === true);
      if (writes.length) {
        await kbSync.saveEntries(writes, await loadSettings(), async () => {
          // Space configuration is in Chrome storage, outside the IndexedDB transaction.
          if (JSON.stringify(await readSpaces()) !== JSON.stringify(raw)) throw new Error(staleImport);
          await invalidateEntryVersions(writes.map(row => row.videoId));
          await commitImport(expected, writes);
          noteLibraryWrite();
          await notifyWatchlistWrite();
        });
      }
      return { ok: true, count: writes.length, ...counts };
    };
    return msg.preview ? apply() : editLibraryBatch(apply);
  },

  SAVE_CLIP_HIGHLIGHT: (msg) => editVideo(msg.meta.videoId, async () => {
    const existing = await getEntry(msg.meta.videoId);
    const now = Date.now();
    const takeaway = {
      origin: 'viewer' as const,
      text: msg.text.trim(),
      timestampSec: Math.max(0, Math.round(msg.timestampSec)),
    };
    if (existing) {
      const matches = (t: KnowledgeEntry['keyTakeaways'][number]) =>
        Math.abs(t.timestampSec - takeaway.timestampSec) <= 3 && t.text === takeaway.text;
      // Saving a quote already suggested by the model makes it a viewer highlight.
      if (!existing.keyTakeaways.some(t => t.origin !== 'analysis' && matches(t))) {
        await saveEntry({
          ...existing,
          keyTakeaways: [...existing.keyTakeaways.filter(t => !matches(t)), takeaway],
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
  }),

  // Asked on every YouTube page load: served from the cached id list, not a full Library read.
  KB_IDS_GET: async () => ({ ids: await getActiveVideoIds() }),
} satisfies PartialHandlerRegistry;
