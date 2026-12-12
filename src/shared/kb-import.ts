import { FRAME_ARTIFACT_KINDS } from './frame-artifact';
import { ALL_SPONSOR_CATEGORIES } from './sponsorblock';
import { resolveEntrySpaceId, type Space } from './spaces';
import type { KnowledgeEntry } from './types';

export interface ImportCounts {
  created: number;
  replaced: number;
  skipped: number;
  duplicate: number;
  invalid: number;
}

export interface ImportPreview extends ImportCounts {
  token: string;
  conflicts: number;
  blocked: number;
  destinations: string[];
  conflictIds: string[];
}

const text = (value: unknown) => typeof value === 'string';
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const texts = (value: unknown) => Array.isArray(value) && value.every(text);

// IDs address records within their own list. Reject ambiguity rather than
// silently picking a winner when the viewer edits or removes a nested item.
function distinctIds<T>(rows: T[], key: (row: T) => string): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row) return false;
    const id = key(row);
    if (!text(id) || !id.trim() || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// Both backup paths accept the same complete entries. A local preview counts
// invalid rows individually, while remote pulls reject the entire batch.
export function validPullEntry(row: unknown): row is KnowledgeEntry {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const e = row as KnowledgeEntry;
  return text(e.videoId) && /^[A-Za-z0-9_-]{1,64}$/.test(e.videoId) &&
    [e.title, e.url, e.channelName, e.channelUrl, e.aiProviderUsed, e.tldr].every(text) &&
    [e.durationSec, e.savedAt, e.updatedAt, e.sponsorBlockCount, e.sponsorTimeStrippedSec].every(number) &&
    [e.category, e.myTake, e.spaceId].every(v => v === undefined || text(v)) &&
    [e.watchedSec, e.watchedPercent, e.trashedAt].every(v => v === undefined || number(v)) &&
    (e.watchedPercent === undefined || e.watchedPercent <= 100) &&
    (e.watchStatus === undefined || ['unwatched', 'want', 'watched', 'tldr_only'].includes(e.watchStatus)) &&
    (e.stance === undefined || ['adopt', 'caveat', 'disagree', 'exclude'].includes(e.stance)) &&
    texts(e.tags) && (e.tagsOrigin === undefined || ['viewer', 'analysis'].includes(e.tagsOrigin)) &&
    Array.isArray(e.chapters) && distinctIds(e.chapters, c => c.id) && e.chapters.every(c =>
      text(c.title) && number(c.startTime) && number(c.endTime) && ['youtube', 'sponsorblock', 'ai'].includes(c.source) &&
      (c.summary === undefined || text(c.summary)) && (c.topicTags === undefined || texts(c.topicTags)) &&
      (c.relevanceReason === undefined || text(c.relevanceReason)) &&
      (c.relevance === undefined || ['must_watch', 'normal', 'skip'].includes(c.relevance))) &&
    Array.isArray(e.aiSponsors) && distinctIds(e.aiSponsors, s => s.uuid) && e.aiSponsors.every(s =>
      ALL_SPONSOR_CATEGORIES.includes(s.category) && ['sponsorblock', 'ai', 'heatmap'].includes(s.source) &&
      ['skip', 'mute', 'full', 'poi', 'chapter'].includes(s.actionType) && number(s.startTime) && number(s.endTime) &&
      (s.description === undefined || text(s.description)) && (s.disabled === undefined || typeof s.disabled === 'boolean') &&
      (s.votes === undefined || Number.isFinite(s.votes))) &&
    Array.isArray(e.keyTakeaways) && e.keyTakeaways.every(t => t && text(t.text) && number(t.timestampSec) &&
      (t.origin === undefined || ['viewer', 'analysis'].includes(t.origin))) &&
    Array.isArray(e.entities) && e.entities.every(t => t && text(t.name) && text(t.note) && number(t.timestampSec) &&
      ['model', 'tool', 'repo', 'paper', 'company', 'concept'].includes(t.type)) &&
    Array.isArray(e.cleanedTranscript) && e.cleanedTranscript.every(t => t && text(t.text) && number(t.startSec) && number(t.durationSec)) &&
    (e.knowledgeCards === undefined || (Array.isArray(e.knowledgeCards) &&
      // Compare the IDs the editor will use after sanitizeKnowledgeCard, without rewriting legacy data.
      distinctIds(e.knowledgeCards, c => text(c.id) ? c.id.trim().slice(0, 64) : '') &&
      e.knowledgeCards.every(c => ['t1', 't2', 't3', 't4'].includes(c.kind) && text(c.title) && text(c.body) &&
        (c.code === undefined || text(c.code)) && (c.ts === undefined || text(c.ts)) &&
        (c.createdAt === undefined || number(c.createdAt)) &&
        (c.origin === undefined || ['viewer', 'analysis', 'extraction'].includes(c.origin))))) &&
    (e.frameArtifacts === undefined || (Array.isArray(e.frameArtifacts) && distinctIds(e.frameArtifacts, f => f.id) &&
      e.frameArtifacts.every(f => text(f.text) && text(f.summary) && FRAME_ARTIFACT_KINDS.includes(f.kind) &&
        number(f.timeSec) && number(f.createdAt))));
}

export function checkPullRows(rows: unknown): asserts rows is KnowledgeEntry[] {
  const ids = new Set<string>();
  if (!Array.isArray(rows)) throw new Error('Invalid sync batch.');
  for (const row of rows) {
    if (!validPullEntry(row) || ids.has(row.videoId)) throw new Error('Invalid or duplicate sync entry.');
    ids.add(row.videoId);
  }
}

export function checkPullProfile(profile: unknown): void {
  if (profile == null) return;
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!object(profile) || ['topicsIgnore', 'topicsCare', 'topicsAllow', 'kbCategories']
    .some(key => profile[key] !== undefined && !texts(profile[key]))) throw new Error('Invalid sync profile.');
  const styles = profile.kbCategoryMeta;
  if (styles !== undefined && (!object(styles) || !Object.values(styles).every(style => object(style) &&
      (style.icon === undefined || text(style.icon)) && (style.color === undefined || text(style.color))))) {
    throw new Error('Invalid sync category metadata.');
  }
}

export function checkPullTrash(rows: unknown): void {
  if (rows === undefined) return;
  const ids = new Set<string>();
  if (!Array.isArray(rows)) throw new Error('Invalid sync trash list.');
  for (const row of rows) {
    if (!row || typeof row.videoId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(row.videoId) ||
        ids.has(row.videoId) || !number(row.trashedAt) || !row.trashedAt) {
      throw new Error('Invalid or duplicate sync trash marker.');
    }
    ids.add(row.videoId);
  }
}

// Match exported JSON irrespective of property order, including nested cards.
export function importSnapshot(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
}

export const staleImport = 'Library, Spaces or file changed. Reopen the JSON file to review it again.';

export async function planImport(rows: unknown[], entries: KnowledgeEntry[], spaces: readonly Space[]) {
  if (!Array.isArray(rows)) throw new Error('Expected an array of Library entries.');
  const existing = new Map(entries.map(e => [e.videoId, e]));
  const expected = new Map<string, KnowledgeEntry | undefined>();
  const create: KnowledgeEntry[] = [], replace: KnowledgeEntry[] = [];
  const destinations = new Set<string>();
  let duplicate = 0, invalid = 0, blocked = 0;
  for (const row of rows) {
    if (!validPullEntry(row)) { invalid++; continue; }
    if (expected.has(row.videoId)) { duplicate++; continue; }
    const prior = existing.get(row.videoId);
    expected.set(row.videoId, prior);
    if (prior && importSnapshot(prior) === importSnapshot(row)) { duplicate++; continue; }
    const target = resolveEntrySpaceId(row, spaces);
    // Do not let fallback category inference silently remap an explicit removed Space.
    if (!spaces.some(s => s.id === target) || (row.spaceId !== undefined && row.spaceId !== target) ||
        (prior && (resolveEntrySpaceId(prior, spaces) !== target || (prior.spaceId && prior.spaceId !== target)))) {
      blocked++;
      continue;
    }
    destinations.add(target);
    (prior ? replace : create).push(row);
  }
  const bytes = new TextEncoder().encode(importSnapshot([rows, [...expected], spaces.map(s => s.id)]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const token = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  const counts = (overwrite: boolean): ImportCounts => ({
    created: create.length, replaced: overwrite ? replace.length : 0,
    skipped: blocked + (overwrite ? 0 : replace.length), duplicate, invalid,
  });
  const preview: ImportPreview = {
    ...counts(false), token, conflicts: replace.length, blocked, destinations: [...destinations],
    conflictIds: replace.map(row => resolveEntrySpaceId(row, spaces) + ' / ' + row.videoId),
  };
  return {
    preview,
    commit(proof?: string, overwrite = false) {
      if ((overwrite || proof !== undefined) && proof !== token) throw new Error(staleImport);
      return { expected, writes: overwrite ? [...create, ...replace] : create, counts: counts(overwrite) };
    },
  };
}
