/**
 * Shared side panel state (A-7 / architecture change 9). Plain module-level values read through
 * live ES-module bindings; writes from other modules go through the setters below. `subscribe`
 * / `notify` exist for views that want change events; nothing subscribes yet, so rendering stays
 * explicit at each call site exactly as before the split.
 */
import {
  DEFAULT_SETTINGS,
  type ActiveVideoState,
  type ExtensionSettings,
  type KnowledgeEntry,
} from '../shared/types';
import type { ActivityLogEntry, QueueJob } from '../shared/types';

export type AiProviderId = ExtensionSettings['apiProvider'];
export let formProvider: AiProviderId = 'openrouter';

export let activeTabId: number | null = null;
export let videoState: ActiveVideoState | null = null;
export const tabStateByTabId = new Map<number, ActiveVideoState>();
export let openYouTubeTabs: Array<{
  id: number;
  windowId: number;
  videoId: string;
  title: string;
  active: boolean;
}> = [];
export let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
export let kbEntries: KnowledgeEntry[] = [];
export let lastWatchingRenderSig = '';
/** True once KB_LIST answered, so the setup card never flashes for users with a Library. */
export let kbLoaded = false;

export let queueJobs: QueueJob[] = [];

export let activityLogs: ActivityLogEntry[] = [];

// ---------------------------------------------------------------------------
// Change notification
// ---------------------------------------------------------------------------

export type StoreKey =
  | 'formProvider'
  | 'activeTabId'
  | 'videoState'
  | 'openYouTubeTabs'
  | 'settings'
  | 'kbEntries'
  | 'lastWatchingRenderSig'
  | 'kbLoaded'
  | 'queueJobs'
  | 'activityLogs';

type StoreListener = (key: StoreKey) => void;
const listeners = new Set<StoreListener>();

/** Registers `fn` for every setter call; returns the unsubscribe function. */
export function subscribe(fn: StoreListener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function notify(key: StoreKey): void {
  for (const fn of listeners) fn(key);
}

// ---------------------------------------------------------------------------
// Setters (ES-module bindings are read-only for importers)
// ---------------------------------------------------------------------------

export function setFormProvider(value: AiProviderId): void {
  formProvider = value;
  notify('formProvider');
}

export function setActiveTabId(value: number | null): void {
  activeTabId = value;
  notify('activeTabId');
}

export function setVideoState(value: ActiveVideoState | null): void {
  videoState = value;
  notify('videoState');
}

export function setOpenYouTubeTabs(value: typeof openYouTubeTabs): void {
  openYouTubeTabs = value;
  notify('openYouTubeTabs');
}

export function setSettings(value: ExtensionSettings): void {
  settings = value;
  notify('settings');
}

export function setKbEntries(value: KnowledgeEntry[]): void {
  kbEntries = value;
  notify('kbEntries');
}

export function setLastWatchingRenderSig(value: typeof lastWatchingRenderSig): void {
  lastWatchingRenderSig = value;
  notify('lastWatchingRenderSig');
}

export function setKbLoaded(value: typeof kbLoaded): void {
  kbLoaded = value;
  notify('kbLoaded');
}

export function setQueueJobs(value: QueueJob[]): void {
  queueJobs = value;
  notify('queueJobs');
}

export function setActivityLogs(value: ActivityLogEntry[]): void {
  activityLogs = value;
  notify('activityLogs');
}

