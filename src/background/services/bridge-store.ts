/** Subscription bridge tasks (storage.session with an in-memory fallback) and AI-site tabs. */

import type { BridgeTask, SubscriptionProvider } from '../../shared/types';

export const BRIDGE_TASK_KEY = 'chaptermind_bridge_task';

let memoryBridgeTasks: Partial<Record<SubscriptionProvider, BridgeTask>> = {};

export async function readAllBridgeTasks(): Promise<Partial<Record<SubscriptionProvider, BridgeTask>>> {
  try {
    const res = await chrome.storage.session.get(BRIDGE_TASK_KEY);
    const raw = res[BRIDGE_TASK_KEY];
    if (raw && typeof raw === 'object' && !('id' in raw)) {
      return raw as Partial<Record<SubscriptionProvider, BridgeTask>>;
    }
    if (raw && typeof raw === 'object' && 'id' in raw) {
      const legacy = raw as BridgeTask;
      return { [legacy.provider]: legacy };
    }
  } catch {
    // storage.session fallback to memoryBridgeTasks
  }
  return { ...memoryBridgeTasks };
}

export async function setBridgeTask(task: BridgeTask | null, provider?: SubscriptionProvider) {
  const next = await readAllBridgeTasks();
  if (task) {
    next[task.provider] = task;
  } else if (provider) {
    delete next[provider];
  } else {
    for (const k of Object.keys(next) as SubscriptionProvider[]) {
      delete next[k];
    }
  }
  memoryBridgeTasks = next;
  try {
    if (Object.keys(next).length > 0) {
      await chrome.storage.session.set({ [BRIDGE_TASK_KEY]: next });
    } else {
      await chrome.storage.session.remove(BRIDGE_TASK_KEY);
    }
  } catch {
    // storage.session fallback to memoryBridgeTasks
  }
}

export async function getBridgeTask(
  provider?: SubscriptionProvider,
  taskId?: string
): Promise<BridgeTask | null> {
  const all = await readAllBridgeTasks();
  const tasks = Object.values(all).filter((t): t is BridgeTask => Boolean(t));
  if (taskId) {
    return tasks.find((t) => t.id === taskId) ?? null;
  }
  if (provider) {
    return all[provider] ?? null;
  }
  tasks.sort((a, b) => b.createdAt - a.createdAt);
  return tasks[0] ?? null;
}

export function getSubscriptionUrl(provider: SubscriptionProvider): { url: string; matchPattern: string } {
  if (provider === 'chatgpt') {
    return { url: 'https://chatgpt.com/', matchPattern: 'https://chatgpt.com/*' };
  }
  if (provider === 'claude') {
    return { url: 'https://claude.ai/new', matchPattern: 'https://claude.ai/*' };
  }
  return { url: 'https://gemini.google.com/app', matchPattern: 'https://gemini.google.com/*' };
}

export async function openOrFocusSubscriptionTab(provider: SubscriptionProvider): Promise<void> {
  const target = getSubscriptionUrl(provider);
  const existing = await chrome.tabs.query({ url: target.matchPattern });
  if (existing[0]?.id) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId) {
      await chrome.windows.update(existing[0].windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: target.url, active: true });
}
