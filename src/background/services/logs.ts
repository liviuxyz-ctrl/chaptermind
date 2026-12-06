/** Activity log: persisted, serialised appends, broadcast to the side panel. */

import type { ActivityLogEntry, LogLevel, LogScope } from '../../shared/types';
import { appendActivityLog } from '../../shared/logs';

export const ACTIVITY_LOGS_KEY = 'chaptermind_activity_logs_v1';

let logStorageChain: Promise<void> = Promise.resolve();

export async function loadActivityLogs(): Promise<ActivityLogEntry[]> {
  try {
    const res = await chrome.storage.local.get(ACTIVITY_LOGS_KEY);
    return Array.isArray(res[ACTIVITY_LOGS_KEY]) ? (res[ACTIVITY_LOGS_KEY] as ActivityLogEntry[]) : [];
  } catch {
    return [];
  }
}

export function addActivityLog(
  scope: LogScope,
  level: LogLevel,
  message: string,
  videoId?: string
): void {
  const run = logStorageChain.then(async () => {
    const existing = await loadActivityLogs();
    const next = appendActivityLog(existing, { scope, level, message, videoId }, 120);
    await chrome.storage.local.set({ [ACTIVITY_LOGS_KEY]: next });
    chrome.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: next }).catch(() => {});
  });
  logStorageChain = run.then(
    () => undefined,
    () => undefined
  );
}

export function clearActivityLogs(): Promise<void> {
  const run = logStorageChain.then(async () => {
    await chrome.storage.local.set({ [ACTIVITY_LOGS_KEY]: [] });
    chrome.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: [] }).catch(() => {});
  });
  logStorageChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}
