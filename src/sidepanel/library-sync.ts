import type { KnowledgeEntry } from '../shared/types';
import { fingerprint } from '../shared/account-providers';
import { validVideo } from '../shared/library-video';
import { externalEntry, retainSponsorBlockRanges } from '../shared/saved-sponsor-ranges';
import type { LibraryState, LibraryStamp } from '../shared/account-trash';
export type { LibraryState } from '../shared/account-trash';
import { getAllEntries, putSyncedEntry } from '../shared/kb-storage';
import type { librarySession } from './account';

type Call = Awaited<ReturnType<typeof librarySession>>;
type Moment = { id: string; videoId: string; seconds: number; note?: string | null; createdAt: number; spaceId?: string | null };
export type Conflict = {
  video: string;
  title: string;
  revision: number;
  hash: string;
  purged?: boolean;
  unconfirmed?: boolean;
  recovery?: 'missing' | 'older';
};
export type Decision = Conflict & { keep: 'local' | 'remote' };
export type SkipReason =
  | 'invalid-id'
  | 'unlinked-local'
  | 'hash-mismatch'
  | 'revision-regression'
  | 'invalid-local'
  | 'invalid-remote'
  | 'sync-400'
  | 'sync-404'
  | 'sync-409'
  | 'sync-413'
  | 'local-conflict';
export type SkipRecord = { reason: SkipReason; videoId?: string };
export type SkipLogger = (level: 'warn', message: string, videoId?: string) => void;

const SKIP_ERROR_REASONS: Record<string, SkipReason> = {
  'Sync 400': 'sync-400',
  'Sync 404': 'sync-404',
  'Sync 409': 'sync-409',
  'Sync 413': 'sync-413',
  conflict: 'local-conflict',
};

export function formatSkipDiagnostic(records: readonly SkipRecord[]): { message: string; videoId?: string } | null {
  if (!records.length) return null;
  if (records.length === 1) {
    const only = records[0]!;
    return {
      message: `Library sync skipped 1 video: ${only.reason}`,
      ...(only.videoId ? { videoId: only.videoId } : {}),
    };
  }
  const byReason = new Map<SkipReason, { count: number; ids: string[] }>();
  for (const rec of records) {
    const bucket = byReason.get(rec.reason) ?? { count: 0, ids: [] };
    bucket.count += 1;
    if (rec.videoId && bucket.ids.length < 3) bucket.ids.push(rec.videoId);
    byReason.set(rec.reason, bucket);
  }
  const parts: string[] = [];
  for (const [reason, { count, ids }] of byReason) {
    if (ids.length) {
      const more = count > ids.length ? ` +${count - ids.length}` : '';
      parts.push(`${reason} (${count}: ${ids.join(', ')}${more})`);
    } else {
      parts.push(`${reason} (${count})`);
    }
  }
  return { message: `Library sync skipped ${records.length} videos: ${parts.join(', ')}` };
}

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
  const existing = base.keyTakeaways.find(k => k.timestampSec === seconds && k.text === text);
  if (existing && existing.source !== 'analysis') return base;
  // A bookmark that matches an AI takeaway still belongs to the viewer after reanalysis.
  const bookmark = { text, timestampSec: seconds, source: 'bookmark' as const };
  return { ...base, updatedAt: Math.max(base.updatedAt, createdAt),
    keyTakeaways: existing ? base.keyTakeaways.map(k => k === existing ? bookmark : k) : [...base.keyTakeaways, bookmark] };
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

export async function readIndex(call: Call, check: () => void, requestRanges: boolean, importing = false) {
  const remote = new Map<string, number>();
  const moments = new Map<string, Moment[]>();
  let ranges = requestRanges;
  let createMissing = importing;
  let after = '';
  for (;;) {
    check();
    const { items, sponsorBlockRanges, missingOnlyImport } = await call('index', {
      after, ...(requestRanges ? { sponsorBlockRanges: 1 } : {}), ...(importing ? { missingOnlyImport: 1 } : {}),
    });
    if (sponsorBlockRanges !== 1) ranges = false;
    if (missingOnlyImport !== 1) createMissing = false;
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
  return { remote, moments, ranges, createMissing };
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

function pendingMoments(known: LibraryStamp | undefined, saves: Moment[]) {
  // IDs are ordered by the service, but a new save can sort before an existing one in the
  // same millisecond. Remember the entire boundary instead of a single timestamp or last ID.
  const boundary = known?.momentsThrough ?? -1;
  const seen = new Set(known?.momentIds);
  const fresh = saves.filter(row => row.createdAt > boundary || (row.createdAt === boundary && !seen.has(row.id)));
  const momentsThrough = fresh.reduce((at, row) => Math.max(at, row.createdAt), boundary);
  const ids = momentsThrough === boundary ? seen : new Set<string>();
  for (const row of fresh) if (row.createdAt === momentsThrough) ids.add(row.id);
  return { fresh, position: { momentsThrough, momentIds: [...ids].sort() } };
}

export async function syncVideos(call: Call, state: LibraryState, check: () => void,
    persist: () => Promise<void>, refresh: () => Promise<void>, decision?: Decision,
    scope: 'account' | 'profile' = 'profile', log?: SkipLogger) {
  const local = new Map((await getAllEntries()).map(e => [e.videoId, e]));
  const activeLibrary = state.accountLibrary === 'active' ||
    (state.accountLibrary !== 'paused' && 'enabled' in state && state.enabled === true);
  const { remote, moments, ranges } = await readIndex(call, check, activeLibrary);
  // Only an explicit profile opt-in may enumerate local-only rows for upload. A browser can
  // contain guest saves or an older import unrelated to the current account.
  const created = Object.keys(state.newAccountVideos ?? {});
  const ids = new Set([...(scope === 'profile' ? local.keys() : created), ...remote.keys(), ...moments.keys()]);
  const conflicts: Conflict[] = [];
  const skippedReasons: SkipRecord[] = [];
  let changed = false;
  let active = 0;
  let skipped = 0;
  const noteSkip = (reason: SkipReason, video?: string) => {
    skipped++;
    const safeVideoId = video && validId(video) ? video : undefined;
    skippedReasons.push(safeVideoId ? { reason, videoId: safeVideoId } : { reason });
  };
  try {
    for (const video of ids) {
      check();
      if (!validId(video)) { noteSkip('invalid-id'); continue; }
      const link = state.items[video];
      const known = scope === 'account' && link?.unlinked ? undefined : link;
      const original = local.get(video);
      let revision = remote.get(video) ?? 0;
      const saves = moments.get(video) ?? [];
      // An account bookmark alone is not consent to attach an unlinked local video to it.
      if (scope === 'account' && !known?.revision && !revision && original) {
        if (original.trashedAt) continue;
        if (!validVideo(original, video)) {
          noteSkip('invalid-local', video);
          continue;
        }
        const createdHash = state.newAccountVideos?.[video];
        const currentHash = await fingerprint(original);
        if (!createdHash) {
          noteSkip('unlinked-local', video);
          continue;
        }
        if (createdHash !== currentHash) {
          const decided = decision?.video === video && decision.revision === 0 && decision.hash === currentHash;
          if (decided && decision.keep === 'remote') {
            delete state.newAccountVideos![video];
            await persist();
            continue;
          }
          if (!(decided && decision.keep === 'local')) {
            conflicts.push({ video, title: original.title, revision: 0, hash: currentHash, unconfirmed: true });
            noteSkip('hash-mismatch', video);
            continue;
          }
        }
      }
      const { fresh, position } = pendingMoments(known, saves);
      const purge = !original && known?.trash;
      const previousPosition = { momentsThrough: known?.momentsThrough, momentIds: known?.momentIds };
      // A stale index must never restore a local purge or republish a deletion.
      const regressed = known && revision < known.revision;
      if (regressed && (!original || known.unlinked || known.trash || known.purgedTrash)) {
        if (original || purge) noteSkip('revision-regression', video);
        continue;
      }
      if (!original && known && !purge && revision === known.revision &&
          (!fresh.length || known.purgedTrash || known.momentsThrough == null)) {
        if (known.momentsThrough == null && !known.purgedTrash) {
          Object.assign(known, position);
          await persist();
        }
        continue;
      }
      if (original?.trashedAt && !revision) continue;
      if (original && !validVideo(original, video)) { noteSkip('invalid-local', video); continue; }
      const before = original ? await fingerprint(original) : '';
      // Older Workers know the whole entry except this field. Do not treat the local-only
      // snapshot as an edit to the rest of the video when a remote note or bookmark changes.
      const deferred = original?.sponsorBlockRanges && known?.revision && !known.unlinked &&
        known.hash !== before && known.hash === await fingerprint(externalEntry(original));
      // Bind approval to both copies, including a server reset that reuses a revision.
      async function recoveryChoice(remoteHash: string | null) {
        if (!original || !known) return;
        const recovery = remoteHash === null ? 'missing' : 'older';
        const hash = await fingerprint([known.revision, known.hash, before, remoteHash]);
        if (decision?.video === video && decision.recovery === recovery &&
            decision.hash === hash && decision.revision === revision) return decision.keep;
        noteSkip('revision-regression', video);
        conflicts.push({ video, title: original.title, revision, hash, recovery });
      }
      if (regressed && !revision && await recoveryChoice(null) !== 'local') continue;
      let entry = original;
      let prior = known?.hash;
      try {
        const unboundTrash = original?.trashedAt && !known?.trash && known?.hash !== before && !deferred;
        if (revision && (revision !== known?.revision || !entry || unboundTrash)) {
          check();
          const incoming = await call('read', { video });
          if (!validRevision(incoming.revision) || incoming.revision < revision || !validVideo(incoming.entry, video)) {
            noteSkip('invalid-remote', video);
            continue;
          }
          revision = incoming.revision;
          prior = await fingerprint(incoming.entry);
          if (!original && known && (purge || incoming.entry.trashedAt)) {
            // Permanent removal here only purged the local row. A recorded intent permits
            // changing the matching remote revision's Trash flag, never a server deletion.
            const intentHash = await fingerprint([known.hash, known.trash]);
            const approved = decision?.video === video && decision.hash === intentHash && decision.revision === revision;
            const keepAccount = approved && decision?.keep === 'remote';
            if (!incoming.entry.trashedAt && purge && revision !== purge.revision && !approved) {
              conflicts.push({ video, title: incoming.entry.title, revision, hash: intentHash, purged: true });
              continue;
            }
            if (!keepAccount) {
              const trashed: KnowledgeEntry = incoming.entry;
              if (purge && !trashed.trashedAt) {
                const marked = { ...(ranges ? trashed : externalEntry(trashed)), trashedAt: purge.at,
                  updatedAt: Math.max(trashed.updatedAt + 1, purge.at) };
                check();
                const result = await call('write', { video, revision, entry: marked });
                if (result.revision !== revision + 1) throw new Error('invalid revision');
                revision = result.revision;
                prior = await fingerprint(marked);
              }
              state.items[video] = { revision, hash: prior, ...previousPosition, purgedTrash: true };
              await persist();
              continue;
            }
          }
          if (original && known && revision < known.revision) {
            // Rebase identical data without writing it again. A different account
            // copy may contain another device's changes, even at a lower revision.
            if (prior !== before && prior !== known.hash) {
              const choice = await recoveryChoice(prior);
              if (!choice) continue;
              if (choice === 'remote') entry = retainSponsorBlockRanges(incoming.entry, original);
            }
          } else if (scope === 'account' && original && !known?.revision && prior !== before) {
            // Different copies with the same ID require an explicit choice, even if one is
            // only a bookmark. Bind the decision to both revisions and the observed local file.
            const decided = decision?.video === video && decision.hash === before && decision.revision === revision;
            if (!decided) {
              conflicts.push({ video, title: incoming.entry.title, revision, hash: before });
              continue;
            }
            if (decision.keep === 'remote') entry = incoming.entry;
          } else if (original && !original.trashedAt && onlyBookmarks(incoming.entry, saves) && !onlyBookmarks(original, saves)) {
            entry = original;
          } else if (original && !deferred && known?.hash !== before && prior !== before && !onlyBookmarks(original, saves)) {
            const decided = decision?.video === video && decision.hash === before && decision.revision === revision;
            if (!decided) {
              conflicts.push({ video, title: original.title, revision, hash: before });
              continue;
            }
            if (decided && decision.keep === 'remote') entry = incoming.entry;
          } else entry = retainSponsorBlockRanges(incoming.entry, known?.revision && !known.unlinked ? original : undefined);
        }
        // A bookmark alone never restores a trashed video. Leave it pending until a restore.
        if (!entry?.trashedAt) for (const row of fresh) entry = mergeMoment(entry, row);
        if (!entry) {
          if (state.newAccountVideos?.[video] && !revision) {
            delete state.newAccountVideos[video];
            await persist();
          }
          continue;
        }
        if (!entry.trashedAt) entry = await withTitle(entry, original);
        const localHash = await fingerprint(entry);
        // Record the exact wire hash. The snapshot stays local until a later index confirms
        // support. A second refresh against the same older Worker produces no repeat write.
        const wire = !ranges && entry.sponsorBlockRanges ? externalEntry(entry) : entry;
        const hash = wire === entry || (revision && localHash === prior) ? localHash : await fingerprint(wire);
        check();
        if (!revision || hash !== prior) {
          const result = await call('write', { video, revision, entry: wire });
          if (result.revision !== revision + 1) throw new Error('invalid revision');
          revision = result.revision;
        }
        if (localHash !== before) {
          await call.check();
          check();
          await putSyncedEntry(entry, original, check);
          changed = true;
        }
        const cursor = entry.trashedAt ? previousPosition : position;
        if (known?.hash !== hash || known.revision !== revision || known.trash || known.purgedTrash ||
            known.unlinked || state.newAccountVideos?.[video] ||
            known.momentsThrough !== cursor.momentsThrough ||
            JSON.stringify(known.momentIds) !== JSON.stringify(cursor.momentIds)) {
          state.items[video] = { hash, revision, ...cursor };
          if (state.newAccountVideos) delete state.newAccountVideos[video];
          await persist();
        }
        if (!entry.trashedAt) active++;
      } catch (issue) {
        // Retry revision races and isolated invalid/oversized entries without starving later videos.
        if (!(issue instanceof Error) || !Object.hasOwn(SKIP_ERROR_REASONS, issue.message))
          throw issue;
        noteSkip(SKIP_ERROR_REASONS[issue.message]!, video);
      }
    }
  } finally {
    if (changed) {
      check();
      await refresh();
    }
  }
  const diagnostic = formatSkipDiagnostic(skippedReasons);
  if (diagnostic) {
    if (log) {
      log('warn', diagnostic.message, diagnostic.videoId);
    } else if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
      void chrome.runtime
        .sendMessage({
          type: 'LOGS_APPEND',
          scope: 'system',
          level: 'warn',
          message: diagnostic.message,
          ...(diagnostic.videoId ? { videoId: diagnostic.videoId } : {}),
        })
        ?.catch?.(() => {});
    }
  }
  return { count: active, conflicts, skipped, skippedReasons };
}
