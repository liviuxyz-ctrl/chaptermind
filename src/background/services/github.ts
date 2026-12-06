/** GitHub sync: serialised push chain, sync-state hashes, auto-push. */

import type { ExtensionSettings } from '../../shared/types';
import { getAllEntries } from '../../shared/kb-storage';
import { pushKnowledgeBaseToGithub } from '../../shared/github-sync';
import { addActivityLog } from './logs';
import { loadSettings } from './settings-store';

export const GH_SYNC_STATE_KEY = 'chaptermind_gh_sync_state';

let githubPushChain: Promise<void> = Promise.resolve();
let autoPushQueued = false;

export function enqueueGithubTask<T>(fn: () => Promise<T>): Promise<T> {
  const next = githubPushChain.then(fn, fn);
  githubPushChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export interface GithubSyncState {
  lastSyncedAt: number;
  hashes: Record<string, string>;
}

export async function loadGithubSyncState(): Promise<GithubSyncState> {
  const stored = await chrome.storage.local.get(GH_SYNC_STATE_KEY);
  const raw = stored[GH_SYNC_STATE_KEY] as Partial<GithubSyncState> | undefined;
  return {
    lastSyncedAt: typeof raw?.lastSyncedAt === 'number' ? raw.lastSyncedAt : 0,
    hashes: raw?.hashes && typeof raw.hashes === 'object' ? raw.hashes : {},
  };
}

export async function saveGithubSyncState(hashes: Record<string, string>) {
  await chrome.storage.local.set({
    [GH_SYNC_STATE_KEY]: { lastSyncedAt: Date.now(), hashes },
  });
}

export async function maybeAutoPushGithub(settings: ExtensionSettings): Promise<void> {
  if (!settings.githubAutoPush || !settings.githubRepo.trim() || !settings.githubToken.trim()) {
    return;
  }
  if (autoPushQueued) return;
  autoPushQueued = true;
  try {
    await enqueueGithubTask(async () => {
      autoPushQueued = false;
      const latestSettings = await loadSettings();
      if (
        !latestSettings.githubAutoPush ||
        !latestSettings.githubRepo.trim() ||
        !latestSettings.githubToken.trim()
      ) {
        return;
      }
      const allEntries = await getAllEntries();
      addActivityLog('github', 'info', `Auto-pushing KB (${allEntries.filter((e) => !e.trashedAt).length} active)...`);
      let res;
      try {
        res = await pushKnowledgeBaseToGithub(latestSettings, allEntries);
      } catch (firstErr) {
        // 1 automatic retry after 2s for transient network/GitHub blips
        await new Promise((r) => setTimeout(r, 2000));
        res = await pushKnowledgeBaseToGithub(latestSettings, allEntries);
        if (!res) throw firstErr;
      }
      await saveGithubSyncState(res.syncedHashes);
      addActivityLog(
        'github',
        'success',
        `Auto-push done: ${res.pushedFiles} pushed, ${res.deltaSkippedVideos} delta-skipped`
      );
    });
  } finally {
    autoPushQueued = false;
  }
}
