import type { BridgeTask, RuntimeMessage, SubscriptionProvider } from './types';

/**
 * Per-origin sender policy for the service-worker message router (review S-9, S-10, S-11).
 * Pure functions only, so the policy can be unit-tested without chrome.*.
 */

export type MessageType = RuntimeMessage['type'];

export type SenderContext =
  | { kind: 'extension' }
  | { kind: 'youtube' }
  | { kind: 'ai-bridge'; provider: SubscriptionProvider }
  | { kind: 'unknown' };

/** Minimal shape of chrome.runtime.MessageSender used by the policy. */
export interface SenderLike {
  id?: string;
  url?: string;
  origin?: string;
  tab?: { id?: number } | undefined;
}

/** Messages the YouTube content script may send. */
export const YOUTUBE_ALLOWED: ReadonlySet<MessageType> = new Set<MessageType>([
  'SETTINGS_GET',
  'SETTINGS_SAVE',
  'FETCH_SPONSORBLOCK',
  'KB_GET',
  'KB_IDS_GET',
  'QUEUE_ADD',
  'QUEUE_LIST',
  'HEADLESS_TRANSCRIPT_CAPTURED',
  'OPEN_SIDEPANEL',
  // #21: pinned spans ("Keep watching" / "Watch Anyway" in the player pin the span).
  'PROTECTED_SPANS_GET',
  'PROTECTED_SPAN_SET',
  // Opt-in persisted Deep Skip Scan segments for the current video.
  'DEEP_SCAN_GET',
  // Silent watch-progress tracking for saved Library videos.
  'KB_UPDATE_WATCH_PROGRESS',
  // Compartmentalized Spaces list + active Space for Work/Learning Focus Mode.
  'SPACES_GET',
  // 1-click on-player Snap button & Alt+V quick capture from YouTube watch page.
  'FRAME_QUICK_SNAP',
  // GET_EPHEMERAL is not here: it returns a full entry with transcript and nothing in the content
  // script sends it (the player gets unsaved analyses pushed via APPLY_ANALYSIS).
  // F2: topic watchlist badges on thumbnails (titles in, level/reason out; no transcripts).
  'WATCHLIST_SCORE',
  // Opt-in Discovery cards for the top-level Home tab. No Library or open-tab data.
  'HOME_RADAR_GET',
  // LIMITS_GET is not here: quota rows (Worker, GitHub, AI provider) are for the side panel only.
]);

/** Messages the AI-site bridge script (chatgpt.com / claude.ai / gemini.google.com) may send. */
export const AI_BRIDGE_ALLOWED: ReadonlySet<MessageType> = new Set<MessageType>([
  'GET_BRIDGE_TASK',
  'CLEAR_BRIDGE_TASK',
  'IMPORT_BRIDGE_RESPONSE',
]);

/** Broadcasts meant for the side panel — the service worker ignores them. */
export const BROADCAST_ONLY: ReadonlySet<MessageType> = new Set<MessageType>([
  'VIDEO_STATE_CHANGED',
  'ANALYSIS_COMPLETED',
  'BRIDGE_KB_ANSWER_READY',
  'BRIDGE_ANALYSIS_READY',
  'QUEUE_UPDATED',
  'LOGS_UPDATED',
  'OPENROUTER_USAGE_UPDATED',
  'PROTECTED_SPANS_UPDATED',
  'CLIP_COLLECTIONS_UPDATED',
  'JOB_UPDATED',
  'FRAME_SNAP_STARTED',
  'FRAME_SNAP_RESULT',
]);

const YOUTUBE_ORIGINS = new Set(['https://www.youtube.com']);
const AI_BRIDGE_ORIGINS: Record<string, SubscriptionProvider> = {
  'https://chatgpt.com': 'chatgpt',
  'https://claude.ai': 'claude',
  'https://gemini.google.com': 'gemini',
};

function senderOrigin(sender: SenderLike): string {
  if (sender.origin && sender.origin !== 'null') return sender.origin;
  try {
    return sender.url ? new URL(sender.url).origin : '';
  } catch {
    return '';
  }
}

/**
 * Classify a sender that already passed the `sender.id === chrome.runtime.id` check.
 * `sender.url` / `sender.origin` are set by the browser, not by the sending script: a content
 * script reports the web page it runs in and can never report a chrome-extension:// origin.
 * An extension page is trusted whether it is shown in the side panel (no tab) or opened in a
 * tab (chrome-extension://<id>/sidepanel.html, used by the e2e tests and pop-out views).
 * A tab-less sender that is not on the extension origin is unknown.
 */
export function classifySender(sender: SenderLike, extensionOrigin: string): SenderContext {
  const extOrigin = extensionOrigin.replace(/\/+$/, '');
  const url = sender.url ?? '';
  const urlIsExtension = Boolean(extOrigin) && (url === extOrigin || url.startsWith(`${extOrigin}/`));
  const originIsExtension = !sender.origin || sender.origin === 'null' || sender.origin === extOrigin;
  if (urlIsExtension && originIsExtension) return { kind: 'extension' };
  if (!sender.tab) return { kind: 'unknown' };
  const origin = senderOrigin(sender);
  if (YOUTUBE_ORIGINS.has(origin)) return { kind: 'youtube' };
  const provider = AI_BRIDGE_ORIGINS[origin];
  if (provider) return { kind: 'ai-bridge', provider };
  return { kind: 'unknown' };
}

export function isMessageAllowed(context: SenderContext, type: MessageType): boolean {
  switch (context.kind) {
    case 'extension':
      return true;
    case 'youtube':
      return YOUTUBE_ALLOWED.has(type);
    case 'ai-bridge':
      return AI_BRIDGE_ALLOWED.has(type);
    default:
      return false;
  }
}

export type SenderPolicyDecision =
  | { action: 'ignore' }
  | { action: 'reject'; error: string; context: SenderContext }
  | { action: 'handle'; context: SenderContext };

/**
 * Full router decision: ignore foreign senders and side-panel broadcasts, reject message types the
 * sender's origin may not send, otherwise handle.
 */
export function evaluateSenderPolicy(
  msg: unknown,
  sender: SenderLike,
  runtimeId: string,
  extensionOrigin: string
): SenderPolicyDecision {
  if (sender.id !== runtimeId || !msg || typeof msg !== 'object') return { action: 'ignore' };
  const type = (msg as { type?: unknown }).type;
  if (typeof type !== 'string') return { action: 'ignore' };
  if (BROADCAST_ONLY.has(type as MessageType)) return { action: 'ignore' };
  const context = classifySender(sender, extensionOrigin);
  if (!isMessageAllowed(context, type as MessageType)) {
    return {
      action: 'reject',
      error: `Message "${type}" is not allowed from this sender.`,
      context,
    };
  }
  return { action: 'handle', context };
}

/** What the AI-site bridge script needs from a task — no video metadata or transcript (S-9). */
export interface BridgeTaskView {
  id: string;
  kind: BridgeTask['kind'];
  provider: SubscriptionProvider;
  prompt: string;
  createdAt: number;
  title?: string;
  /** Title only; kept so the existing bridge pill (`task.meta?.title`) keeps rendering. */
  meta?: { title: string };
}

export function toBridgeTaskView(task: BridgeTask | null): BridgeTaskView | null {
  if (!task) return null;
  const title = task.meta?.title;
  return {
    id: task.id,
    kind: task.kind,
    provider: task.provider,
    prompt: task.prompt,
    createdAt: task.createdAt,
    ...(title ? { title, meta: { title } } : {}),
  };
}

/** S-10: a headless capture result is only accepted from the tab that was opened for it. */
export function isExpectedHeadlessSender(
  pendingTabId: number | undefined,
  senderTabId: number | undefined
): boolean {
  return typeof pendingTabId === 'number' && typeof senderTabId === 'number' && pendingTabId === senderTabId;
}
