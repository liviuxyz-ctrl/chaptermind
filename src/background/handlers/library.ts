/** Library CRUD, trash, categories, tags, bulk import and clip highlights. */

import type { KnowledgeEntry } from '../../shared/types';
import { changeLibraryTrash } from '../../shared/account-trash';
import {
  editedTags,
  getActiveEntries,
  getAllEntries,
  getEntry,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeTag,
} from '../../shared/kb-storage';
import { computeWatchProgressUpdate, normalizeWatchStatus } from '../../shared/watch-status';
import {
  getActiveSpaceId,
  loadSpaces,
  normalizeStance,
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
import { kbSync, saveEntry, updateEntry, removeEntry, purgeExpiredTrash } from '../services/kb-sync';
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
    const entry = await getEntry(msg.videoId);
    if (!entry?.trashedAt) return { ok: false, error: 'The video is no longer in Trash.' };
    await removeEntry(msg.videoId, undefined, entry);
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
    await saveEntry(updated, undefined, entry);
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
    await updateEntry(updated, entry);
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
    await updateEntry(updated, entry);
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
    await saveEntry(updated, undefined, entry);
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
    await saveEntry(updated, undefined, entry);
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
    await saveEntry(updated, undefined, entry);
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
    await saveEntry(updated, undefined, entry);
    return { ok: true, entry: updated };
  },

  KB_EXTRACT_CARDS: async (msg) => {
    const entry = typeof msg.videoId === 'string' ? await getEntry(msg.videoId) : null;
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    if (entry.trashedAt) return { ok: false, error: 'Restore this video before extracting cards.' };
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
    // Phone edits, restores and purges can arrive while the provider is working. Append only
    // to the current copy, and condition the write on that exact snapshot.
    const latest = await getEntry(entry.videoId);
    if (!latest || latest.trashedAt) return { ok: false, error: 'Video removed while extracting cards. Nothing saved.' };
    if (latest.spaceId !== entry.spaceId || resolveEntrySpaceId(latest, allSpaces) !== spId)
      return { ok: false, error: 'The video moved to a different Space. Extract cards again there.' };
    const existing = latest.knowledgeCards ?? [];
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
      seenTitles.add(key);
      seenIds.add(clean.id);
      extracted.push(clean);
    }
    if (extracted.length === 0) {
      return { ok: false, error: 'No new cards could be extracted from this video.' };
    }
    const updated: KnowledgeEntry = {
      ...latest,
      spaceId: latest.spaceId || sp.id,
      knowledgeCards: [...existing, ...extracted],
      updatedAt: Math.max(Date.now(), (latest.updatedAt ?? 0) + 1),
    };
    await saveEntry(updated, settings, latest);
    addActivityLog('ai', 'success', `Auto-extracted ${extracted.length} card(s) (${label})`, entry.videoId);
    return { ok: true, added: extracted.length, entry: updated, model: label };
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
    const previous = entry.tags ?? [];
    if (entry.trashedAt || (msg.previousTags && JSON.stringify(msg.previousTags) !== JSON.stringify(previous)))
      return { ok: false, error: 'conflict' };
    const cleanTags = editedTags(previous, (msg.tags ?? []).map(String));
    if (cleanTags.length > 20 && cleanTags.some(tag => !previous.includes(tag)))
      return { ok: false, error: 'Remove a tag before adding another.' };
    if (JSON.stringify(cleanTags) === JSON.stringify(previous)) return { ok: true, entry };
    const updated: KnowledgeEntry = {
      ...entry,
      tags: cleanTags,
      updatedAt: Date.now(),
    };
    await saveEntry(updated, undefined, entry);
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
      await saveEntry(updated, settings, entry);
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
        settings,
        entry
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
    await changeLibraryTrash(
      updated,
      () => saveEntry(updated, undefined, entry, { trackAccountVideo: false }),
      entry
    );
    await broadcastQueueUpdated();
    return { ok: true, entry: updated };
  },

  KB_RESTORE: async (msg) => {
    const entry = await getEntry(msg.videoId);
    if (!entry) return { ok: false, error: 'Library entry not found.' };
    const updated: KnowledgeEntry = { ...entry, updatedAt: Date.now() };
    delete updated.trashedAt;
    await changeLibraryTrash(
      updated,
      () => saveEntry(updated, undefined, entry, { trackAccountVideo: false }),
      entry
    );
    await broadcastQueueUpdated();
    return { ok: true, entry: updated };
  },

  KB_EMPTY_TRASH: async () => {
    const trashed = getTrashedEntries(await getAllEntries());
    const settings = await loadSettings();
    for (const item of trashed) {
      await removeEntry(item.videoId, settings, item);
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
      const already = existing.keyTakeaways.find(
        (t) => Math.abs(t.timestampSec - takeaway.timestampSec) <= 3 && t.text === takeaway.text
      );
      if (!already || already.source === 'analysis') {
        await saveEntry({
          ...existing,
          keyTakeaways: already ? existing.keyTakeaways.map(t => t === already ? takeaway : t) : [...existing.keyTakeaways, takeaway],
          updatedAt: now,
        }, undefined, existing);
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
      }, undefined, null);
    }
    addActivityLog('system', 'success', `Saved clip highlight @ ${Math.round(msg.timestampSec)}s`, msg.meta.videoId);
    return { ok: true };
  },

  // Asked on every YouTube page load: served from the cached id list, not a full Library read.
  KB_IDS_GET: async () => ({ ids: await getActiveVideoIds() }),
} satisfies PartialHandlerRegistry;
