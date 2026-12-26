/** Session-only handoffs. Opening a chat tab always requires a fresh, explicit panel action. */
import type { BridgeTask, ExtensionSettings, SubscriptionProvider } from '../../shared/types';
import { WEB_APPS, WEB_TAB_ACCESS, WEB_TASK_LIFETIME } from '../../shared/web-tabs';
import { throwIfCancelled } from './jobs';

export const BRIDGE_TASK_KEY = 'chaptermind_bridge_task';
const SCRIPT_FILE = 'content-ai-bridge.js';
const scriptId = (app: string) => 'chaptermind-web-' + app;

type Tasks = Partial<Record<SubscriptionProvider, BridgeTask>>;
let handoffs = new AbortController();
let writes = Promise.resolve();

export const webTabSignal = () => handoffs.signal;

export async function hasWebTabAccess(): Promise<boolean> {
  try {
    return await chrome.permissions.contains(WEB_TAB_ACCESS);
  } catch {
    return false;
  }
}

export async function requireWebTabs(settings: ExtensionSettings, signal: AbortSignal) {
  if (settings.webTabsEnabled !== true || !(await hasWebTabAccess())) {
    throw new Error('Web tabs are off.');
  }
  throwIfCancelled(signal);
}

// Keep an old handoff from writing its prompt back after the user switches the feature off.
function serialize<T>(fn: () => Promise<T>) {
  const write = writes.then(fn);
  writes = write.then(() => {}, () => {});
  return write;
}

async function readTasks(): Promise<Tasks> {
  const stored = await chrome.storage.session.get(BRIDGE_TASK_KEY);
  const tasks: Tasks = stored[BRIDGE_TASK_KEY] ?? {};
  // Pending tasks from an older build were not bound to a destination tab. Never resume one.
  return Object.fromEntries(Object.entries(tasks).filter(([id, task]) =>
    Object.hasOwn(WEB_APPS, id) && task?.provider === id && typeof task.chatTabId === 'number'));
}

export async function getBridgeTask(provider: SubscriptionProvider, tabId: number | undefined) {
  const task = (await readTasks())[provider];
  if (!task) return null;
  if (Date.now() - task.createdAt >= WEB_TASK_LIFETIME) {
    await clearBridgeTask(task);
    return null;
  }
  return task.chatTabId === tabId ? task : null;
}

function unregister(provider: string) {
  // The registration may already be gone after permission revocation or a browser restart.
  return chrome.scripting?.unregisterContentScripts({ ids: [scriptId(provider)] }).catch(() => {});
}

export function clearBridgeTask(task: BridgeTask) {
  return serialize(async () => {
    const tasks = await readTasks();
    if (tasks[task.provider]?.id !== task.id) return;
    delete tasks[task.provider];
    if (Object.keys(tasks).length) await chrome.storage.session.set({ [BRIDGE_TASK_KEY]: tasks });
    else await chrome.storage.session.remove(BRIDGE_TASK_KEY);
    await unregister(task.provider);
  });
}

function dismiss(task: BridgeTask) {
  if (typeof task.chatTabId !== 'number') return;
  return chrome.tabs.sendMessage(task.chatTabId, { type: 'DISMISS_WEB_TASK', taskId: task.id }).catch(() => {});
}

/** Cancel unfinished work, including a lookup waiting on the index, without touching saved entries or tabs. */
export function resetWebTabs(releaseAccess: boolean) {
  handoffs.abort();
  handoffs = new AbortController();
  return serialize(async () => {
    try {
      const tasks = await readTasks();
      await chrome.storage.session.remove(BRIDGE_TASK_KEY);
      // Removing registrations alone does not remove a pill already on an open page.
      await Promise.all(Object.values(tasks).map(dismiss));
    } finally {
      await Promise.all(Object.keys(WEB_APPS).map(unregister));
      if (releaseAccess) await chrome.permissions.remove(WEB_TAB_ACCESS).catch(() => {});
    }
  });
}

export function openOrFocusSubscriptionTab(
  draft: Omit<BridgeTask, 'chatTabId'>,
  showPill: boolean,
  signal: AbortSignal
) {
  return serialize(async () => {
    throwIfCancelled(signal);
    const { url } = WEB_APPS[draft.provider];
    const match = new URL(url).origin + '/*';
    const [existing] = await chrome.tabs.query({ url: match });
    throwIfCancelled(signal);
    if (showPill) {
      // New documents (including sign-in redirects) only need the bridge after a real handoff.
      const id = scriptId(draft.provider);
      const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
      throwIfCancelled(signal);
      if (!scripts.length) {
        await chrome.scripting.registerContentScripts([{
          id, matches: [match], js: [SCRIPT_FILE], persistAcrossSessions: false,
        }]);
      }
    }
    throwIfCancelled(signal);
    const tab = existing ?? await chrome.tabs.create({ url, active: true });
    throwIfCancelled(signal);
    if (typeof tab.id !== 'number') throw new Error('Could not open the selected tab.');
    if (showPill) {
      const tasks = await readTasks();
      const previous = tasks[draft.provider];
      if (previous) await dismiss(previous);
      throwIfCancelled(signal);
      tasks[draft.provider] = { ...draft, chatTabId: tab.id };
      await chrome.storage.session.set({ [BRIDGE_TASK_KEY]: tasks });
      throwIfCancelled(signal);
      // A document that was open before registration will not run the script automatically.
      if (existing || (await chrome.tabs.get(tab.id)).status === 'complete') {
        throwIfCancelled(signal);
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [SCRIPT_FILE] });
      }
    }
    if (existing) {
      throwIfCancelled(signal);
      await chrome.tabs.update(tab.id, { active: true });
      throwIfCancelled(signal);
      if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    }
    throwIfCancelled(signal);
  });
}
