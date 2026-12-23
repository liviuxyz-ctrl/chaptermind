import type { KnowledgeEntry } from '../shared/types';
import { fingerprint } from '../shared/account-providers';
import { getAllEntries, putSyncedEntry } from '../shared/kb-storage';
import type { librarySession } from './account';

type Call = Awaited<ReturnType<typeof librarySession>>;
type Moment = { id: string; videoId: string; seconds: number; note?: string | null; createdAt: number; spaceId?: string | null };
type Stamp = { revision: number; hash: string; momentsThrough?: number };
export type LibraryState = { items: Record<string, Stamp> };
export type Conflict = { video: string; title: string; revision: number; hash: string };
export type Decision = Conflict & { keep: 'local' | 'remote' };

const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{11}$/.test(id);
function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function isMoment(row: Moment, after: string) {
  return row && validId(row.videoId) && typeof row.id === 'string' && /^[\w-]{1,128}$/.test(row.id) &&
    row.id > after && Number.isSafeInteger(row.seconds) && row.seconds >= 0 &&
    Number.isSafeInteger(row.createdAt) && row.createdAt >= 0 &&
    (row.note == null || typeof row.note === 'string') &&
    (row.spaceId == null || typeof row.spaceId === 'string');
}

// Validate the payload before writing a remote record to the local Library. This also prevents a
// response for another video from being inserted under the wrong key during revision reconciliation.
function validVideo(entry: KnowledgeEntry, id: string) {
  const timestamp = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const cue = (c: { startSec: number; text: string; translation?: string }) =>
    c && typeof c.text === 'string' && timestamp(c.startSec) &&
    (c.translation == null || typeof c.translation === 'string');
  const chapter = (c: { title: string; startTime: number }) =>
    c && typeof c.title === 'string' && timestamp(c.startTime);
  const phone = entry?.phoneAnalysis;
  return entry && entry.videoId === id && typeof entry.title === 'string' && Number.isSafeInteger(entry.updatedAt) &&
    typeof entry.tldr === 'string' && typeof entry.channelName === 'string' && timestamp(entry.durationSec) &&
    timestamp(entry.savedAt) && timestamp(entry.updatedAt) && (entry.trashedAt == null || timestamp(entry.trashedAt)) &&
    (entry.spaceId == null || typeof entry.spaceId === 'string') &&
    (entry.category == null || typeof entry.category === 'string') &&
    (entry.myTake == null || typeof entry.myTake === 'string') &&
    (entry.knowledgeCards == null || Array.isArray(entry.knowledgeCards)) &&
    (entry.frameArtifacts == null || Array.isArray(entry.frameArtifacts)) &&
    Array.isArray(entry.tags) && entry.tags.every(t => typeof t === 'string') &&
    Array.isArray(entry.keyTakeaways) && entry.keyTakeaways.every(k => k && typeof k.text === 'string' && timestamp(k.timestampSec)) &&
    Array.isArray(entry.aiSponsors) && Array.isArray(entry.entities) &&
    entry.entities.every(e => e && typeof e.name === 'string' && typeof e.type === 'string' && timestamp(e.timestampSec)) &&
    Array.isArray(entry.chapters) && entry.chapters.every(chapter) &&
    Array.isArray(entry.cleanedTranscript) && entry.cleanedTranscript.every(cue) &&
    (!phone || (typeof phone.summary === 'string' && typeof phone.language === 'string' &&
      Array.isArray(phone.lines) && phone.lines.every(cue) && Array.isArray(phone.chapters) && phone.chapters.every(chapter)));
}

export function mergeMoment(entry: KnowledgeEntry | undefined, row: Moment): KnowledgeEntry {
  const { videoId, createdAt, seconds } = row;
  const text = row.note || 'Bookmark';
  const base: KnowledgeEntry = entry ?? {
    videoId, title: 'Saved YouTube video', url: 'https://www.youtube.com/watch?v=' + videoId,
    durationSec: 0, channelName: '', channelUrl: '', savedAt: createdAt, updatedAt: createdAt,
    aiProviderUsed: '', tldr: '', tags: [], chapters: [], entities: [], cleanedTranscript: [],
    keyTakeaways: [], aiSponsors: [], sponsorBlockCount: 0, sponsorTimeStrippedSec: 0,
    ...(row.spaceId ? { spaceId: row.spaceId } : {}),
  };
  if (base.keyTakeaways.some(k => k.timestampSec === seconds && k.text === text)) return base;
  return { ...base, updatedAt: Math.max(base.updatedAt, createdAt),
    keyTakeaways: [...base.keyTakeaways, { text, timestampSec: seconds }] };
}

function isNamed(entry: KnowledgeEntry) {
  const title = entry.title.trim();
  return title && title !== entry.videoId && title !== 'Saved YouTube video' && title !== 'Saved video';
}

async function withTitle(entry: KnowledgeEntry, original?: KnowledgeEntry): Promise<KnowledgeEntry> {
  if (isNamed(entry)) return entry;
  if (original && isNamed(original))
    return { ...entry, title: original.title, channelName: entry.channelName || original.channelName };
  try {
    const url = new URL('https://www.youtube.com/oembed');
    url.searchParams.set('url', 'https://www.youtube.com/watch?v=' + entry.videoId);
    url.searchParams.set('format', 'json');
    const result = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (result.ok) {
      const row = await result.json();
      if (typeof row.title === 'string' && row.title.trim() && row.title.length <= 2000 &&
          typeof row.author_name === 'string')
        return { ...entry, title: row.title.trim(), channelName: entry.channelName || row.author_name };
    }
  } catch { /* Retry public metadata next cycle. */ }
  return { ...entry, title: 'Saved YouTube video' };
}

async function readIndex(call: Call, check: () => void) {
  const remote = new Map<string, number>();
  const moments = new Map<string, Moment[]>();
  let after = '';
  for (;;) {
    check();
    const { items } = await call('index', { after });
    if (!Array.isArray(items) || items.length > 200) throw new Error('invalid index');
    for (const row of items) {
      if (!validId(row?.video) || row.video <= after || !validRevision(row.revision)) throw new Error('invalid index');
      remote.set(row.video, row.revision);
      after = row.video;
    }
    if (items.length < 200) break;
  }
  after = '';
  for (;;) {
    check();
    const { items } = await call('moments', { after });
    if (!Array.isArray(items) || items.length > 100) throw new Error('invalid moments');
    for (const row of items as Moment[]) {
      if (!isMoment(row, after)) throw new Error('invalid moments');
      const list = moments.get(row.videoId) ?? [];
      list.push(row);
      moments.set(row.videoId, list);
      after = row.id;
    }
    if (items.length < 100) break;
  }
  return { remote, moments };
}

// If both devices created the same bookmark independently, a row synthesized from that bookmark
// alone can be folded into an existing video without discarding its transcript, analysis or notes.
function onlyBookmarks(entry: KnowledgeEntry, moments: Moment[]) {
  if (!moments.some(row => row.createdAt === entry.savedAt) || entry.durationSec !== 0 ||
      entry.aiProviderUsed || entry.sponsorBlockCount || entry.sponsorTimeStrippedSec || entry.tldr || entry.phoneAnalysis ||
      entry.trashedAt || entry.myTake || entry.stance || entry.watchStatus || entry.category ||
      entry.tags.length || entry.cleanedTranscript.length || entry.chapters.length ||
      entry.knowledgeCards?.length || entry.frameArtifacts?.length || entry.entities.length ||
      entry.aiSponsors.length || entry.watchedSec || entry.watchedPercent) return false;
  return entry.keyTakeaways.length > 0 && entry.keyTakeaways.every(item =>
    moments.some(m => m.seconds === item.timestampSec && (m.note || 'Bookmark') === item.text &&
      (!entry.spaceId || entry.spaceId === m.spaceId)));
}

export async function syncVideos(call: Call, state: LibraryState, check: () => void,
    persist: () => Promise<void>, refresh: () => Promise<void>, decision?: Decision) {
  const local = new Map((await getAllEntries()).map(e => [e.videoId, e]));
  const { remote, moments } = await readIndex(call, check);
  const ids = new Set([...local.keys(), ...remote.keys(), ...moments.keys()]);
  const conflicts: Conflict[] = [];
  let changed = false;
  let active = 0;
  let skipped = 0;
  try {
    for (const video of ids) {
      check();
      if (!validId(video)) { skipped++; continue; }
      const known = state.items[video];
      const original = local.get(video);
      let revision = remote.get(video) ?? 0;
      const saves = moments.get(video) ?? [];
      const fresh = saves.filter(row => row.createdAt > (known?.momentsThrough ?? -1));
      const momentsThrough = fresh.reduce((at, row) => Math.max(at, row.createdAt), known?.momentsThrough ?? -1);
      // Do not republish a server deletion, or restore a local purge from an old index.
      if (known && revision < known.revision) { if (original) skipped++; continue; }
      if (!original && known && revision === known.revision && (!fresh.length || known.momentsThrough == null)) {
        if (known.momentsThrough == null) {
          known.momentsThrough = momentsThrough;
          await persist();
        }
        continue;
      }
      if (original?.trashedAt && !revision) continue;
      if (original && !validVideo(original, video)) { skipped++; continue; }
      const before = original ? await fingerprint(original) : '';
      let entry = original;
      let prior = known?.hash;
      try {
        if (revision && (revision !== known?.revision || !entry)) {
          check();
          const incoming = await call('read', { video });
          if (!validRevision(incoming.revision) || incoming.revision < revision || !validVideo(incoming.entry, video)) {
            skipped++;
            continue;
          }
          revision = incoming.revision;
          prior = await fingerprint(incoming.entry);
          if (original && onlyBookmarks(incoming.entry, saves) && !onlyBookmarks(original, saves)) {
            entry = original;
          } else if (original && known?.hash !== before && prior !== before && !onlyBookmarks(original, saves)) {
            const decided = decision?.video === video && decision.hash === before && decision.revision === revision;
            if (!decided) {
              conflicts.push({ video, title: original.title, revision, hash: before });
              continue;
            }
            if (decided && decision.keep === 'remote') entry = incoming.entry;
          } else entry = incoming.entry;
        }
        for (const row of fresh) entry = mergeMoment(entry, row);
        if (!entry) continue;
        if (!entry.trashedAt) entry = await withTitle(entry, original);
        const hash = await fingerprint(entry);
        check();
        if (!revision || hash !== prior) {
          const result = await call('write', { video, revision, entry });
          if (result.revision !== revision + 1) throw new Error('invalid revision');
          revision = result.revision;
        }
        if (hash !== before) {
          await call.check();
          check();
          await putSyncedEntry(entry, original, check);
          changed = true;
        }
        if (known?.hash !== hash || known.revision !== revision || known.momentsThrough !== momentsThrough) {
          state.items[video] = { hash, revision, momentsThrough };
          await persist();
        }
        if (!entry.trashedAt) active++;
      } catch (issue) {
        // Retry revision races and isolated invalid/oversized entries without starving later videos.
        if (!(issue instanceof Error) || !['Sync 400', 'Sync 404', 'Sync 409', 'Sync 413', 'conflict'].includes(issue.message))
          throw issue;
        skipped++;
      }
    }
  } finally {
    if (changed) {
      check();
      await refresh();
    }
  }
  return { count: active, conflicts, skipped };
}
