/** GitHub and Cloudflare cloud sync. */

import type { KnowledgeEntry } from '../../shared/types';
import { getActiveEntries, getAllEntries, getEntry } from '../../shared/kb-storage';
import {
  fetchKnowledgeBaseFromGithub,
  pushKnowledgeBaseToGithub,
  testGithubConnection,
} from '../../shared/github-sync';
import { computeEntryContentHash } from '../../shared/chunker';
import { externalEntry } from '../../shared/saved-sponsor-ranges';
import { pullCloudSync } from '../../shared/rag-client';
import { runJobAndWait } from '../services/bulk-jobs';
import { addActivityLog } from '../services/logs';
import { loadSettings, sanitizeSettingsPatch, saveSettings } from '../services/settings-store';
import { enqueueGithubTask, loadGithubSyncState, saveGithubSyncState } from '../services/github';
import { ragAuthFrom, kbSync } from '../services/kb-sync';
import type { PartialHandlerRegistry } from '../router';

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
        await saveGithubSyncState(settings, res.syncedHashes);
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
      // #17: persist entries and their outbox ops first, then drain.
      await kbSync.saveEntries(result.entriesToSave, settings);
      // Sync remote Trash state
      if (result.remoteTrashed?.length) {
        const toTrash: KnowledgeEntry[] = [];
        for (const t of result.remoteTrashed) {
          const local = await getEntry(t.videoId);
          if (local && !local.trashedAt && t.trashedAt > (local.updatedAt ?? 0)) {
            toTrash.push({ ...local, trashedAt: t.trashedAt, updatedAt: t.trashedAt });
          }
        }
        await kbSync.saveEntries(toTrash, settings);
      }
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
      await saveGithubSyncState(settings, result.syncedHashes);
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
    const [syncState, allEntries] = await Promise.all([loadGithubSyncState(settings), getAllEntries()]);
    const active = getActiveEntries(allEntries);
    let unsyncedCount = 0;
    for (const e of active) {
      const h = await computeEntryContentHash(e);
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
    const [remote, localEntries] = await Promise.all([
      pullCloudSync(settings.ragEndpointUrl, ragAuthFrom(settings), 0),
      getAllEntries(),
    ]);
    const localById = new Map(localEntries.map((e) => [e.videoId, e]));
    const newer = (remote.entries ?? [])
      .filter((entry) => {
        if (!entry?.videoId) return false;
        const local = localById.get(entry.videoId);
        return !local || (entry.updatedAt ?? 0) > (local.updatedAt ?? 0);
      })
      .map((entry) => {
        // A copy pushed by a build without Snap frame has no frameArtifacts: keep the local ones.
        const local = localById.get(entry.videoId);
        const merged = !entry.frameArtifacts && local?.frameArtifacts?.length
          ? { ...entry, frameArtifacts: local.frameArtifacts }
          : entry;
        return externalEntry(merged);
      });
    // #17: persist entries and their outbox ops first, then drain.
    const { saved } = await kbSync.saveEntries(newer, settings);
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
