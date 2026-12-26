import type { KnowledgeEntry } from '../shared/types';
import { localTopics, watchIndex, type Topics } from '../shared/account-watch';
import { syncLock, syncOwnerKey, syncStateKey, type LibraryState } from '../shared/account-trash';
import { belongsToAccount } from '../shared/profile-boundary';
import { getAllEntries, getEntry } from '../shared/kb-storage';
import { openBackupZip } from '../shared/legacy-archive';
import { fullBackupHash, parseBackupIndex, parseBackupVideo, requireImport, type BackupIndex } from '../shared/legacy-import';
import { librarySession, managedBackup } from './account';
import { readIndex } from './library-sync';
import { reserveLibraryRequests, type LibraryActivity } from './library-pace';

type Call = Awaited<ReturnType<typeof librarySession>>;
export type BackupSource = {
  label: string;
  index: BackupIndex;
  orphaned: number;
  read: (id: string, activity?: LibraryActivity) => Promise<unknown>;
  verify?: () => Promise<void>;
};
export type BackupReview = {
  owner: string; source: string; active: number; trash: number; orphaned: number;
  existing: number; invalid: number; newEntries: KnowledgeEntry[]; topics?: Topics;
  topicsSkipped: boolean; createMissing: boolean; verify: () => Promise<void>;
};
export type ImportProgress = (done: number, total: number, waitSeconds?: number) => void;

export async function zipBackup(file: Blob): Promise<BackupSource> {
  const zip = await openBackupZip(file);
  const index = parseBackupIndex(zip.index);
  for (const { videoId } of index.active) zip.files.delete(videoId);
  for (const videoId of index.trash) zip.files.delete(videoId);
  return { label: 'GitHub ZIP', index, orphaned: zip.files.size, read: zip.read };
}

export async function linkedBackup(owner: string): Promise<BackupSource> {
  const name = 'chaptermind-kb';
  const inspect = () => managedBackup(owner, { op: 'legacy-index', name });
  const result = await inspect();
  const { head, repository, orphaned } = result;
  requireImport(typeof repository === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/chaptermind-kb$/i.test(repository));
  requireImport(typeof head === 'string' && /^[a-f0-9]{40}$/.test(head));
  requireImport(typeof orphaned === 'number' && Number.isSafeInteger(orphaned) && orphaned >= 0);
  return {
    label: repository, index: parseBackupIndex(result.index), orphaned,
    read: async (video, activity) => {
      // The linked source performs both a session check and a repository read.
      await reserveLibraryRequests(2, activity);
      return (await managedBackup(owner, { op: 'legacy-read', name, head, video })).entry;
    },
    verify: async () => {
      const current = await inspect();
      requireImport(current.head === head && current.repository === repository, 'changed');
    },
  };
}

async function destination(owner: string, call: Call, check: () => void, topics: boolean) {
  check();
  const key = syncStateKey(owner);
  const stored = await chrome.storage.local.get([key, syncOwnerKey]);
  const state = stored[key] as (LibraryState & { enabled?: boolean }) | undefined;
  requireImport(stored[syncOwnerKey] === owner && await belongsToAccount(owner), 'session');
  requireImport(state && state.accountLibrary !== 'paused' && (state.accountLibrary === 'active' || state.enabled), 'paused');
  const { remote, moments, ranges, createMissing } = await readIndex(call, check, true, true);
  // Include local Trash, remote tombstones, moment-only saves and prior local purge stamps.
  // Importing an old file must never resurrect a removed record or turn a bookmark into a full video.
  const occupied = new Set([...remote.keys(), ...moments.keys(), ...Object.keys(state.items),
    ...(await getAllEntries()).map(item => item.videoId)]);
  check();
  const allowTopics = topics && watchIndex(await call('watchIndex')).topics.revision === 0;
  check();
  return { occupied, ranges, allowTopics, createMissing };
}

/** No Library writes while inspecting a backup. Keep this review in panel memory only. */
export async function reviewBackup(owner: string, source: BackupSource, check: () => void, progress: ImportProgress) {
  check();
  const { active, topics } = source.index;
  const call = await librarySession(owner, { check, waiting: seconds => progress(0, active.length, seconds) });
  const { occupied, allowTopics, ranges, createMissing } = await destination(owner, call, check, !!topics);
  const review: BackupReview = {
    owner, source: source.label, active: active.length, trash: source.index.trash.size, orphaned: source.orphaned,
    createMissing,
    existing: 0, invalid: 0, newEntries: [], topics: allowTopics ? topics : undefined, topicsSkipped: !!topics && !allowTopics,
    verify: async () => { await call.check(); await source.verify?.(); await call.check(); },
  };
  let total = 0;
  const candidates = active.filter(row => !occupied.has(row.videoId));
  review.existing = active.length - candidates.length;
  progress(0, candidates.length);
  for (const [position, row] of candidates.entries()) {
    check();
    let entry: KnowledgeEntry;
    try {
      const raw = await source.read(row.videoId, { check, waiting: seconds => progress(position, candidates.length, seconds) });
      check();
      entry = await parseBackupVideo(raw, row);
      requireImport(ranges || !entry.sponsorBlockRanges, 'content');
    } catch (problem) {
      // Only a bad individual record can be skipped. Expiry, changed source, cancellation,
      // permission loss, size and rate limits must stop the entire preview.
      if (!(problem instanceof Error) || !['content', 'hash', 'missing'].includes(problem.message)) throw problem;
      review.invalid++;
      progress(position + 1, candidates.length);
      continue;
    }
    total += new TextEncoder().encode(JSON.stringify(entry)).length;
    requireImport(total <= 24 * 1024 * 1024, 'size');
    review.newEntries.push(entry);
    progress(position + 1, candidates.length);
  }
  await call.check();
  check();
  return review;
}

export type ImportResult = { created: number; conflicts: number; topics: boolean };
const conflict = (error: unknown) => error instanceof Error && error.message === 'Sync 409';

/** Reopen the original account and compare the latest index under the normal sync lock.
 * A zero revision is create-only on the Worker. Retrying rebuilds a fresh missing list. */
export async function commitBackup(owner: string, review: BackupReview, selected: Set<string>, includeTopics: boolean,
    check: () => void, progress: ImportProgress): Promise<ImportResult> {
  requireImport(owner === review.owner, 'session');
  const chosen = review.newEntries.filter(e => selected.has(e.videoId));
  requireImport(selected.size === chosen.length && (chosen.length || includeTopics && review.topics));
  check();
  await review.verify();
  check();
  return navigator.locks.request(syncLock, async () => {
    check();
    let done = 0;
    const call = await librarySession(owner, { check, waiting: seconds => progress(done, chosen.length, seconds) });
    const { occupied, allowTopics, ranges, createMissing } =
      await destination(owner, call, check, includeTopics && !!review.topics);
    // Never silently downgrade a reviewed atomic import if the service changes underneath it.
    requireImport(!review.createMissing || createMissing, 'changed');
    const result = { created: 0, conflicts: 0, topics: false };
    for (const [position, entry] of chosen.entries()) {
      check();
      const video = entry.videoId;
      if (occupied.has(video) || await getEntry(video)) {
        result.conflicts++;
      } else {
        requireImport(ranges || !entry.sponsorBlockRanges, 'changed');
        check();
        try {
          // New services also protect a bookmark added between the final index and insertion.
          // Earlier services enforce revision zero and retain any concurrent bookmarks.
          const saved = await call(createMissing ? 'createMissing' : 'write', { video, revision: 0, entry });
          requireImport(saved.revision === 1, 'verify');
          const copy = createMissing ? saved : await call('read', { video });
          requireImport(copy.revision === 1 && await fullBackupHash(copy.entry) === await fullBackupHash(entry), 'verify');
          result.created++;
        } catch (error) {
          if (!conflict(error)) throw error;
          result.conflicts++;
        }
      }
      check();
      done = position + 1;
      progress(done, chosen.length);
    }
    if (includeTopics && review.topics && allowTopics) {
      check();
      try {
        const settings = localTopics(review.topics);
        const saved = await call('setTopics', { revision: 0, settings });
        const copy = watchIndex(await call('watchIndex')).topics;
        requireImport(saved.revision === 1 && copy.revision === 1 &&
          await fullBackupHash(copy.settings) === await fullBackupHash(settings), 'verify');
        result.topics = true;
      } catch (error) {
        if (!conflict(error)) throw error;
        result.conflicts++;
      }
    } else if (includeTopics && review.topics) result.conflicts++;
    check();
    await call.check();
    return result;
  });
}
