/** Library CRUD, trash, categories, tags, bulk import and clip highlights. */

import type { KnowledgeEntry } from '../../shared/types';
import { fenceUntrusted, UNTRUSTED_DATA_NOTICE } from '../../shared/prompts';
import {
  getActiveEntries,
  getAllEntries,
  getEntry,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeTag,
} from '../../shared/kb-storage';
import { addActivityLog } from '../services/logs';
import { loadSettings } from '../services/settings-store';
import { runAi } from '../services/ai';
import { maybeAutoPushGithub } from '../services/github';
import { kbSync, saveEntry, removeEntry, purgeExpiredTrash } from '../services/kb-sync';
import { broadcastQueueUpdated } from '../services/queue';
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

  KB_AUTO_CATEGORIZE_ALL: async (msg) => {
    const settings = await loadSettings();
    const categories = (settings.kbCategories ?? [])
      .map((c) => normalizeCategoryPath(c))
      .filter(Boolean);
    if (categories.length === 0) {
      throw new Error('Add at least one category in Settings before auto-categorizing.');
    }

    const active = getActiveEntries(await getAllEntries());
    const onlyUncat = msg.onlyUncategorized !== false;
    const candidates = onlyUncat ? active.filter((e) => !e.category) : active;
    if (candidates.length === 0) {
      return { ok: true, categorized: 0, totalCandidates: 0 };
    }

    const categoryMap = new Map(categories.map((c) => [c.toLowerCase(), c]));
    const BATCH_SIZE = 20;
    let categorized = 0;
    const now = Date.now();

    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      const itemsText = batch
        .map(
          (e) =>
            `- id: ${e.videoId}\n  title: ${e.title}\n  channel: ${e.channelName}\n  tags: ${(e.tags ?? []).slice(0, 8).join(', ')}\n  tldr: ${(e.tldr || '').slice(0, 220)}`
        )
        .join('\n');

      const prompt = [
        'Assign the single best category from the Allowed Categories list to each YouTube video below.',
        'Return STRICT JSON ONLY with this exact shape: {"assignments":{"<videoId>":"<Exact Category>"}}',
        '',
        `Allowed Categories: ${categories.join(', ')}`,
        UNTRUSTED_DATA_NOTICE,
        '',
        'Videos:',
        fenceUntrusted('LIBRARY VIDEOS', itemsText),
      ].join('\n');

      const { text: raw } = await runAi(settings, prompt, true);
      const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start === -1 || end <= start) continue;

      let parsed: { assignments?: Record<string, string> } = {};
      try {
        parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
          assignments?: Record<string, string>;
        };
      } catch {
        continue;
      }

      const assignments = parsed.assignments ?? (parsed as unknown as Record<string, string>);
      for (const entry of batch) {
        const rawCat = assignments?.[entry.videoId];
        if (typeof rawCat !== 'string' || !rawCat.trim()) continue;
        const norm = normalizeCategoryPath(rawCat);
        const matched = categoryMap.get(norm.toLowerCase()) ?? norm;
        if (!matched || matched === entry.category) continue;
        const updated: KnowledgeEntry = {
          ...entry,
          category: matched,
          updatedAt: now,
        };
        await saveEntry(updated, settings);
        categorized += 1;
      }
    }

    if (categorized > 0) {
      addActivityLog(
        'ai',
        'success',
        `Auto-categorized ${categorized}/${candidates.length} Library video(s)`
      );
      void maybeAutoPushGithub(settings).catch(() => {});
    }
    return { ok: true, categorized, totalCandidates: candidates.length };
  },

  KB_AUTO_TAG_ALL: async () => {
    const settings = await loadSettings();
    const active = getActiveEntries(await getAllEntries());
    if (active.length === 0) return { ok: true, updated: 0, total: 0 };

    // Build existing tag vocabulary summary so AI normalizes & merges duplicates cleanly
    const tagFreq = new Map<string, number>();
    for (const e of active) {
      for (const t of e.tags ?? []) {
        const norm = normalizeTag(t);
        if (norm) tagFreq.set(norm, (tagFreq.get(norm) ?? 0) + 1);
      }
    }
    const topExistingTags = [...tagFreq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 35)
      .map(([t]) => t);

    const BATCH_SIZE = 20;
    let updated = 0;
    const now = Date.now();

    for (let i = 0; i < active.length; i += BATCH_SIZE) {
      const batch = active.slice(i, i + BATCH_SIZE);
      const itemsText = batch
        .map(
          (e) =>
            `- id: ${e.videoId}\n  title: ${e.title}\n  category: ${e.category || 'Uncategorized'}\n  current_tags: ${(e.tags ?? []).join(', ') || 'none'}\n  tldr: ${(e.tldr || '').slice(0, 200)}`
        )
        .join('\n');

      const prompt = [
        'Clean up and standardize tags for these YouTube Knowledge Base videos.',
        'Rules:',
        '- Assign 3 to 5 crisp, high-signal lowercase-hyphenated tags per video (e.g. "coding-agents", "benchmarks", "local-llms").',
        '- Reuse consistent canonical tags across videos (merge duplicates like "llm"/"llms" -> "llms", "ai-agent"/"agents" -> "ai-agents").',
        '- DROP generic, vague, or unneeded tags (e.g. "video", "youtube", "tech", "tutorial", "general", "misc", "review", "news").',
        '- Return STRICT JSON ONLY: {"tags":{"<videoId>":["tag-1","tag-2","tag-3"]}}',
        '',
        topExistingTags.length > 0 ? `Existing common tags to reuse/merge: ${topExistingTags.join(', ')}` : '',
        UNTRUSTED_DATA_NOTICE,
        '',
        'Videos:',
        fenceUntrusted('LIBRARY VIDEOS', itemsText),
      ]
        .filter(Boolean)
        .join('\n');

      const { text: raw } = await runAi(settings, prompt, true);
      const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start === -1 || end <= start) continue;

      let parsed: { tags?: Record<string, unknown> } = {};
      try {
        parsed = JSON.parse(cleaned.slice(start, end + 1)) as {
          tags?: Record<string, unknown>;
        };
      } catch {
        continue;
      }

      const tagMap = parsed.tags ?? (parsed as unknown as Record<string, unknown>);
      for (const entry of batch) {
        const rawTags = tagMap?.[entry.videoId];
        if (!Array.isArray(rawTags)) continue;
        const cleanTags = Array.from(
          new Set(rawTags.map((t) => normalizeTag(String(t))).filter(Boolean))
        ).slice(0, 8);
        if (cleanTags.length === 0) continue;
        const prevKey = [...(entry.tags ?? [])].sort().join(',');
        const nextKey = [...cleanTags].sort().join(',');
        if (prevKey === nextKey) continue;
        const nextEntry: KnowledgeEntry = {
          ...entry,
          tags: cleanTags,
          updatedAt: now,
        };
        await saveEntry(nextEntry, settings);
        updated += 1;
      }
    }

    if (updated > 0) {
      addActivityLog('ai', 'success', `Auto-tagged & cleaned ${updated}/${active.length} Library video(s)`);
      void maybeAutoPushGithub(settings).catch(() => {});
    }
    return { ok: true, updated, total: active.length };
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

  KB_IDS_GET: async () => {
    const entries = getActiveEntries(await getAllEntries());
    return { ids: entries.map((e) => e.videoId) };
  },
} satisfies PartialHandlerRegistry;
