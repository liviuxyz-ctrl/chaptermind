/** GitHub sync: serialised push chain, sync-state hashes, auto-push. */

import type { ExtensionSettings } from '../../shared/types';
import { getAllEntries } from '../../shared/kb-storage';
import { pushKnowledgeBaseToGithub } from '../../shared/github-sync';
import { addActivityLog } from './logs';
import { loadSettings } from './settings-store';

export const GH_SYNC_STATE_KEY = 'chaptermind_gh_sync_state';

let githubPushChain: Promise<void> = Promise.resolve();
/** True while maybeAutoPushGithub's loop owns the auto-push (one running push at most). */
let autoPushRunning = false;
/** A save arrived after the current push read the Library: run exactly one follow-up push. */
let autoPushQueued = false;
export const AUTO_PUSH_RETRY_DELAY_MS = 2000;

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

type ManualDestination = Pick<ExtensionSettings, 'githubRepo' | 'githubBranch' | 'githubFolder'>;

// Scope the last manual operation to its destination. Changing a token alone
// does not change the destination, and credentials never go into the receipt.
function destination(settings: ManualDestination) {
  return JSON.stringify([
    settings.githubRepo.trim().toLowerCase(),
    settings.githubBranch.trim() || 'main',
    settings.githubFolder.trim().replace(/^\/+|\/+$/g, '') || 'knowledge-base',
  ]);
}

export async function loadGithubSyncState(settings: ManualDestination): Promise<GithubSyncState> {
  const stored = await chrome.storage.local.get(GH_SYNC_STATE_KEY);
  const raw = stored[GH_SYNC_STATE_KEY] as (Partial<GithubSyncState> & { destination?: string }) | undefined;
  if (raw?.destination !== destination(settings) ||
      typeof raw.lastSyncedAt !== 'number' || !Number.isSafeInteger(raw.lastSyncedAt) || raw.lastSyncedAt <= 0 ||
      raw.lastSyncedAt > 8640000000000000) {
    return { lastSyncedAt: 0, hashes: {} };
  }
  return {
    lastSyncedAt: raw.lastSyncedAt,
    hashes: raw.hashes && typeof raw.hashes === 'object' && !Array.isArray(raw.hashes) ? raw.hashes : {},
  };
}

export async function saveGithubSyncState(settings: ManualDestination, hashes: Record<string, string>) {
  await chrome.storage.local.set({
    [GH_SYNC_STATE_KEY]: { destination: destination(settings), lastSyncedAt: Date.now(), hashes },
  });
}

function autoPushConfigured(s: ExtensionSettings): boolean {
  return Boolean(s.githubAutoPush && s.githubRepo.trim() && s.githubToken.trim());
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function runAutoPushOnce(): Promise<void> {
  const latestSettings = await loadSettings();
  if (!autoPushConfigured(latestSettings)) return;
  const allEntries = await getAllEntries();
  addActivityLog('github', 'info', `Auto-pushing KB (${allEntries.filter((e) => !e.trashedAt).length} active)...`);
  let res: Awaited<ReturnType<typeof pushKnowledgeBaseToGithub>>;
  try {
    res = await pushKnowledgeBaseToGithub(latestSettings, allEntries);
  } catch (firstErr) {
    // 1 automatic retry for transient network/GitHub blips; keep both causes if it fails too.
    await new Promise((r) => setTimeout(r, AUTO_PUSH_RETRY_DELAY_MS));
    try {
      res = await pushKnowledgeBaseToGithub(latestSettings, allEntries);
    } catch (retryErr) {
      throw new Error(
        `${errMessage(retryErr)} (retry failed; first attempt: ${errMessage(firstErr)})`
      );
    }
  }
  await saveGithubSyncState(latestSettings, res.syncedHashes);
  addActivityLog(
    'github',
    'success',
    `Auto-push done: ${res.pushedFiles} pushed, ${res.deltaSkippedVideos} delta-skipped`
  );
}

/**
 * Auto-push after a Library change. At most one auto-push runs and at most one more is queued:
 * calls that arrive while a push is pending or running fold into that single follow-up push
 * (it reads the Library when it starts, so it covers all of them). Never rejects: a failure is
 * logged once, with the real cause, here.
 */
export async function maybeAutoPushGithub(settings: ExtensionSettings): Promise<void> {
  if (!autoPushConfigured(settings)) return;
  autoPushQueued = true;
  if (autoPushRunning) return;
  autoPushRunning = true;
  try {
    while (autoPushQueued) {
      await enqueueGithubTask(async () => {
        // Cleared when the push actually starts (it may wait behind a manual push/pull), so
        // every call made before this point is covered by this push.
        autoPushQueued = false;
        try {
          await runAutoPushOnce();
        } catch (err) {
          addActivityLog('github', 'error', `Auto-push failed: ${errMessage(err)}`);
        }
      });
    }
  } finally {
    autoPushRunning = false;
  }
}
