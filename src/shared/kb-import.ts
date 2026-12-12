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

// JSON backups contain full entries. Never turn a partial object into a replacement.
function valid(row: unknown): row is KnowledgeEntry {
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
    texts(e.tags) &&
    Array.isArray(e.chapters) && e.chapters.every(c => c && text(c.id) && text(c.title) &&
      number(c.startTime) && number(c.endTime) && text(c.source) &&
      (c.summary === undefined || text(c.summary)) && (c.topicTags === undefined || texts(c.topicTags))) &&
    Array.isArray(e.aiSponsors) && e.aiSponsors.every(s => s && text(s.uuid) && text(s.category) &&
      text(s.source) && text(s.actionType) && number(s.startTime) && number(s.endTime)) &&
    Array.isArray(e.keyTakeaways) && e.keyTakeaways.every(t => t && text(t.text) && number(t.timestampSec)) &&
    Array.isArray(e.entities) && e.entities.every(t => t && text(t.name) && text(t.type) && text(t.note) && number(t.timestampSec)) &&
    Array.isArray(e.cleanedTranscript) && e.cleanedTranscript.every(t => t && text(t.text) && number(t.startSec) && number(t.durationSec)) &&
    (e.knowledgeCards === undefined || (Array.isArray(e.knowledgeCards) && e.knowledgeCards.every(c =>
      c && text(c.id) && ['t1', 't2', 't3', 't4'].includes(c.kind) && text(c.title) && text(c.body) &&
      (c.code === undefined || text(c.code)) && (c.ts === undefined || text(c.ts))))) &&
    (e.frameArtifacts === undefined || (Array.isArray(e.frameArtifacts) && e.frameArtifacts.every(f =>
      f && text(f.id) && text(f.text) && text(f.summary) && text(f.kind) && number(f.timeSec) && number(f.createdAt))));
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
    if (!valid(row)) { invalid++; continue; }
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
