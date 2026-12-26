import type { KnowledgeEntry } from './types';
import { isVideo, localTopics, type Topics } from './account-watch';
import { validVideo } from './library-video';
import { computeEntryContentHash } from './chunker';
import { extractYouTubeVideoId } from './youtube-url';

export type BackupRow = { videoId: string; title?: string; contentHash?: string; backupHash?: string };
export type BackupIndex = { active: BackupRow[]; trash: Set<string>; topics?: Topics };
type JsonRecord = Record<string, unknown>;
export function requireImport(ok: unknown, issue = 'content'): asserts ok {
  if (!ok) throw new Error(issue);
}
function record(value: unknown): asserts value is JsonRecord {
  requireImport(value && typeof value === 'object' && !Array.isArray(value));
}
function only(value: unknown, fields: string): asserts value is JsonRecord {
  record(value);
  const keys = fields.split(' ');
  requireImport(Object.keys(value).every(key => keys.includes(key)));
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}
const stamp = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 8640000000000000;
const privateValue = /github_pat_|gh[poustr]_[a-z0-9]{10,}|sk-[a-z0-9_-]{16,}|AIza[a-z0-9_-]{20,}|eyJ[a-z0-9_-]{24,}\.|bearer\s+[\w.+/=-]{10,}|authorization\s*:\s*(?:basic|bearer)\s+\S+|data:[^,;\s]*;base64,|-----BEGIN [\w ]*PRIVATE KEY|[a-z]:[\\/]users[\\/]|https?:\/\/[^/\s]+:[^/\s]+@|[?&](?:access_token|key|api_key|token|signature)=/i;
function screen(value: unknown, depth = 0) {
  requireImport(depth < 16);
  if (typeof value === 'string') {
    requireImport(!privateValue.test(value));
    for (const [, token] of value.matchAll(/\bbasic\s+([\w+/=-]+)/gi)) {
      if (!token) continue;
      requireImport(token.length < 10 || /^[a-z]+$/.test(token));
      let decoded = '';
      try { decoded = atob(token.replaceAll('-', '+').replaceAll('_', '/')); } catch { /* ordinary prose */ }
      requireImport(!decoded.includes(':'));
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      requireImport(!['__proto__', 'prototype', 'constructor'].includes(key));
      screen(child, depth + 1);
    }
  }
}

export function parseBackupIndex(input: unknown): BackupIndex {
  only(input, 'version updatedAt videos trashedVideos topicsCare topicsIgnore topicsAllow kbCategories kbCategoryMeta');
  requireImport(input.version === 1 || input.version === 2, 'index');
  const removed = input.trashedVideos === undefined ? [] : input.trashedVideos;
  requireImport(Array.isArray(input.videos) && Array.isArray(removed), 'index');
  requireImport(input.videos.length + removed.length <= 5000, 'size');
  screen(input);
  const seen = new Set<string>();
  const active: BackupRow[] = [];
  const trash = new Set<string>();
  for (const row of input.videos) {
    only(row, 'videoId title channelName category tags contentHash backupHash updatedAt');
    const { videoId, contentHash, backupHash, title } = row;
    requireImport(isVideo(videoId) && !seen.has(videoId), 'index');
    requireImport(contentHash === undefined || (typeof contentHash === 'string' && /^[a-f0-9]{64}$/.test(contentHash)), 'index');
    requireImport(backupHash === undefined || (typeof backupHash === 'string' && /^[a-f0-9]{64}$/.test(backupHash)), 'index');
    requireImport(title === undefined || (typeof title === 'string' && title.length <= 2000), 'index');
    seen.add(videoId);
    active.push({ videoId, title, contentHash, backupHash });
  }
  for (const row of removed) {
    only(row, 'videoId trashedAt');
    requireImport(isVideo(row.videoId) && !seen.has(row.videoId) && stamp(row.trashedAt) && row.trashedAt, 'index');
    seen.add(row.videoId);
    trash.add(row.videoId);
  }
  const { topicsCare = [], topicsIgnore = [], topicsAllow = [] } = input;
  requireImport(strings(topicsCare) && strings(topicsIgnore) && strings(topicsAllow), 'index');
  const topics = topicsCare.length || topicsIgnore.length || topicsAllow.length
    ? localTopics({ topicsCare, topicsIgnore, topicsAllow, hideIgnoredChapters: false }) : undefined;
  return { active, trash, topics };
}

const shapes = {
  chapters: 'id title startTime endTime startSec endSec source summary relevance relevanceReason topicTags',
  cleanedTranscript: 'startSec durationSec text translation',
  keyTakeaways: 'text timestampSec source',
  entities: 'name type note timestampSec',
  aiSponsors: 'uuid category actionType startTime endTime description source votes disabled startSec endSec reason',
  knowledgeCards: 'id source kind title body code ts createdAt timestampSec',
  frameArtifacts: 'id timeSec kind text summary createdAt',
  heatmapPeaks: 'startSec endSec intensity',
  sponsorBlockRanges: 'category startTime endTime',
};
const numeric = new Set('startSec endSec durationSec startTime endTime timestampSec timeSec createdAt votes intensity'.split(' '));
function rows(value: unknown, name: keyof typeof shapes) {
  requireImport(Array.isArray(value));
  for (const row of value) {
    record(row);
    if ((name === 'keyTakeaways' || name === 'knowledgeCards') && Object.hasOwn(row, 'origin')) {
      requireImport(row.origin === 'analysis' && (row.source === undefined || row.source === 'analysis'));
      row.source = 'analysis';
      delete row.origin;
    }
    only(row, shapes[name]);
    for (const [key, field] of Object.entries(row)) {
      if (key === 'topicTags') requireImport(strings(field));
      else if (key === 'disabled') requireImport(typeof field === 'boolean');
      else if (numeric.has(key)) requireImport(Number.isFinite(field));
      else requireImport(typeof field === 'string');
    }
    if (name === 'knowledgeCards') requireImport(typeof row.title === 'string' && typeof row.body === 'string');
    if (name === 'frameArtifacts') requireImport(typeof row.id === 'string' && typeof row.text === 'string');
  }
}
function youtube(value: unknown, id?: string) {
  if (value === '' || value === undefined) return;
  requireImport(typeof value === 'string' && URL.canParse(value));
  const url = new URL(value);
  requireImport(url.protocol === 'https:' && !url.username && !url.password &&
    ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(url.host));
  if (id) requireImport(extractYouTubeVideoId(value) === id);
}

const textFields = 'videoId url title channelName channelUrl aiProviderUsed category watchStatus tldr spaceId stance myTake'.split(' ');
const numberFields = 'durationSec savedAt updatedAt trashedAt watchedSec watchedPercent sponsorBlockCount sponsorTimeStrippedSec'.split(' ');

// Legacy backupHash covers the entire original export, including progress and every cue.
// The separate contentHash samples the transcript and exists for retrieval compatibility.
export async function fullBackupHash(input: unknown) {
  const snapshot = JSON.stringify(input, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

/** Return only an active, validated Library entry. Metadata in the index never becomes an account record. */
export async function parseBackupVideo(input: unknown, row: BackupRow): Promise<KnowledgeEntry> {
  record(input);
  screen(input);
  if (row.backupHash) requireImport(row.backupHash === await fullBackupHash(input), 'hash');
  const value = structuredClone(input);
  if (Object.hasOwn(value, 'tagsOrigin')) {
    requireImport(value.tagsOrigin === 'analysis');
    delete value.tagsOrigin;
  }
  requireImport(!value.trashedAt && stamp(value.savedAt) && stamp(value.updatedAt));
  requireImport(typeof value.title === 'string' && value.title.length <= 2000 && value.title.trim());
  requireImport(row.title === undefined || value.title === row.title);
  youtube(value.url, row.videoId);
  youtube(value.channelUrl);
  for (const [key, field] of Object.entries(value)) {
    if (key === 'tags') requireImport(strings(field));
    else if (Object.hasOwn(shapes, key)) rows(field, key as keyof typeof shapes);
    else if (key === 'phoneAnalysis') {
      only(field, 'summary language lines chapters');
      rows(field.lines, 'cleanedTranscript');
      rows(field.chapters, 'chapters');
    } else if (numberFields.includes(key)) requireImport(typeof field === 'number' && Number.isFinite(field) && field >= 0);
    else requireImport(textFields.includes(key) && typeof field === 'string');
  }
  const entry = value as unknown as KnowledgeEntry;
  requireImport(validVideo(entry, row.videoId));
  requireImport(new TextEncoder().encode(JSON.stringify(entry)).length <= 1_799_000, 'size');
  if (row.contentHash) requireImport(row.contentHash === await computeEntryContentHash(entry), 'hash');
  // The account Worker strips tracking parameters and expands short links. Normalize only
  // after verifying the original backup, so readback still checks the entire stored record.
  const path = /^https:\/\/(?:www\.|m\.)?youtube\.com\/shorts\/([\w-]{11})\/?(?:[?#][^\r\n]*)?$/.exec(entry.url);
  const short = path && path[1] === row.videoId && entry.url.length <= 2048;
  entry.url = 'https://www.youtube.com/' + (short ? 'shorts/' : 'watch?v=') + row.videoId;
  requireImport(entry.channelName.length <= 320);
  if (entry.channelUrl && !/^https:\/\/(www\.)?youtube\.com\//.test(entry.channelUrl)) entry.channelUrl = '';
  return entry;
}
