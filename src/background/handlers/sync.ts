import { invalidateEntryVersions } from '../services/entry-version';
/** GitHub and Cloudflare cloud sync. */

import type { ExtensionSettings, KnowledgeEntry } from '../../shared/types';
import { commitImport, editLibraryBatch, getActiveEntries, getAllEntries } from '../../shared/kb-storage';
import {
  computeBackupHash,
  fetchKnowledgeBaseFromGithub,
  pushKnowledgeBaseToGithub,
  testGithubConnection,
} from '../../shared/github-sync';
import { pullCloudSync } from '../../shared/rag-client';
import { runJobAndWait } from '../services/bulk-jobs';
import { addActivityLog } from '../services/logs';
import { loadSettings, sanitizeSettingsPatch, saveSettings } from '../services/settings-store';
import { enqueueGithubTask, loadGithubSyncState, saveGithubSyncState } from '../services/github';
import { checkPullProfile, checkPullRows, checkPullTrash, staleImport } from '../../shared/kb-import';
import { commitLibraryWrite, ragAuthFrom, kbSync } from '../services/kb-sync';
import type { PartialHandlerRegistry } from '../router';

// Compare only the affected rows in the IndexedDB transaction. A note or
// deletion made while the network was pending must survive the entire pull.
async function commitPull(
  settings: ExtensionSettings,
  before: Map<string, KnowledgeEntry>,
  writes: KnowledgeEntry[]
) {
  if (!writes.length) return { saved: 0 };
  const expected = new Map(writes.map(row => [row.videoId, before.get(row.videoId)]));
  return editLibraryBatch(() => kbSync.saveEntries(writes, settings, async () => {
    try {
      await invalidateEntryVersions(writes.map(row => row.videoId));
      await commitLibraryWrite(() => commitImport(expected, writes));
    } catch (error) {
      if (error instanceof Error && error.message === staleImport) {
        throw new Error('The Library changed during sync. No entries were imported. Review your edits before retrying.');
      }
      throw error;
    }
  }));
}

export const syncHandlers = {
  GITHUB_TEST_CONNECTION: async (msg) => {
    const base = await loadSettings();
    const settings = msg.settings ? { ...base, ...sanitizeSettingsPatch(msg.settings) } : base;
    const info = await testGithubConnection(settings);
    return { ok: true, info };
  },

  GITHUB_PUSH_ALL: async (msg) => {
    const result = await enqueueGithubTask(async () => {
      const settings = await loadSettings();
      const entries = await getAllEntries();
      addActivityLog('github', 'info', 'Manual Push All started...');
      try {
        const res = await pushKnowledgeBaseToGithub(settings, entries, fetch, {
          forceFull: Boolean(msg.forceFull),
        });
        await saveGithubSyncState(res.syncedHashes);
        addActivityLog(
          'github',
          'success',
          `Manual Push done: ${res.pushedFiles} pushed, ${res.deltaSkippedVideos} delta-skipped`
        );
        return res;
      } catch (err) {
        addActivityLog('github', 'error', err instanceof Error ? err.message : String(err));
        throw err;
      }
    });
    return { ok: true, ...result };
  },

  GITHUB_FETCH_ALL: async () => {
    const settings = await loadSettings();
    const localEntries = await getAllEntries();
    addActivityLog('github', 'info', 'Fetching KB updates from GitHub...');
    try {
      const result = await fetchKnowledgeBaseFromGithub(settings, localEntries);
      checkPullRows(result.entriesToSave);
      checkPullProfile(result.remoteInterests);
      checkPullTrash(result.remoteTrashed);
      const before = new Map(localEntries.map(entry => [entry.videoId, entry]));
      const writes = new Map(result.entriesToSave.map(entry => [entry.videoId, entry]));
      // A newer trash marker applies to the downloaded version, if present.
      for (const { videoId, trashedAt } of result.remoteTrashed ?? []) {
        const row = writes.get(videoId) ?? before.get(videoId);
        if (row && !row.trashedAt && trashedAt > (row.updatedAt ?? 0)) {
          writes.set(videoId, { ...row, trashedAt, updatedAt: trashedAt });
        }
      }
      await commitPull(settings, before, [...writes.values()]);
      // Sync full profile: interests + categories + category icons/colors
      if (result.remoteInterests) {
        const mergedIgnore = Array.from(
          new Set([...settings.topicsIgnore, ...(result.remoteInterests.topicsIgnore ?? [])])
        );
        const mergedCare = Array.from(
          new Set([...settings.topicsCare, ...(result.remoteInterests.topicsCare ?? [])])
        );
        const mergedAllow = Array.from(
          new Set([...settings.topicsAllow, ...(result.remoteInterests.topicsAllow ?? [])])
        );
        const mergedCats = Array.from(
          new Set([...settings.kbCategories, ...(result.remoteInterests.kbCategories ?? [])])
        );
        const mergedMeta = {
          ...(result.remoteInterests.kbCategoryMeta ?? {}),
          ...(settings.kbCategoryMeta ?? {}),
        };
        await saveSettings({
          topicsIgnore: mergedIgnore,
          topicsCare: mergedCare,
          topicsAllow: mergedAllow,
          kbCategories: mergedCats,
          kbCategoryMeta: mergedMeta,
        });
      }
      await saveGithubSyncState(result.syncedHashes);
      addActivityLog(
        'github',
        'success',
        `Fetched ${result.fetchedCount} new/updated (${result.totalRemote} remote)`
      );
      return {
        ok: true,
        fetchedCount: result.fetchedCount,
        totalRemote: result.totalRemote,
      };
    } catch (err) {
      addActivityLog('github', 'error', err instanceof Error ? err.message : String(err));
      throw err;
    }
  },

  GITHUB_SYNC_STATUS: async () => {
    const settings = await loadSettings();
    const configured = Boolean(settings.githubRepo.trim() && settings.githubToken.trim());
    if (!configured) {
      return { ok: true, configured: false, unsyncedCount: 0, lastSyncedAt: 0 };
    }
    const [syncState, allEntries] = await Promise.all([loadGithubSyncState(), getAllEntries()]);
    const active = getActiveEntries(allEntries);
    let unsyncedCount = 0;
    for (const e of active) {
      const h = await computeBackupHash(e);
      if (syncState.hashes[e.videoId] !== h) unsyncedCount += 1;
    }
    return {
      ok: true,
      configured: true,
      unsyncedCount,
      lastSyncedAt: syncState.lastSyncedAt,
    };
  },

  /**
   * #23: runs as the persisted 'cloud-sync-push' job (3 videos per request, cursor persisted
   * between requests; the profile and GitHub backup go in one final request) and still answers
   * with the totals when it has finished.
   */
  CLOUD_SYNC_PUSH: async () => {
    const job = await runJobAndWait('cloud-sync-push');
    const s = job.stats;
    return {
      ok: true as const,
      syncedCount: s.syncedCount ?? 0,
      skippedCount: s.skippedCount ?? 0,
      indexedCount: s.indexedCount ?? 0,
      githubBackupQueued: Boolean(s.githubBackupQueued),
      serverTime: job.finishedAt ?? Date.now(),
      failed: job.failedCount,
      jobId: job.id,
    };
  },

  CLOUD_SYNC_PULL: async () => {
    const settings = await loadSettings();
    if (!settings.ragEndpointUrl.trim()) {
      throw new Error('Configure your Cloudflare Sync + RAG URL in Settings first.');
    }
    const localEntries = await getAllEntries();
    const remote = await pullCloudSync(settings.ragEndpointUrl, ragAuthFrom(settings), 0);
    if (remote?.ok !== true) throw new Error('Invalid cloud sync response.');
    checkPullRows(remote.entries);
    checkPullProfile(remote.profile);
    const localById = new Map(localEntries.map((e) => [e.videoId, e]));
    const newer = remote.entries
      .filter((entry) => {
        const local = localById.get(entry.videoId);
        return !local || (entry.updatedAt ?? 0) > (local.updatedAt ?? 0);
      })
      .map((entry) => {
        // A copy pushed by a build without Snap frame has no frameArtifacts: keep the local ones.
        const local = localById.get(entry.videoId);
        return !entry.frameArtifacts && local?.frameArtifacts?.length
          ? { ...entry, frameArtifacts: local.frameArtifacts }
          : entry;
      });
    const { saved } = await commitPull(settings, localById, newer);
    if (remote.profile) {
      await saveSettings({
        topicsIgnore: Array.from(new Set([...settings.topicsIgnore, ...(remote.profile.topicsIgnore ?? [])])),
        topicsCare: Array.from(new Set([...settings.topicsCare, ...(remote.profile.topicsCare ?? [])])),
        topicsAllow: Array.from(new Set([...settings.topicsAllow, ...(remote.profile.topicsAllow ?? [])])),
        kbCategories: Array.from(new Set([...settings.kbCategories, ...(remote.profile.kbCategories ?? [])])),
        kbCategoryMeta: { ...(remote.profile.kbCategoryMeta ?? {}), ...(settings.kbCategoryMeta ?? {}) },
      });
    }
    addActivityLog(
      'github',
      'success',
      `CF Cloud Pull: ${saved} new/updated (${remote.entries.length} total in D1)`
    );
    return { ok: true, saved, totalRemote: remote.entries.length };
  },
} satisfies PartialHandlerRegistry;
