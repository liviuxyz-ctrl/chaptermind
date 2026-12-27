/**
 * Typed message router (A-1). Every RuntimeMessage type maps to exactly one handler: a type without
 * a handler, a handler for a type that does not exist, or the same type in two handler modules is a
 * compile error. ResponseMap gives the response type of each message, inferred from its handler (A-7).
 */
import type { RuntimeMessage, SubscriptionProvider } from '../shared/types';
import type { SenderContext } from '../shared/sender-policy';
import { analysisHandlers } from './handlers/analysis';
import { bridgeHandlers } from './handlers/bridge';
import { featuresAnalysisHandlers } from './handlers/features-analysis';
import { libraryHandlers } from './handlers/library';
import { logsHandlers } from './handlers/logs';
import { openrouterHandlers } from './handlers/openrouter';
import { planHandlers } from './handlers/plan';
import { queueHandlers } from './handlers/queue';
import { ragHandlers } from './handlers/rag';
import { settingsHandlers } from './handlers/settings';
import { syncHandlers } from './handlers/sync';
import { youtubeHandlers } from './handlers/youtube';
import { watchlistHandlers } from './handlers/watchlist';
import { featuresLibraryHandlers } from './handlers/features-library';
import { jobHandlers } from './handlers/jobs';
import { frameArtifactHandlers } from './handlers/frame-artifact';
import { limitsHandlers } from './handlers/limits';

export type MessageType = RuntimeMessage['type'];
export type MessageOf<K extends MessageType> = Extract<RuntimeMessage, { type: K }>;

export interface HandlerContext {
  sender: chrome.runtime.MessageSender;
  senderContext: SenderContext;
  fromExtensionPage: boolean;
  /** Set when the sender is an AI-site bridge script: it may only touch the task of the site it runs on. */
  bridgeProvider: SubscriptionProvider | undefined;
}

export type Handler<K extends MessageType> = (msg: MessageOf<K>, ctx: HandlerContext) => Promise<unknown>;
export type HandlerRegistry = { [K in MessageType]: Handler<K> };
/** What each handlers/*.ts module declares: a subset of the registry, with no unknown types. */
export type PartialHandlerRegistry = Partial<HandlerRegistry>;

/**
 * Messages the service worker does not answer: broadcasts it sends (SETTINGS_UPDATED, QUEUE_UPDATED,
 * ...) and commands for the content script or side panel. The old switch answered them, and any
 * unknown type, with its `default` branch.
 */
const notForWorker = async () => ({ ok: false });
const notForWorkerHandlers = {
  KB_SAVE: notForWorker,
  SET_WATCH_PLAN: notForWorker,
  UNDO_LAST_SKIP: notForWorker,
  APPLY_AI_SPONSORS: notForWorker,
  DEEP_SCAN_READY: notForWorker,
  REVIEW_DEEP_SCAN: notForWorker,
  EDIT_DEEP_SCAN: notForWorker,
  GET_ACTIVE_VIDEO_STATE: notForWorker,
  SEEK_TO: notForWorker,
  SET_PLAYBACK_RATE: notForWorker,
  REFRESH_VIDEO: notForWorker,
  APPLY_ANALYSIS: notForWorker,
  TOGGLE_SEGMENT_DISABLED: notForWorker,
  SETTINGS_UPDATED: notForWorker,
  VIDEO_STATE_CHANGED: notForWorker,
  ANALYSIS_COMPLETED: notForWorker,
  BRIDGE_KB_ANSWER_READY: notForWorker,
  BRIDGE_ANALYSIS_READY: notForWorker,
  QUEUE_UPDATED: notForWorker,
  LOGS_UPDATED: notForWorker,
  OPENROUTER_USAGE_UPDATED: notForWorker,
  PROTECTED_SPANS_UPDATED: notForWorker,
  JOB_UPDATED: notForWorker,
  CAPTURE_FRAME: notForWorker,
  FRAME_VIDEO_GEOMETRY: notForWorker,
  FRAME_SNAP_STARTED: notForWorker,
  FRAME_SNAP_RESULT: notForWorker,
  START_PEAK_REEL: notForWorker,
  NEXT_PEAK_REEL: notForWorker,
  STOP_PEAK_REEL: notForWorker,
} satisfies PartialHandlerRegistry;

/** Compile-time check that no message type is claimed by two handler modules. */
type NoDuplicateKeys<T extends readonly object[], Seen extends PropertyKey = never> = T extends readonly [
  infer Head,
  ...infer Rest extends readonly object[],
]
  ? [keyof Head & Seen] extends [never]
    ? NoDuplicateKeys<Rest, Seen | keyof Head>
    : { duplicateMessageTypes: keyof Head & Seen }
  : true;

const noDuplicateHandlers: NoDuplicateKeys<
  [
    typeof settingsHandlers,
    typeof libraryHandlers,
    typeof logsHandlers,
    typeof planHandlers,
    typeof analysisHandlers,
    typeof bridgeHandlers,
    typeof ragHandlers,
    typeof openrouterHandlers,
    typeof syncHandlers,
    typeof queueHandlers,
    typeof youtubeHandlers,
    typeof featuresAnalysisHandlers,
    typeof watchlistHandlers,
    typeof featuresLibraryHandlers,
    typeof jobHandlers,
    typeof frameArtifactHandlers,
    typeof limitsHandlers,
    typeof notForWorkerHandlers,
  ]
> = true;
void noDuplicateHandlers;

export const handlers = {
  ...settingsHandlers,
  ...libraryHandlers,
  ...logsHandlers,
  ...planHandlers,
  ...analysisHandlers,
  ...bridgeHandlers,
  ...ragHandlers,
  ...openrouterHandlers,
  ...syncHandlers,
  ...queueHandlers,
  ...youtubeHandlers,
  ...featuresAnalysisHandlers,
  ...watchlistHandlers,
  ...featuresLibraryHandlers,
  ...jobHandlers,
  ...frameArtifactHandlers,
  ...limitsHandlers,
  ...notForWorkerHandlers,
} satisfies HandlerRegistry;

export type ResponseMap = { [K in MessageType]: Awaited<ReturnType<(typeof handlers)[K]>> };

/**
 * Runs the handler for an already sender-checked message. Returns the handler's own promise (no
 * extra async wrapper), and rejects instead of throwing, like the old `async handleMessage`.
 */
export function dispatch(
  msg: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  senderContext: SenderContext
): Promise<unknown> {
  try {
    const fromExtensionPage = senderContext.kind === 'extension';
    // A bridge script may only touch the task of the AI site it runs on.
    const bridgeProvider = senderContext.kind === 'ai-bridge' ? senderContext.provider : undefined;
    const ctx: HandlerContext = { sender, senderContext, fromExtensionPage, bridgeProvider };
    if (!Object.prototype.hasOwnProperty.call(handlers, msg.type)) {
      return Promise.resolve({ ok: false });
    }
    const handler = handlers[msg.type] as Handler<MessageType>;
    return handler(msg, ctx);
  } catch (err) {
    return Promise.reject(err);
  }
}
