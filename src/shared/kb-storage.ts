import type { KbSearchResult, KnowledgeEntry } from './types';
import { formatTimestamp } from './chapters';

const DB_NAME = 'chaptermind_kb';
const DB_VERSION = 1;
const STORE_NAME = 'entries';

function openKbDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'videoId' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open Knowledge Base IndexedDB'));
  });
}

export async function getAllEntries(): Promise<KnowledgeEntry[]> {
  const db = await openKbDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result as KnowledgeEntry[]) || [];
      items.sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Cheap version stamp of the Library: entry count plus the newest `updatedAt` (read through the
 * updatedAt index, without loading entries). Every save, trash, restore and delete changes it.
 */
export async function getLibrarySignature(): Promise<string> {
  const db = await openKbDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    let count = 0;
    let newest = 0;
    const countReq = store.count();
    countReq.onsuccess = () => {
      count = countReq.result;
    };
    const cursorReq = store.index('updatedAt').openKeyCursor(null, 'prev');
    cursorReq.onsuccess = () => {
      const key = cursorReq.result?.key;
      newest = typeof key === 'number' ? key : 0;
    };
    tx.oncomplete = () => resolve(`${count}:${newest}`);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getEntry(videoId: string): Promise<KnowledgeEntry | null> {
  if (!videoId) return null;
  const db = await openKbDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(videoId);
    req.onsuccess = () => resolve((req.result as KnowledgeEntry | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function putEntry(entry: KnowledgeEntry, original?: KnowledgeEntry | null): Promise<void> {
  // null means insert only. Omitting the second argument retains the ordinary write path.
  if (original !== undefined) return putSyncedEntry(entry, original ?? undefined, () => {});
  const db = await openKbDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Compare and replace in a single transaction. An intervening edit or deletion wins. */
export async function putSyncedEntry(
  entry: KnowledgeEntry, original: KnowledgeEntry | undefined, active: () => void
): Promise<void> {
  return changeEntry(entry.videoId, entry, original, active);
}

async function changeEntry(
  videoId: string, entry: KnowledgeEntry | null, original: KnowledgeEntry | undefined, active: () => void
): Promise<void> {
  const db = await openKbDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(videoId);
      req.onsuccess = () => {
        try {
          active();
          if (JSON.stringify(req.result) !== JSON.stringify(original)) throw new Error('conflict');
          if (entry) store.put(entry);
          else store.delete(videoId);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('sync aborted'));
    });
  } finally { db.close(); }
}

export async function deleteEntry(videoId: string, original?: KnowledgeEntry): Promise<void> {
  if (original) return changeEntry(videoId, null, original, () => {});
  const db = await openKbDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(videoId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9.+#_-]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function getActiveEntries(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  return entries.filter((e) => !e.trashedAt);
}

export function getTrashedEntries(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  return entries
    .filter((e) => Boolean(e.trashedAt))
    .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
}

export function getExpiredTrashIds(
  entries: KnowledgeEntry[],
  retentionDays = 30,
  now = Date.now()
): string[] {
  const days = Math.max(1, retentionDays || 30);
  const cutoff = days * 86_400_000;
  return entries
    .filter((e) => Boolean(e.trashedAt && now - (e.trashedAt ?? 0) >= cutoff))
    .map((e) => e.videoId);
}

export function normalizeCategoryPath(raw?: string): string {
  if (!raw) return '';
  return raw
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' / ');
}

export function getCategoryDepth(cat: string): number {
  const norm = normalizeCategoryPath(cat);
  if (!norm) return 0;
  return norm.split(' / ').length - 1;
}

export function getCategoryLeaf(cat: string): string {
  const parts = normalizeCategoryPath(cat).split(' / ');
  return parts[parts.length - 1] ?? cat;
}

/** Hierarchical category match: "AI & Tech" matches both "AI & Tech" and "AI & Tech / Coding Agents". */
export function matchesCategoryFilter(entryCategory: string | undefined, filter: string): boolean {
  if (!filter || filter === 'all') return true;
  const entryNorm = normalizeCategoryPath(entryCategory).toLowerCase();
  if (filter === 'uncategorized') return !entryNorm;
  const filterNorm = normalizeCategoryPath(filter).toLowerCase();
  return entryNorm === filterNorm || entryNorm.startsWith(`${filterNorm} / `);
}

/**
 * Retained tags may be phrases, have accents or come from a different client.
 * Normalize only additions. Never let a new name replace a retained spelling.
 */
export function editedTags(previous: readonly string[], requested: readonly string[]): string[] {
  const prior = new Set(previous);
  const kept = requested.filter(tag => prior.has(tag));
  const names = new Set(kept.map(normalizeTag));
  const tags = new Set<string>();
  for (const raw of requested) {
    if (prior.has(raw)) {
      tags.add(raw);
    } else {
      const tag = normalizeTag(raw);
      if (tag && !names.has(tag)) {
        tags.add(tag);
        names.add(tag);
      }
    }
  }
  return [...tags];
}

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 40);
}

export function collectTagCounts(entries: KnowledgeEntry[]): Array<{ tag: string; count: number }> {
  const map = new Map<string, number>();
  for (const e of entries) {
    const seen = new Set<string>();
    for (const raw of e.tags ?? []) {
      const t = raw.trim().toLowerCase();
      if (!t || seen.has(t)) continue;
      seen.add(t);
      map.set(t, (map.get(t) ?? 0) + 1);
    }
  }
  return Array.from(map.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function searchKnowledgeBase(
  entries: KnowledgeEntry[],
  query: string,
  entityTypeFilter = 'all',
  categoryFilter = 'all',
  tagFilter = 'all'
): KbSearchResult[] {
  const filteredByCategory = entries.filter((entry) =>
    matchesCategoryFilter(entry.category, categoryFilter)
  );

  const filteredByEntity =
    entityTypeFilter && entityTypeFilter !== 'all'
      ? filteredByCategory.filter((entry) => entry.entities.some((e) => e.type === entityTypeFilter))
      : filteredByCategory;

  const tagNorm = tagFilter && tagFilter !== 'all' ? tagFilter.trim().toLowerCase() : '';
  const filteredByTag = tagNorm
    ? filteredByEntity.filter((entry) =>
        (entry.tags ?? []).some((t) => t.trim().toLowerCase() === tagNorm)
      )
    : filteredByEntity;

  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return filteredByTag.map((entry) => ({
      entry,
      score: 1,
      bestTimestampSec: entry.chapters[0]?.startTime ?? 0,
      matchSnippet: entry.tldr || entry.channelName,
    }));
  }

  const tokens = tokenizeQuery(trimmed);
  const results: KbSearchResult[] = [];

  for (const entry of filteredByTag) {
    let score = 0;
    let bestTimestampSec = 0;
    let bestFieldScore = -1;
    let matchSnippet = entry.tldr;

    const considerMatch = (fieldScore: number, ts: number, snippet: string) => {
      score += fieldScore;
      if (fieldScore > bestFieldScore) {
        bestFieldScore = fieldScore;
        bestTimestampSec = ts;
        matchSnippet = snippet;
      }
    };

    const titleLower = entry.title.toLowerCase();
    if (titleLower.includes(trimmed)) {
      considerMatch(15, 0, entry.title);
    } else {
      for (const tok of tokens) {
        if (titleLower.includes(tok)) considerMatch(5, 0, entry.title);
      }
    }

    if (entry.channelName?.toLowerCase().includes(trimmed)) {
      considerMatch(9, 0, entry.channelName);
    }

    for (const tag of entry.tags) {
      if (tag.toLowerCase().includes(trimmed) || tokens.some((t) => tag.toLowerCase().includes(t))) {
        considerMatch(4, 0, `#${tag}`);
      }
    }

    for (const ent of entry.entities) {
      const hay = `${ent.name} ${ent.note}`.toLowerCase();
      if (hay.includes(trimmed)) {
        considerMatch(14, ent.timestampSec, `${ent.name}: ${ent.note}`);
      } else {
        const hits = tokens.filter((t) => hay.includes(t)).length;
        if (hits > 0) {
          considerMatch(hits * 6, ent.timestampSec, `${ent.name}: ${ent.note}`);
        }
      }
    }

    const phone = entry.phoneAnalysis;
    const extraChapters = (phone?.chapters ?? []).filter(c =>
      !entry.chapters.some(ch => ch.startTime === c.startTime && ch.title === c.title && ch.summary === c.summary));
    for (const ch of [...entry.chapters, ...extraChapters]) {
      const hay = `${ch.title} ${ch.summary ?? ''}`.toLowerCase();
      if (hay.includes(trimmed)) {
        considerMatch(12, ch.startTime, ch.title);
      } else {
        const hits = tokens.filter((t) => hay.includes(t)).length;
        if (hits > 0) {
          considerMatch(hits * 5, ch.startTime, ch.title);
        }
      }
    }

    for (const tk of entry.keyTakeaways) {
      const hay = tk.text.toLowerCase();
      if (hay.includes(trimmed)) {
        considerMatch(11, tk.timestampSec, tk.text);
      } else {
        const hits = tokens.filter((t) => hay.includes(t)).length;
        if (hits > 0) {
          considerMatch(hits * 4, tk.timestampSec, tk.text);
        }
      }
    }

    // Text read from snapped frames (preview): code, tables and diagrams nobody said aloud.
    for (const art of Array.isArray(entry.frameArtifacts) ? entry.frameArtifacts : []) {
      const summaryText = typeof art?.summary === 'string' ? art.summary : '';
      const bodyText = typeof art?.text === 'string' ? art.text : '';
      const hay = `${summaryText} ${bodyText}`.toLowerCase();
      const snippet = summaryText || bodyText.slice(0, 160);
      if (hay.includes(trimmed)) {
        considerMatch(10, Math.floor(Number(art.timeSec) || 0), snippet);
      } else {
        const hits = tokens.filter((t) => hay.includes(t)).length;
        if (hits > 0) considerMatch(hits * 4, Math.floor(Number(art.timeSec) || 0), snippet);
      }
    }

    if (entry.tldr.toLowerCase().includes(trimmed)) {
      considerMatch(8, 0, entry.tldr);
    }

    if (phone?.summary && phone.summary !== entry.tldr && phone.summary.toLowerCase().includes(trimmed)) {
      considerMatch(8, 0, phone.summary);
    }

    // Phone selections may contain subtitles in a different language from the full transcript.
    // Score one matching line per video, even when both devices stored the same cue.
    const matchLine = (text: string, seconds: number) => {
      const hay = text.toLowerCase();
      const rank = hay.includes(trimmed) ? 6 : tokens.length && tokens.every(t => hay.includes(t)) ? 5 : 0;
      if (rank) considerMatch(rank, seconds, text);
      return Boolean(rank);
    };
    if (!entry.cleanedTranscript.some(c => matchLine(c.text, c.startSec))) {
      phone?.lines.some(c => matchLine(c.text, c.startSec) || (c.translation && matchLine(c.translation, c.startSec)));
    }

    if (score > 0) {
      results.push({
        entry,
        score,
        bestTimestampSec,
        matchSnippet,
      });
    }
  }

  results.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
  return results;
}

function ytTimestampUrl(videoId: string, sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `https://youtu.be/${videoId}?t=${s}`;
}

export function exportEntryToMarkdown(entry: KnowledgeEntry): string {
  const tagsYaml = entry.tags.map((t) => `  - ${t}`).join('\n');
  const dateStr = new Date(entry.savedAt || Date.now()).toISOString().slice(0, 10);

  const lines: string[] = [
    '---',
    `video_id: "${entry.videoId}"`,
    `title: "${entry.title.replace(/"/g, '\\"')}"`,
    `channel: "${entry.channelName.replace(/"/g, '\\"')}"`,
    `url: "https://youtu.be/${entry.videoId}"`,
    `duration: "${formatTimestamp(entry.durationSec)}"`,
    `sponsor_stripped_sec: ${entry.sponsorTimeStrippedSec}`,
    `saved_date: "${dateStr}"`,
    `ai_provider: "${entry.aiProviderUsed}"`,
    ...(entry.category?.trim() ? [`category: "${entry.category.trim().replace(/"/g, '\\"')}"`] : []),
    'tags:',
    tagsYaml || '  - youtube-ai',
    '---',
    '',
    `# ${entry.title}`,
    '',
    `> **Channel:** ${entry.channelName} | **Watch:** https://youtu.be/${entry.videoId} | **SponsorBlock Stripped:** ${entry.sponsorTimeStrippedSec}s`,
    '',
    '## TL;DR',
    entry.tldr || '_No summary generated._',
    '',
  ];

  if (entry.chapters.length > 0) {
    lines.push('## Chapters');
    for (const ch of entry.chapters) {
      const ts = formatTimestamp(ch.startTime);
      const link = ytTimestampUrl(entry.videoId, ch.startTime);
      const summary = ch.summary ? ` — ${ch.summary}` : '';
      lines.push(`- [${ts}](${link}) **${ch.title}**${summary}`);
    }
    lines.push('');
  }

  if (entry.keyTakeaways.length > 0) {
    lines.push('## Key Takeaways');
    for (const tk of entry.keyTakeaways) {
      const ts = formatTimestamp(tk.timestampSec);
      const link = ytTimestampUrl(entry.videoId, tk.timestampSec);
      lines.push(`- [${ts}](${link}) ${tk.text}`);
    }
    lines.push('');
  }

  if (entry.entities.length > 0) {
    lines.push('## Models, Tools & Concepts');
    for (const ent of entry.entities) {
      const ts = formatTimestamp(ent.timestampSec);
      const link = ytTimestampUrl(entry.videoId, ent.timestampSec);
      lines.push(`- **${ent.name}** (\`${ent.type}\`, [${ts}](${link})): ${ent.note}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function exportAllToMarkdown(entries: KnowledgeEntry[]): string {
  return entries.map((e) => exportEntryToMarkdown(e)).join('\n\n---\n\n');
}
