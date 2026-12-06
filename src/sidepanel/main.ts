import {
  DEFAULT_SETTINGS,
  type ActiveVideoState,
  type CategoryRule,
  type ChapterFilterMode,
  type ExtensionSettings,
  type KnowledgeEntry,
  type RuntimeMessage,
  type SponsorCategory,
  type SponsorSegment,
  type SubscriptionProvider,
} from '../shared/types';
import {
  ALL_SPONSOR_CATEGORIES,
  CATEGORY_COLORS,
  CATEGORY_LABELS,
  extractSponsorBlockChapters,
  stripSponsorSegmentsFromTranscript,
} from '../shared/sponsorblock';
import {
  formatTimestamp,
  getActiveChapter,
  getAdjacentChapter,
  mergeChapters,
  parseTimestamp,
} from '../shared/chapters';
import {
  collectTagCounts,
  exportAllToMarkdown,
  exportEntryToMarkdown,
  getActiveEntries,
  getCategoryDepth,
  getCategoryLeaf,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeTag,
  searchKnowledgeBase,
} from '../shared/kb-storage';
import type { ActivityLogEntry, QueueJob } from '../shared/types';
import { formatActivityLogsText, formatLogTimestamp } from '../shared/logs';
import {
  addUniqueTopic,
  evaluateChapterRelevance,
  extractTopicFromChapter,
  removeTopic,
  toggleChapterCare,
  toggleChapterIgnore,
} from '../shared/interests';
import { parseGithubRepo } from '../shared/github-sync';
import {
  estimateChapterPace,
  estimateLocalPace,
  estimateSpeakerPace,
  normalizePlaybackRate,
} from '../shared/pace';
import {
  applyProtectedSpansToPlan,
  cutActionLabel,
  formatPlanMinutes,
  formatWatchPlanSummary,
  migrateWatchPlan,
  nextCutAction,
  recalculateWatchPlanTotals,
  summarizeWatchPlan,
  unpinPlanSegments,
  type WatchPlan,
} from '../shared/watch-plan';
import type { ProtectedSpan } from '../shared/protected-spans';
import type { NoveltyReport } from '../shared/novelty';
import { parseImportedSettingsJson } from '../shared/settings-export';
import { applyOriginSecretPolicy } from '../shared/settings-security';
import {
  buildSettingsExport,
  checkSecretsBeforeSave,
  describeSettingsImport,
  secretSaveFlags,
  settingsImportPatch,
  settingsSavedMessage,
} from './settings-transfer';
import {
  FRIENDLY_ACTION_LABELS,
  errorText,
  friendlyError,
  type FriendlyAction,
} from './friendly-error';
import { extractAllYouTubeVideoIds, extractYouTubeVideoId } from '../shared/youtube-url';
import {
  FREE_TIER_DAILY_LIMIT,
  OPENROUTER_FREE_ROUTER,
  buildAutoFreeCandidates,
  formatClock,
  formatDuration,
  isFreeModelId,
  looksLikeOpenRouterKey,
  type OpenRouterKeyInfo,
  type OpenRouterModel,
  type OpenRouterUsageState,
} from '../shared/openrouter';
import {
  DATA_DISCLOSURE,
  SETUP_CARD_DISMISSED_KEY,
  analyzeButtonState,
  confirmDialogKeyAction,
  defaultWatchPreset,
  emptyTranscriptStatus,
  formatElapsed,
  isAiEngineConfigured,
  isGlyphOnlyLabel,
  nextRovingIndex,
  nextTabIndex,
  nextTrapIndex,
  originPatternForUrl,
  setupCardState,
  transcriptWindow,
  watchInPresets,
} from './ui-logic';

type AiProviderId = ExtensionSettings['apiProvider'];

interface OpenRouterStatus {
  usage: OpenRouterUsageState;
  dailyLimit: number;
  paidDailyCap?: number;
  resetAt: number;
  keyInfo: OpenRouterKeyInfo | null;
  keyError?: string;
  hasKey: boolean;
}

const PROVIDER_META: Record<
  AiProviderId,
  { label: string; keyUrl: string; keyPlaceholder: string; defaultModel: string; keyHost: string }
> = {
  openrouter: {
    label: 'OpenRouter',
    keyUrl: 'https://openrouter.ai/keys',
    keyPlaceholder: 'sk-or-v1-...',
    defaultModel: OPENROUTER_FREE_ROUTER,
    keyHost: 'openrouter.ai',
  },
  deepseek: {
    label: 'DeepSeek',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyPlaceholder: 'sk-...',
    defaultModel: 'deepseek-chat',
    keyHost: 'api.deepseek.com',
  },
  gemini: {
    label: 'Gemini',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPlaceholder: 'AIza...',
    defaultModel: 'gemini-2.5-flash',
    keyHost: 'generativelanguage.googleapis.com',
  },
  openai: {
    label: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-...',
    defaultModel: 'gpt-4.1-mini',
    keyHost: 'api.openai.com',
  },
  anthropic: {
    label: 'Claude',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPlaceholder: 'sk-ant-...',
    defaultModel: 'claude-sonnet-4-20250514',
    keyHost: 'api.anthropic.com',
  },
  custom: {
    label: 'Local',
    keyUrl: 'https://ollama.com/download',
    keyPlaceholder: 'optional',
    defaultModel: 'llama3.2',
    keyHost: 'your server',
  },
};

let orModels: OpenRouterModel[] = [];
let orStatus: OpenRouterStatus | null = null;
/** Unsaved key edits per provider, so flipping between provider cards never loses typing. */
const keyDrafts: Partial<Record<AiProviderId, string>> = {};
let formProvider: AiProviderId = 'openrouter';

let activeTabId: number | null = null;
let videoState: ActiveVideoState | null = null;
const tabStateByTabId = new Map<number, ActiveVideoState>();
const analyzingVideoIds = new Set<string>();
let openYouTubeTabs: Array<{
  id: number;
  windowId: number;
  videoId: string;
  title: string;
  active: boolean;
}> = [];
let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let kbEntries: KnowledgeEntry[] = [];
let expandedKbIds = new Set<string>();
let chapterSearch = '';
let transcriptSearch = '';
let kbSearch = '';
let kbEntityFilter = 'all';
let kbCategoryFilter = 'all';
let kbTagFilter = 'all';
let kbViewingTrash = false;
let addingCategoryInline = false;
let kbBulkMode = false;
const selectedKbIds = new Set<string>();
let lastVisibleKbIds: string[] = [];
let draftWatchPlan: WatchPlan | null = null;
let currentNoveltyReport: NoveltyReport | null = null;

const CATEGORY_ICON_CHOICES = ['📁', '🤖', '⚡', '💼', '📚', '🌿', '🔥', '🧪'];
const CATEGORY_COLOR_CHOICES = ['#10b981', '#38bdf8', '#a78bfa', '#f59e0b', '#f43f5e', '#ec4899'];

function getCategoryStyle(cat: string): { icon: string; color: string } {
  const norm = normalizeCategoryPath(cat);
  const direct = settings.kbCategoryMeta?.[norm];
  if (direct?.icon || direct?.color) {
    return { icon: direct.icon || '📁', color: direct.color || '#38bdf8' };
  }
  const parent = norm.split(' / ')[0] ?? '';
  const parentMeta = parent ? settings.kbCategoryMeta?.[parent] : undefined;
  return {
    icon: parentMeta?.icon || '📁',
    color: parentMeta?.color || '#38bdf8',
  };
}
let lastWatchingRenderSig = '';
/** U-12: whether the user asked to render the full transcript past TRANSCRIPT_RENDER_LIMIT. */
let transcriptShowAll = false;
let transcriptWindowKey = '';
/** S-8: the permission banner was dismissed for this panel session. */
let permBannerDismissed = false;
/** U-1: first-run card closed by the user (persisted under SETUP_CARD_DISMISSED_KEY). */
let setupCardDismissed = false;
/** True once KB_LIST answered, so the setup card never flashes for users with a Library. */
let kbLoaded = false;
/** G-6: `${videoId}|${durationSec}` the "Target:" presets were last built for. */
let cutPresetKey = '';
/** U-13: last OpenRouter model-list failure, shown in place of "Loading…". */
let orModelsError: string | null = null;

function sendMessage<T = unknown>(msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (res && typeof res === 'object' && 'error' in res && res.error) {
        reject(new Error(String((res as { error: unknown }).error)));
        return;
      }
      resolve(res as T);
    });
  });
}

function sendTabMessage<T = unknown>(tabId: number, msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(res as T);
    });
  });
}

let bannerHideTimer: number | null = null;

interface BannerAction {
  label: string;
  onClick: () => void | Promise<void>;
}

function showBanner(
  text: string,
  kind: 'info' | 'success' | 'error' = 'info',
  action?: BannerAction
) {
  const el = document.getElementById('banner');
  if (!el) return;
  el.textContent = '';
  if (action) {
    const msg = document.createElement('span');
    msg.className = 'banner-text';
    msg.textContent = text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-xs banner-action';
    btn.textContent = action.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideBanner();
      void action.onClick();
    });
    el.append(msg, btn);
  } else {
    el.textContent = text;
  }
  el.className = `banner ${kind}`;
  if (bannerHideTimer) window.clearTimeout(bannerHideTimer);
  if (kind !== 'error') {
    // Give the user a little longer when there is something to click (e.g. Undo).
    bannerHideTimer = window.setTimeout(() => hideBanner(), action ? 10_000 : 6500);
  }
}

function hideBanner() {
  document.getElementById('banner')?.classList.add('hidden');
}

/** Marks every other child of <body> inert while `keep` is open. Returns the undo. */
function setBackgroundInert(keep: HTMLElement): () => void {
  const changed: HTMLElement[] = [];
  for (const el of Array.from(document.body.children) as HTMLElement[]) {
    if (el === keep || el.inert) continue;
    el.inert = true;
    changed.push(el);
  }
  return () => {
    for (const el of changed) el.inert = false;
  };
}

/**
 * In-panel, keyboard-accessible confirmation (U-3). Resolves true only when the
 * confirm button is activated. Esc / Cancel / backdrop click resolve false. Focus
 * starts on Cancel (the safe choice), is trapped inside, and returns to the opener.
 */
function confirmAction(opts: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  return confirmDialog(opts).then((r) => r.confirmed);
}

/**
 * confirmAction plus an optional bullet list (`details`) and an opt-in checkbox whose state
 * is returned as `checked` (S-3: "also apply secrets"). The checkbox starts unticked.
 */
function confirmDialog(opts: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  details?: string[];
  checkbox?: { label: string };
  cancelLabel?: string;
}): Promise<{ confirmed: boolean; checked: boolean }> {
  return new Promise((resolve) => {
    const opener = document.activeElement as HTMLElement | null;

    const backdrop = document.createElement('div');
    backdrop.className = 'confirm-backdrop';

    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    // Focusable itself, so a click on the dialog text keeps focus inside instead of on <body>.
    dialog.tabIndex = -1;
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    const titleId = `confirm-title-${Date.now()}`;
    const msgId = `${titleId}-msg`;
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.setAttribute('aria-describedby', msgId);

    const title = document.createElement('p');
    title.className = 'confirm-title';
    title.id = titleId;
    title.textContent = opts.title;

    const message = document.createElement('p');
    message.className = 'confirm-message';
    message.id = msgId;
    message.textContent = opts.message;

    const actions = document.createElement('div');
    actions.className = 'confirm-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-sm';
    cancelBtn.textContent = opts.cancelLabel ?? 'Cancel';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = `btn btn-sm ${opts.danger === false ? 'btn-primary' : 'btn-danger-solid'}`;
    okBtn.textContent = opts.confirmLabel;

    actions.append(cancelBtn, okBtn);
    dialog.append(title, message);

    if (opts.details?.length) {
      const list = document.createElement('ul');
      list.className = 'confirm-details';
      for (const line of opts.details) {
        const li = document.createElement('li');
        li.textContent = line;
        list.appendChild(li);
      }
      dialog.appendChild(list);
    }

    let checkboxEl: HTMLInputElement | null = null;
    if (opts.checkbox) {
      const label = document.createElement('label');
      label.className = 'confirm-check';
      checkboxEl = document.createElement('input');
      checkboxEl.type = 'checkbox';
      const span = document.createElement('span');
      span.textContent = opts.checkbox.label;
      label.append(checkboxEl, span);
      dialog.appendChild(label);
    }

    dialog.appendChild(actions);
    backdrop.appendChild(dialog);

    let settled = false;
    let restoreBackground: () => void = () => {};
    const close = (result: boolean) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeydown, true);
      backdrop.remove();
      restoreBackground();
      if (opener && document.contains(opener)) opener.focus();
      resolve({ confirmed: result, checked: result && Boolean(checkboxEl?.checked) });
    };

    // Handled at document level while open, so keys still work when focus is not on a button
    // (e.g. after clicking the dialog text).
    const onKeydown = (e: KeyboardEvent) => {
      const action = confirmDialogKeyAction(e.key, e.shiftKey);
      if (action === 'none') return;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'cancel') {
        close(false);
        return;
      }
      // Keep focus cycling inside the dialog (checkbox, Cancel, confirm).
      const order: HTMLElement[] = [...(checkboxEl ? [checkboxEl] : []), cancelBtn, okBtn];
      order[nextTrapIndex(order.indexOf(document.activeElement as HTMLElement), order.length, action)]!.focus();
    };

    cancelBtn.addEventListener('click', () => close(false));
    okBtn.addEventListener('click', () => close(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    document.addEventListener('keydown', onKeydown, true);

    document.body.appendChild(backdrop);
    // The rest of the panel is inert while the dialog is open (no focus, no clicks, hidden from
    // assistive tech); restored on close.
    restoreBackground = setBackgroundInert(backdrop);
    cancelBtn.focus();
  });
}

/** Thrown by runLongJob when the panel stops waiting; the background may still finish. */
class PanelWaitTimeout extends Error {
  constructor(label: string, ms: number) {
    super(
      `Stopped waiting for ${label} after ${formatElapsed(ms)}. It may still finish in the background; check the Library or Activity Logs.`
    );
    this.name = 'PanelWaitTimeout';
  }
}

/**
 * U-9 / U-10: every error banner goes through friendlyError(). The mapped action becomes the
 * banner button; the raw text goes to the console and the banner's tooltip ("Details").
 */
function showErrorBanner(err: unknown, fallback: string, opts: { retry?: () => void } = {}) {
  if (err instanceof PanelWaitTimeout) {
    showBanner(err.message, 'info');
    return;
  }
  const fe = friendlyError(err, { labels: aiProviderLabels(), fallback });
  if (fe.raw) console.warn('[ChapterMind]', fe.raw);
  const handler = fe.action ? friendlyActionHandler(fe.action, opts.retry) : null;
  showBanner(
    fe.message,
    'error',
    handler && fe.action ? { label: FRIENDLY_ACTION_LABELS[fe.action], onClick: handler } : undefined
  );
  const textEl = document.querySelector<HTMLElement>('#banner .banner-text') ?? document.getElementById('banner');
  if (textEl && fe.raw && fe.raw !== fe.message) textEl.title = fe.raw;
}

function friendlyActionHandler(action: FriendlyAction, retry?: () => void): (() => void) | null {
  switch (action) {
    case 'open-ai-settings':
      return () => openAiEngineSettings();
    case 'open-search-settings':
      return () => openSearchIndexSettings();
    case 'retry':
      return retry ?? null;
    case 'grant-access':
      // Runs inside the banner button's click, so chrome.permissions.request has its gesture.
      return () => void requestConfiguredEndpointAccess();
    case 'refresh-transcript':
      return () => void refreshActiveVideo();
  }
}

async function requestConfiguredEndpointAccess() {
  const patterns = configuredEndpointPatterns().map((p) => p.pattern);
  if (patterns.length === 0) {
    openSearchIndexSettings();
    return;
  }
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: patterns });
  } catch {
    granted = false;
  }
  showBanner(
    granted ? 'Access granted. Try again.' : 'Access not granted. Sync and RAG to that server stay off.',
    granted ? 'success' : 'info'
  );
  void refreshPermissionBanner();
}

async function refreshActiveVideo() {
  hideBanner();
  if (activeTabId) {
    await sendTabMessage(activeTabId, { type: 'REFRESH_VIDEO' }).catch(() => {});
  }
  await syncActiveYouTubeTab();
}

/** Panel-side wait limits (ms). The background has its own per-request timeouts. */
const JOB_WAIT_MS = {
  ai: 5 * 60_000,
  bulk: 20 * 60_000,
} as const;

/**
 * U-8 / K11: one inline status row per running job with a ticking elapsed counter. Disables
 * `trigger` while running and always removes the row on success, error or timeout. A Cancel
 * button appears only when `onCancel` is given; no long-running background message supports
 * cancellation yet, so no caller passes it today.
 */
async function runLongJob<T>(
  opts: {
    label: string;
    trigger?: HTMLButtonElement | null;
    timeoutMs: number;
    onCancel?: () => void;
  },
  work: () => Promise<T>
): Promise<T> {
  const container = document.getElementById('job-rows');
  const row = document.createElement('div');
  row.className = 'job-row';
  row.setAttribute('role', 'status');
  const spinner = document.createElement('span');
  spinner.className = 'job-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'job-label';
  label.textContent = `${opts.label}…`;
  const elapsed = document.createElement('span');
  elapsed.className = 'job-elapsed mono';
  elapsed.setAttribute('aria-hidden', 'true');
  elapsed.textContent = '0s';
  row.append(spinner, label, elapsed);
  if (opts.onCancel) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost btn-xs';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => opts.onCancel?.());
    row.appendChild(cancel);
  }
  container?.appendChild(row);
  container?.classList.remove('hidden');

  const trigger = opts.trigger ?? null;
  if (trigger) {
    trigger.disabled = true;
    trigger.setAttribute('aria-busy', 'true');
  }
  const started = Date.now();
  const tick = window.setInterval(() => {
    elapsed.textContent = formatElapsed(Date.now() - started);
  }, 1000);
  let timer: number | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new PanelWaitTimeout(opts.label, opts.timeoutMs)),
          opts.timeoutMs
        );
      }),
    ]);
  } finally {
    window.clearInterval(tick);
    if (timer !== undefined) window.clearTimeout(timer);
    row.remove();
    if (container && container.childElementCount === 0) container.classList.add('hidden');
    if (trigger) {
      trigger.disabled = false;
      trigger.removeAttribute('aria-busy');
    }
  }
}

/**
 * Makes a clickable non-button element keyboard reachable (U-4/U-6): role=button,
 * tabindex=0 and Enter/Space activation. Keys from nested controls are ignored.
 */
function makeActivatable(el: HTMLElement, label?: string) {
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  if (label) el.setAttribute('aria-label', label);
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.click();
    }
  });
}

/** Gives every glyph-only button (✕ ★ ⏭ 🗑 ↻ …) an accessible name from its title (U-6). */
function labelGlyphButton(btn: HTMLElement) {
  if (btn.hasAttribute('aria-label') || btn.hasAttribute('aria-labelledby')) return;
  if (!isGlyphOnlyLabel(btn.textContent ?? '')) return;
  const title = btn.getAttribute('title')?.trim();
  if (title) btn.setAttribute('aria-label', title);
}

function observeGlyphButtons(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('button').forEach(labelGlyphButton);
  const obs = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (!(n instanceof HTMLElement)) return;
        if (n.tagName === 'BUTTON') labelGlyphButton(n);
        n.querySelectorAll?.<HTMLElement>('button').forEach(labelGlyphButton);
      });
    }
  });
  obs.observe(root, { childList: true, subtree: true });
}

function downloadTextFile(filename: string, content: string, mime = 'text/plain') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'note';
}

async function resolveTargetYouTubeTabId(): Promise<number | null> {
  const targetVideoId = videoState?.meta?.videoId;
  const ytTabs = await chrome.tabs.query({
    url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
  });

  if (targetVideoId) {
    const exactCurrentWin = ytTabs.find(
      (t) => t.id === activeTabId && t.url?.includes(targetVideoId)
    );
    if (exactCurrentWin?.id) return exactCurrentWin.id;

    const exactAny = ytTabs.find((t) => t.url?.includes(targetVideoId));
    if (exactAny?.id) {
      activeTabId = exactAny.id;
      return exactAny.id;
    }
  }

  if (activeTabId) {
    const stillExists = ytTabs.find((t) => t.id === activeTabId);
    if (stillExists?.id) return stillExists.id;
  }

  const activeTab = ytTabs.find((t) => t.active) ?? ytTabs[0];
  if (activeTab?.id) {
    activeTabId = activeTab.id;
    return activeTab.id;
  }
  return null;
}

function getEffectivePaceMode(): 'off' | 'auto' | 'window' | 'chapter' | 'silence' {
  if (settings.paceMode && settings.paceMode !== 'off') return settings.paceMode;
  return settings.dynamicPaceEnabled ? 'window' : 'off';
}

async function setPaceMode(mode: 'off' | 'auto' | 'window' | 'chapter' | 'silence') {
  try {
    const res = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: { paceMode: mode, dynamicPaceEnabled: mode === 'window' },
    });
    settings = res.settings;
    renderPaceBar();
  } catch {
    showBanner('Could not update pace mode.', 'error');
  }
}

async function setVideoPlaybackRate(rate: number) {
  const clamped = normalizePlaybackRate(rate);
  const mode = getEffectivePaceMode();
  if (mode === 'window' || mode === 'chapter') {
    await setPaceMode('off');
  }
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) return;
  try {
    await sendTabMessage(tabId, { type: 'SET_PLAYBACK_RATE', rate: clamped });
    if (videoState) videoState.playbackRate = clamped;
    renderPaceBar();
  } catch {
    showBanner('Could not change playback speed on YouTube tab.', 'error');
  }
}

function renderPaceBar() {
  const badge = document.getElementById('pace-wpm-badge');
  const autoBtn = document.getElementById('pace-auto-btn') as HTMLButtonElement | null;
  const dynBtn = document.getElementById('pace-dynamic-btn') as HTMLButtonElement | null;
  const chBtn = document.getElementById('pace-chapter-btn') as HTMLButtonElement | null;
  const silBtn = document.getElementById('pace-silence-btn') as HTMLButtonElement | null;
  const crispBtn = document.getElementById('pace-crisp-btn') as HTMLButtonElement | null;
  const rateInput = document.getElementById('pace-rate-input') as HTMLInputElement | null;
  if (!badge || !autoBtn || !rateInput) return;

  const mode = getEffectivePaceMode();
  const winSec = Math.min(180, Math.max(15, settings.dynamicWindowSec ?? 60));
  const silBoost = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);
  const silDb = settings.silenceThresholdDb ?? -38;
  const currentRate = normalizePlaybackRate(videoState?.playbackRate ?? 1);

  const speedPill = document.getElementById('pace-popover-toggle');
  if (speedPill) {
    const crispOn = Boolean(settings.crispVoiceEnabled);
    const modeTag =
      mode === 'window' ? '🌊' : mode === 'chapter' ? '📑' : mode === 'silence' ? '🔇' : '⚡';
    speedPill.textContent = `${modeTag} ${currentRate.toFixed(2)}x${crispOn ? ' · 🎙' : ''}`;
    speedPill.classList.toggle('is-active', currentRate !== 1 || mode !== 'off' || crispOn);
  }
  if (document.activeElement !== rateInput) {
    rateInput.value = currentRate.toFixed(2);
  }

  const globalPace = videoState
    ? estimateSpeakerPace(
        videoState.transcript,
        videoState.sponsorSegments,
        settings.targetWpm ?? 185,
        2.25,
        videoState.meta?.durationSec
      )
    : null;
  const localPace = videoState
    ? estimateLocalPace(
        videoState.transcript,
        videoState.sponsorSegments,
        videoState.currentTimeSec,
        settings.targetWpm ?? 185,
        2.25,
        Math.round(winSec / 3),
        Math.round((winSec * 2) / 3)
      )
    : null;
  const chPace = videoState
    ? estimateChapterPace(
        videoState.transcript,
        videoState.sponsorSegments,
        getMergedChapters(),
        videoState.currentTimeSec,
        settings.targetWpm ?? 185
      )
    : null;
  const displayPace =
    mode === 'window' ? localPace : mode === 'chapter' ? chPace : globalPace;

  if (dynBtn) {
    const on = mode === 'window';
    dynBtn.classList.toggle('active', on);
    dynBtn.setAttribute('aria-pressed', String(on));
    const speed = on ? currentRate : localPace?.recommendedRate;
    dynBtn.textContent = speed ? `🌊 ${winSec}s ${speed.toFixed(2)}x` : `🌊 ${winSec}s`;
  }
  if (chBtn) {
    const on = mode === 'chapter';
    chBtn.classList.toggle('active', on);
    chBtn.setAttribute('aria-pressed', String(on));
    const speed = on ? currentRate : chPace?.recommendedRate;
    chBtn.textContent = speed ? `📑 Ch ${speed.toFixed(2)}x` : '📑 Ch';
  }
  if (silBtn) {
    const on = mode === 'silence';
    silBtn.classList.toggle('active', on);
    silBtn.setAttribute('aria-pressed', String(on));
    silBtn.textContent = on ? `🔇 Sil ${silBoost.toFixed(1)}x ON` : `🔇 Sil ${silBoost.toFixed(1)}x`;
  }
  if (crispBtn) {
    const crispOn = Boolean(settings.crispVoiceEnabled);
    crispBtn.classList.toggle('active', crispOn);
    crispBtn.setAttribute('aria-pressed', String(crispOn));
    crispBtn.textContent = crispOn ? '🎙 Crisp ON' : '🎙 Crisp';
  }

  document.getElementById('pace-window-cfg')?.classList.toggle('hidden', mode !== 'window');
  document.getElementById('pace-silence-cfg')?.classList.toggle('hidden', mode !== 'silence');
  document.querySelectorAll<HTMLButtonElement>('[data-pace-win]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.paceWin) === winSec);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-rate]').forEach((b) => {
    b.classList.toggle('active', Math.abs(Number(b.dataset.silRate) - silBoost) < 0.05);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-db]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.silDb) === silDb);
  });

  badge.classList.remove('is-slow', 'is-fast');
  if (!displayPace || !globalPace) {
    badge.textContent =
      mode === 'silence'
        ? `🔇 Live Audio Silence Boost (< ${silDb} dB → ${silBoost.toFixed(1)}x)`
        : videoState?.transcriptStatus === 'loading'
          ? 'Pace: analyzing…'
          : 'Pace: no transcript';
    autoBtn.textContent = '⚡ 1.50x';
    autoBtn.title = 'Apply 1.50x speed (transcript needed for WPM estimate)';
    return;
  }

  const ico =
    mode === 'window'
      ? '🌊'
      : mode === 'chapter'
        ? '📑'
        : mode === 'silence'
          ? '🔇'
          : displayPace.label === 'Very Slow' || displayPace.label === 'Slow'
            ? '🐢'
            : displayPace.label === 'Fast'
              ? '🐇'
              : '🎙';
  const silentLabel =
    globalPace.silentSec >= 60
      ? `${Math.round(globalPace.silentSec / 60)}m silent`
      : `${globalPace.silentSec}s silent`;
  badge.textContent = `${ico} ${displayPace.wpm} WPM · ${globalPace.speechEfficiencyPct}% talk (${silentLabel})`;
  badge.classList.toggle('is-slow', displayPace.label === 'Very Slow' || displayPace.label === 'Slow');
  badge.classList.toggle('is-fast', displayPace.label === 'Fast');
  const savedAtRecSec =
    globalPace.recommendedRate > 1
      ? Math.round(globalPace.totalSec * (1 - 1 / globalPace.recommendedRate))
      : 0;
  badge.title =
    mode === 'window'
      ? `Live ${winSec}s window: ${displayPace.wpm} WPM → ${displayPace.recommendedRate.toFixed(2)}x · Click to show silent gaps`
      : mode === 'chapter'
        ? `Active chapter${chPace?.chapterTitle ? ` ("${chPace.chapterTitle}")` : ''}: ${displayPace.wpm} WPM → ${displayPace.recommendedRate.toFixed(2)}x · Click to show silent gaps`
        : `${globalPace.wordCount} words · ${formatTimestamp(globalPace.spokenSec)} spoken / ${formatTimestamp(globalPace.totalSec)} total (${globalPace.speechEfficiencyPct}% speech, ${silentLabel})${savedAtRecSec > 0 ? ` · Saves ~${formatTimestamp(savedAtRecSec)} at ${globalPace.recommendedRate.toFixed(2)}x` : ''} · Click to show silent gaps`;

  autoBtn.textContent = `⚡ Auto ${globalPace.recommendedRate.toFixed(2)}x`;
  autoBtn.title = `Mode 1: Set fixed whole-video speed to ${globalPace.recommendedRate.toFixed(2)}x to reach ${globalPace.targetWpm} WPM`;

  const gapsEl = document.getElementById('pace-gaps-list');
  if (gapsEl) {
    gapsEl.textContent = '';
    if (globalPace.silentGaps.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted-small';
      none.textContent = 'No silent/non-speaking gaps ≥ 3s detected.';
      gapsEl.appendChild(none);
    } else {
      const hdr = document.createElement('span');
      hdr.className = 'muted-small';
      hdr.textContent = `${globalPace.silentGaps.length} silent/non-speech gaps (click to jump):`;
      gapsEl.appendChild(hdr);
      for (const gap of globalPace.silentGaps.slice(0, 24)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'pace-gap-chip mono';
        const tag = gap.kind === 'non_speech' ? '🎵' : '🔇';
        chip.textContent = `${tag} ${formatTimestamp(gap.startSec)} (${gap.durationSec}s)`;
        chip.title = `${gap.kind}: ${formatTimestamp(gap.startSec)}–${formatTimestamp(gap.endSec)} (${gap.durationSec}s)`;
        chip.addEventListener('click', () => void seekVideo(gap.startSec));
        gapsEl.appendChild(chip);
      }
    }
  }
}

function escapeHtmlBasic(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function openWideSideBySideDiff(report: NoveltyReport, videoTitle: string) {
  const rowsHtml = report.items
    .map((item) => {
      const kindLbl =
        item.kind === 'contradiction'
          ? '⚡ Contradicts KB'
          : item.kind === 'new_demo'
            ? '🔥 New Demo'
            : item.kind === 'new_benchmark'
              ? '📊 New Benchmark'
              : item.kind === 'already_covered'
                ? '♻ Already Covered'
                : '✨ New Insight';
      const kbSide = item.kbTitle
        ? `<div class="col-title">${escapeHtmlBasic(item.kbTitle)}${item.kbTimestampSec !== undefined ? ` <span class="ts">@ ${formatTimestamp(item.kbTimestampSec)}</span>` : ''}</div><p>${escapeHtmlBasic(item.kbQuote || 'Covered in kept Library entry.')}</p>`
        : `<div class="col-title muted">Your Library (${report.comparedCount} kept videos)</div><p class="muted">No prior kept clip covers this section.</p>`;
      return `
        <div class="diff-card kind-${item.kind}">
          <div class="diff-head">
            <span class="badge">${kindLbl}</span>
            <strong>${escapeHtmlBasic(item.title)}</strong>
            <span class="verdict">${escapeHtmlBasic(item.verdict)}</span>
          </div>
          <div class="split">
            <div class="col col-this">
              <div class="col-title">This Video <span class="ts">${formatTimestamp(item.timestampSec)}–${formatTimestamp(item.endSec)}</span></div>
              <p>${escapeHtmlBasic(item.thisQuote || item.title)}</p>
            </div>
            <div class="col col-kb">${kbSide}</div>
          </div>
        </div>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Side-by-Side Diff — ${escapeHtmlBasic(videoTitle)}</title>
<style>
  body{margin:0;padding:24px;background:#0b0d12;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif;line-height:1.45}
  .wrap{max-width:1080px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
  h1{font-size:18px;margin:0} .sub{font-size:13px;color:#9ca3af;margin:4px 0 0}
  .diff-card{background:#131720;border:1px solid #262c3a;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px}
  .kind-contradiction{border-color:rgba(244,63,94,.5)} .kind-new_demo,.kind-new_benchmark{border-color:rgba(16,185,129,.45)}
  .diff-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}
  .badge{padding:2px 8px;border-radius:999px;background:#1f2937;font-weight:600;font-size:11.5px}
  .verdict{margin-left:auto;color:#9ca3af;font-size:12px}
  .split{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .col{padding:12px;border-radius:9px;background:#0f131b;border:1px solid #1f2533}
  .col-this{border-left:3px solid #10b981} .col-kb{border-left:3px solid #64748b}
  .col-title{font-size:12px;font-weight:700;margin-bottom:6px;display:flex;justify-content:space-between;gap:8px}
  .ts{font-family:ui-monospace,monospace;color:#7dd3fc} .muted{color:#9ca3af}
  p{margin:0;font-size:13px}
</style></head><body><div class="wrap">
  <div><h1>Side-by-Side Novelty Diff · ${escapeHtmlBasic(videoTitle)}</h1>
  <div class="sub">${report.noveltyScore}% New to You · Compared against ${report.comparedCount} kept Library videos</div></div>
  ${rowsHtml || '<p class="muted">No items to compare.</p>'}
</div></body></html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  void chrome.tabs.create({ url });
}

/** The viewer's own speed as the page reports it (Normal spans play at it). */
function viewerBaseRate(): number {
  const r = Number(videoState?.userBaseRate ?? videoState?.playbackRate ?? 1);
  return Number.isFinite(r) && r > 0 ? r : 1;
}

function currentPinnedSpans(): ProtectedSpan[] {
  return videoState?.protectedSpans ?? [];
}

function isPlanApplied(): boolean {
  return Boolean(
    draftWatchPlan && videoState?.activeWatchPlan && videoState.activeWatchPlan.videoId === draftWatchPlan.videoId
  );
}

/** Sends the edited draft to the page when the plan is running, so playback follows edits at once. */
async function pushDraftPlanIfApplied() {
  if (!draftWatchPlan || !isPlanApplied()) return;
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) return;
  await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: draftWatchPlan }).catch(() => {});
  if (videoState) videoState.activeWatchPlan = draftWatchPlan;
}

/** Brings the draft plan in line with newly pinned spans (pinned => Focus). */
function syncPlanWithPins() {
  if (!draftWatchPlan) return;
  const updated = applyProtectedSpansToPlan(draftWatchPlan, currentPinnedSpans());
  if (updated === draftWatchPlan) return;
  draftWatchPlan = updated;
  void pushDraftPlanIfApplied();
}

/** #21: pin / unpin a span for the current video (chapter rows and plan rows). */
async function setSpanPinned(span: ProtectedSpan, on: boolean) {
  const videoId = videoState?.meta?.videoId;
  if (!videoState || !videoId) return;
  const sameRange = (s: ProtectedSpan) =>
    Math.abs(s.startSec - span.startSec) < 0.5 && Math.abs(s.endSec - span.endSec) < 0.5;
  const before = currentPinnedSpans();
  const others = before.filter((s) => s.id !== span.id && !sameRange(s));
  videoState.protectedSpans = on ? [...others, span] : others;
  if (draftWatchPlan) {
    draftWatchPlan = on
      ? applyProtectedSpansToPlan(draftWatchPlan, videoState.protectedSpans)
      : unpinPlanSegments(draftWatchPlan, span);
    void pushDraftPlanIfApplied();
  }
  renderWatchingTab();
  try {
    const res = await sendMessage<{ spans?: ProtectedSpan[] }>({
      type: 'PROTECTED_SPAN_SET',
      videoId,
      span,
      protected: on,
    });
    if (videoState?.meta?.videoId === videoId && Array.isArray(res?.spans)) {
      videoState.protectedSpans = res.spans;
      renderWatchingTab();
    }
    showBanner(
      on
        ? `Pinned "${span.title || formatTimestamp(span.startSec)}": it is never skipped or suggested for skipping.`
        : `Unpinned "${span.title || formatTimestamp(span.startSec)}".`,
      'success'
    );
  } catch (err) {
    if (videoState?.meta?.videoId === videoId) videoState.protectedSpans = before;
    renderWatchingTab();
    showErrorBanner(err, 'Could not save the pin');
  }
}

async function stopActivePlan() {
  const tabId = await resolveTargetYouTubeTabId();
  if (tabId) await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: null }).catch(() => {});
  if (videoState) videoState.activeWatchPlan = null;
}

function renderWatchPlanPreview() {
  const box = document.getElementById('watch-plan-preview');
  if (!box) return;
  box.textContent = '';

  if (!draftWatchPlan || !videoState?.meta || draftWatchPlan.videoId !== videoState.meta.videoId) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const plan = draftWatchPlan;
  const isApplied = isPlanApplied();
  const baseRate = viewerBaseRate();
  const focusRate = settings.focusPlaybackRate ?? 1;
  const summaryNums = summarizeWatchPlan(plan, baseRate);

  const head = document.createElement('div');
  head.className = 'cut-preview-head';

  const summaryWrap = document.createElement('div');
  summaryWrap.className = 'plan-summary';
  const summary = document.createElement('span');
  summary.className = 'plan-summary-main';
  summary.id = 'plan-summary-text';
  summary.textContent = formatWatchPlanSummary(summaryNums, baseRate);
  const sub = document.createElement('span');
  sub.className = 'muted-small';
  sub.textContent =
    `Target ${formatPlanMinutes(plan.budgetSec)} · Skip? spans are only suggested — nothing is skipped unless you click Skip` +
    (plan.focusExceedsBudget ? ' · Focus spans alone exceed the target' : '');
  summaryWrap.append(summary, sub);

  const headBtns = document.createElement('div');
  headBtns.className = 'hero-cut-btns';

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.id = 'plan-start-btn';
  applyBtn.className = `btn btn-xs ${isApplied ? 'btn-danger' : 'btn-primary'}`;
  applyBtn.textContent = isApplied ? '⏹ Stop' : '▶ Start';
  applyBtn.title = isApplied
    ? 'Stop following the plan and return to your own speed'
    : 'Follow the plan: Focus spans slow to 1.0x, Normal spans keep your speed, Skip? spans ask first';
  applyBtn.addEventListener('click', async () => {
    const tabId = await resolveTargetYouTubeTabId();
    if (!tabId) return;
    const nextPlan = isApplied ? null : draftWatchPlan;
    await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: nextPlan });
    if (videoState) videoState.activeWatchPlan = nextPlan;
    renderWatchingTab();
    showBanner(
      nextPlan
        ? 'Plan started: Focus spans play at 1.0x, everything else at your speed. Skip? spans only ask.'
        : 'Plan stopped. Playback stays at your own speed.',
      'success'
    );
  });

  headBtns.append(applyBtn);
  head.append(summaryWrap, headBtns);
  box.appendChild(head);

  const pinned = currentPinnedSpans();
  for (const seg of plan.segments) {
    const card = document.createElement('div');
    card.className = `cut-seg-card is-${seg.action}`;
    card.dataset.segId = seg.id;
    card.dataset.action = seg.action;

    const top = document.createElement('div');
    top.className = 'item-top';

    const left = document.createElement('div');
    left.className = 'item-left';
    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = `${formatTimestamp(seg.startSec)}–${formatTimestamp(seg.endSec)}`;
    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = `${seg.protected ? '📌 ' : ''}${seg.title}`;
    left.append(ts, title);

    const actions = document.createElement('div');
    actions.className = 'hero-cut-btns';

    const cycleBtn = document.createElement('button');
    cycleBtn.type = 'button';
    cycleBtn.className = `btn btn-xs plan-action-pill is-${seg.action}`;
    cycleBtn.textContent = cutActionLabel(seg.action, focusRate);
    cycleBtn.title = seg.protected
      ? 'Pinned spans always play in Focus (unpin to change)'
      : 'Click to change: Focus → Normal → Skip?';
    cycleBtn.setAttribute('aria-label', `${cycleBtn.textContent}: ${cycleBtn.title}`);
    cycleBtn.disabled = seg.protected;
    cycleBtn.addEventListener('click', () => {
      if (!draftWatchPlan || seg.protected) return;
      const nextAction = nextCutAction(seg);
      draftWatchPlan = recalculateWatchPlanTotals({
        ...draftWatchPlan,
        segments: draftWatchPlan.segments.map((s) => (s.id === seg.id ? { ...s, action: nextAction } : s)),
      });
      void pushDraftPlanIfApplied();
      renderWatchingTab();
    });

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'btn btn-ghost btn-xs';
    if (seg.action === 'suggest_skip') {
      jumpBtn.textContent = 'Jump past ⏭';
      jumpBtn.title = `Skip to ${formatTimestamp(seg.endSec)} (Alt+Z undoes)`;
      jumpBtn.addEventListener('click', () =>
        void seekVideo(seg.endSec, { reason: `Jumped past "${seg.title}"` })
      );
    } else {
      jumpBtn.textContent = 'Jump';
      jumpBtn.title = `Play from ${formatTimestamp(seg.startSec)}`;
      jumpBtn.addEventListener('click', () => void seekVideo(seg.startSec));
    }

    const isPinned = pinned.some((s) => s.id === seg.id) || seg.protected;
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `btn btn-ghost btn-xs plan-pin-btn${isPinned ? ' is-pinned' : ''}`;
    pinBtn.textContent = isPinned ? '📌 Pinned' : 'Pin';
    pinBtn.title = isPinned ? 'Unpin this span' : 'Pin: always Focus, never skipped or suggested for skipping';
    pinBtn.setAttribute('aria-pressed', String(isPinned));
    pinBtn.addEventListener('click', () =>
      void setSpanPinned({ id: seg.id, startSec: seg.startSec, endSec: seg.endSec, title: seg.title }, !isPinned)
    );

    actions.append(cycleBtn, jumpBtn, pinBtn);
    top.append(left, actions);
    card.appendChild(top);

    if (seg.reason) {
      const reason = document.createElement('div');
      reason.className = 'item-sub';
      reason.textContent = `${seg.relevanceScore}% · ${seg.reason}`;
      card.appendChild(reason);
    }
    box.appendChild(card);
  }

  // Footer: Undo and Clear plan stay reachable below a long list.
  const foot = document.createElement('div');
  foot.className = 'plan-footer';
  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'btn btn-xs';
  undoBtn.textContent = '↩ Undo skip';
  undoBtn.title = videoState.lastSkipInfo
    ? `Undo last skip (Alt+Z): ${videoState.lastSkipInfo.reason}`
    : 'Undo last skip (Alt+Z) — nothing to undo yet';
  undoBtn.setAttribute('aria-keyshortcuts', 'Alt+Z');
  undoBtn.disabled = !videoState.lastSkipInfo;
  undoBtn.addEventListener('click', () => void undoLastSkipFromPanel());

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.id = 'plan-clear-btn';
  clearBtn.className = 'btn btn-ghost btn-xs';
  clearBtn.textContent = 'Clear plan';
  clearBtn.title = 'Stop and discard this plan (your speed is restored)';
  clearBtn.addEventListener('click', async () => {
    if (isPlanApplied()) await stopActivePlan();
    draftWatchPlan = null;
    renderWatchingTab();
  });
  foot.append(undoBtn, clearBtn);
  box.appendChild(foot);
}

function renderNoveltyReport() {
  const box = document.getElementById('novelty-report-box');
  if (!box) return;
  box.textContent = '';

  if (!currentNoveltyReport || !videoState?.meta || currentNoveltyReport.videoId !== videoState.meta.videoId) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const report = currentNoveltyReport;
  const meta = videoState.meta;

  const head = document.createElement('div');
  head.className = 'cut-preview-head';

  const summary = document.createElement('span');
  summary.className = 'muted-small';
  summary.textContent = `🆕 ${report.noveltyScore}% New to You (vs ${report.comparedCount} kept videos)`;

  const headBtns = document.createElement('div');
  headBtns.className = 'hero-cut-btns';

  const repeats = report.items.filter((i) => i.kind === 'already_covered');
  if (repeats.length > 0) {
    const skipRepBtn = document.createElement('button');
    skipRepBtn.type = 'button';
    skipRepBtn.className = 'btn btn-xs';
    skipRepBtn.textContent = `⏭ Suggest Skip (${repeats.length})`;
    skipRepBtn.title = 'Add already-covered sections as Skip? suggestions on the player (never skipped automatically)';
    skipRepBtn.addEventListener('click', async () => {
      const tabId = await resolveTargetYouTubeTabId();
      if (!tabId || !videoState) return;
      const repeatSegs: SponsorSegment[] = repeats.map((r, idx) => ({
        uuid: `nov-rep-${idx}-${r.timestampSec}`,
        category: 'filler',
        actionType: 'skip',
        startTime: r.timestampSec,
        endTime: r.endSec,
        source: 'ai',
        description: `Already covered in "${r.kbTitle || 'Library'}"`,
      }));
      const merged = [...(videoState.aiSponsors ?? []), ...repeatSegs];
      videoState.aiSponsors = merged;
      await sendTabMessage(tabId, {
        type: 'APPLY_AI_SPONSORS',
        videoId: meta.videoId,
        segments: merged,
      });
      renderWatchingTab();
      showBanner(`Marked ${repeats.length} repeat section(s) as Skip? suggestions.`, 'success');
    });
    headBtns.appendChild(skipRepBtn);
  }

  const popBtn = document.createElement('button');
  popBtn.type = 'button';
  popBtn.className = 'btn btn-xs';
  popBtn.textContent = '⤢ Side-by-Side';
  popBtn.title = 'Open full-width Side-by-Side Diff in a new tab';
  popBtn.addEventListener('click', () => openWideSideBySideDiff(report, meta.title));

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-ghost btn-xs';
  closeBtn.textContent = '✕';
  closeBtn.title = 'Close comparison';
  closeBtn.setAttribute('aria-label', "Close What's New comparison");
  closeBtn.addEventListener('click', () => {
    currentNoveltyReport = null;
    renderNoveltyReport();
  });

  headBtns.append(popBtn, closeBtn);
  head.append(summary, headBtns);
  box.appendChild(head);

  for (const item of report.items) {
    const card = document.createElement('div');
    card.className = `novelty-card ${
      item.kind === 'contradiction'
        ? 'is-contradiction'
        : item.kind === 'new_demo' || item.kind === 'new_benchmark'
          ? 'is-new'
          : ''
    }`;

    const top = document.createElement('div');
    top.className = 'item-top';

    const left = document.createElement('div');
    left.className = 'item-left';
    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(item.timestampSec);
    const ico =
      item.kind === 'contradiction'
        ? '⚡'
        : item.kind === 'new_demo'
          ? '🔥'
          : item.kind === 'new_benchmark'
            ? '📊'
            : item.kind === 'already_covered'
              ? '♻'
              : '✨';
    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = `${ico} ${item.title}`;
    left.append(ts, title);
    left.style.cursor = 'pointer';
    left.addEventListener('click', () => void seekVideo(item.timestampSec));

    const acts = document.createElement('div');
    acts.className = 'hero-cut-btns';

    const hlBtn = document.createElement('button');
    hlBtn.type = 'button';
    hlBtn.className = 'btn btn-xs';
    hlBtn.textContent = '☆ Clip';
    hlBtn.title = 'Save this clip highlight to your Library';
    hlBtn.addEventListener('click', async () => {
      await sendMessage({
        type: 'SAVE_CLIP_HIGHLIGHT',
        meta,
        timestampSec: item.timestampSec,
        text: `${item.title}: ${item.thisQuote || item.verdict}`,
      });
      hlBtn.textContent = '★ Saved';
      hlBtn.disabled = true;
      await loadKb();
      showBanner(`Saved clip highlight @ ${formatTimestamp(item.timestampSec)} to Library!`, 'success');
    });

    acts.appendChild(hlBtn);
    top.append(left, acts);
    card.appendChild(top);

    // Stacked vertical diff (readable inside 380px Side Panel!)
    const stack = document.createElement('div');
    stack.className = 'novelty-diff-stack';

    const rowThis = document.createElement('div');
    rowThis.className = 'novelty-diff-row';
    rowThis.textContent = `This video (${formatTimestamp(item.timestampSec)}): ${item.thisQuote || item.verdict}`;
    stack.appendChild(rowThis);

    if (item.kbTitle || item.kbQuote) {
      const rowKb = document.createElement('div');
      rowKb.className = 'novelty-diff-row is-kb';
      const kbLabel = item.kbTitle
        ? `${item.kbTitle}${item.kbTimestampSec !== undefined ? ` @ ${formatTimestamp(item.kbTimestampSec)}` : ''}`
        : 'Your Library';
      rowKb.textContent = `${kbLabel}: ${item.kbQuote || item.verdict}`;
      if (item.kbVideoId) {
        rowKb.style.cursor = 'pointer';
        rowKb.title = 'Open kept video at this timestamp';
        rowKb.addEventListener('click', () => {
          void openOrSeekVideo(item.kbVideoId!, item.kbTimestampSec ?? 0);
        });
      }
      stack.appendChild(rowKb);
    }

    card.appendChild(stack);
    box.appendChild(card);
  }
}

async function seekVideo(seconds: number, skip?: { reason: string; segmentUuid?: string }) {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) {
    showBanner('No YouTube video tab found — open the video tab and click ↻.', 'error');
    return;
  }

  try {
    await sendTabMessage(tabId, {
      type: 'SEEK_TO',
      seconds,
      ...(skip ? { skipReason: skip.reason, skipSegmentUuid: skip.segmentUuid } : {}),
    });
    if (videoState) {
      videoState.currentTimeSec = Math.max(0, seconds);
      updateWatchingPlaybackOnly();
    }
  } catch {
    showBanner('Refresh the YouTube tab once (F5) so ChapterMind reconnects.', 'error');
  }
}

function getWatchingRenderSignature(): string {
  if (!videoState?.meta) return 'none';
  return [
    videoState.meta.videoId,
    videoState.meta.durationSec,
    videoState.transcriptStatus,
    videoState.transcript.length,
    videoState.youtubeChapters.length,
    (videoState.heatmapPeaks ?? []).length,
    videoState.sponsorSegments.map((s) => `${s.uuid}:${s.disabled ? 1 : 0}`).join(','),
    videoState.aiSponsors.map((s) => `${s.uuid}:${s.disabled ? 1 : 0}`).join(','),
    videoState.kbEntry?.updatedAt ?? 0,
    settings.chapterFilterMode,
    settings.topicsIgnore.join(','),
    settings.topicsCare.join(','),
    (settings.topicsAllow ?? []).join(','),
    settings.autoSkipIgnoredChapters ? 1 : 0,
    settings.hideIgnoredChapters ? 1 : 0,
    settings.targetWpm ?? 185,
    settings.paceMode ?? 'off',
    settings.dynamicWindowSec ?? 60,
    settings.silenceBoostRate ?? 2.5,
    settings.silenceThresholdDb ?? -38,
    settings.crispVoiceEnabled ? 1 : 0,
    chapterSearch,
    (videoState.protectedSpans ?? []).map((sp) => sp.id).join(','),
    videoState.activeWatchPlan ? 1 : 0,
    videoState.userBaseRate ?? 1,
    videoState.lastSkipInfo ? `${videoState.lastSkipInfo.fromSec}>${videoState.lastSkipInfo.toSec}` : '',
  ].join('|');
}

function updateWatchingPlaybackOnly() {
  if (!videoState?.meta) return;
  const duration = Math.max(1, videoState.meta.durationSec);
  const currentEl = document.getElementById('timeline-current');
  if (currentEl) {
    currentEl.textContent = formatTimestamp(videoState.currentTimeSec);
  }
  const playhead = document.querySelector('#visual-timeline .vt-playhead') as HTMLElement | null;
  if (playhead) {
    playhead.style.left = `${Math.min(100, (videoState.currentTimeSec / duration) * 100)}%`;
  }
  const activeCh = getActiveChapter(getMergedChapters(), videoState.currentTimeSec);
  document.querySelectorAll('#chapters-list .item-card[data-chapter-id]').forEach((card) => {
    const id = (card as HTMLElement).dataset.chapterId;
    card.classList.toggle('active', Boolean(activeCh && id === activeCh.id));
  });
  renderPaceBar();
}

function getMergedChapters() {
  if (!videoState || !videoState.meta) return [];
  const sbChapters = extractSponsorBlockChapters(
    videoState.sponsorSegments,
    videoState.meta.durationSec
  );
  const aiChapters = videoState.kbEntry?.chapters ?? [];
  return mergeChapters(
    videoState.youtubeChapters,
    sbChapters,
    aiChapters,
    settings.chapterFilterMode,
    videoState.meta.durationSec
  );
}

function isVideoBusyInQueue(videoId: string): boolean {
  if (analyzingVideoIds.has(videoId)) return true;
  return queueJobs.some(
    (j) =>
      j.videoId === videoId &&
      (j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing')
  );
}

function updateAnalyzeButtonState() {
  const btn = document.getElementById('analyze-api-btn') as HTMLButtonElement | null;
  if (!btn) return;
  const vid = videoState?.meta?.videoId;
  const state = analyzeButtonState(settings, Boolean(vid && analyzingVideoIds.has(vid)));
  btn.disabled = state.disabled;
  btn.textContent = state.label;
  btn.dataset.mode = state.mode;
  // U-2: without an engine the button routes to Settings instead of failing.
  btn.classList.toggle('btn-primary', state.mode !== 'setup');
  btn.classList.toggle('btn-setup', state.mode === 'setup');
  btn.title =
    state.mode === 'setup'
      ? 'No AI engine configured yet. Opens Settings, AI Engine.'
      : 'Analyze this video with your configured AI engine';
}

function renderOpenTabsBar() {
  const bar = document.getElementById('open-tabs-bar');
  const list = document.getElementById('open-tabs-list');
  const queueAllBtn = document.getElementById('queue-open-tabs-btn') as HTMLButtonElement | null;
  if (!bar || !list) return;

  if (openYouTubeTabs.length < 2) {
    bar.classList.add('hidden');
    list.innerHTML = '';
    return;
  }

  bar.classList.remove('hidden');
  list.innerHTML = '';

  const savedIds = new Set(kbEntries.map((e) => e.videoId));
  let unsavedCount = 0;

  for (const t of openYouTubeTabs) {
    const isSaved = savedIds.has(t.videoId);
    const isBusy = isVideoBusyInQueue(t.videoId);
    if (!isSaved && !isBusy) unsavedCount += 1;

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = `open-tab-pill${t.id === activeTabId ? ' is-active' : ''}`;
    pill.title = `${t.title}\nClick to switch to this YouTube tab`;

    const dot = document.createElement('span');
    dot.className = `open-tab-dot${isBusy ? ' is-busy' : isSaved ? ' is-kb' : ''}`;

    const label = document.createElement('span');
    label.className = 'open-tab-title';
    label.textContent = t.title;

    pill.append(dot, label);
    pill.addEventListener('click', () => {
      activeTabId = t.id;
      const cached = tabStateByTabId.get(t.id);
      if (cached) {
        videoState = cached;
        renderWatchingTab();
        renderTranscriptTab();
      }
      renderOpenTabsBar();
      void chrome.tabs
        .update(t.id, { active: true })
        .then(() => {
          if (t.windowId) return chrome.windows.update(t.windowId, { focused: true });
        })
        .catch(() => {})
        .finally(() => {
          void syncActiveYouTubeTab();
        });
    });

    list.appendChild(pill);
  }

  if (queueAllBtn) {
    if (unsavedCount > 0) {
      queueAllBtn.textContent = `Queue All (${unsavedCount})`;
      queueAllBtn.disabled = false;
    } else {
      queueAllBtn.textContent = 'All in KB';
      queueAllBtn.disabled = false;
    }
  }
}

async function refreshOpenYouTubeTabs() {
  try {
    const ytTabs = await chrome.tabs.query({
      url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
    });
    const next: typeof openYouTubeTabs = [];
    for (const tab of ytTabs) {
      if (!tab.id || !tab.url || tab.url.includes('cm_headless=1')) continue;
      const videoId = extractYouTubeVideoId(tab.url);
      if (!videoId) continue;
      const cachedTitle = tabStateByTabId.get(tab.id)?.meta?.title;
      const rawTitle =
        cachedTitle ||
        tab.title?.replace(/\s*-\s*YouTube$/, '').replace(/^\(\d+\)\s*/, '').trim() ||
        videoId;
      next.push({
        id: tab.id,
        windowId: tab.windowId,
        videoId,
        title: rawTitle,
        active: Boolean(tab.active),
      });
    }
    openYouTubeTabs = next;
    renderOpenTabsBar();
  } catch {
    // ignore
  }
}

function renderWatchingTab() {
  const noVideo = document.getElementById('no-video-card');
  const workspace = document.getElementById('video-workspace');
  if (!noVideo || !workspace) return;

  updateAnalyzeButtonState();
  renderSetupCard();

  if (!videoState?.meta) {
    lastWatchingRenderSig = 'none';
    noVideo.classList.remove('hidden');
    workspace.classList.add('hidden');
    return;
  }

  lastWatchingRenderSig = getWatchingRenderSignature();
  noVideo.classList.add('hidden');
  workspace.classList.remove('hidden');

  const meta = videoState.meta;
  const allSegs: SponsorSegment[] = [
    ...videoState.sponsorSegments,
    ...videoState.aiSponsors,
  ];
  const nonChapterSegs = allSegs.filter((s) => s.category !== 'chapter');
  const totalSponsorSec = Math.round(
    nonChapterSegs
      .filter((s) => !s.disabled && s.category !== 'poi_highlight')
      .reduce((acc, s) => acc + Math.max(0, s.endTime - s.startTime), 0)
  );

  (document.getElementById('video-title') as HTMLElement).textContent = meta.title;
  (document.getElementById('video-channel') as HTMLElement).textContent = meta.channelName;
  (document.getElementById('video-duration') as HTMLElement).textContent = formatTimestamp(
    meta.durationSec
  );

  const trBadge = document.getElementById('video-transcript-badge') as HTMLElement;
  if (videoState.transcriptStatus === 'ready') {
    trBadge.textContent = `${videoState.transcript.length} cues`;
    trBadge.className = 'pill pill-cyan';
  } else if (videoState.transcriptStatus === 'loading') {
    trBadge.textContent = 'Loading transcript...';
    trBadge.className = 'pill pill-neutral';
  } else {
    trBadge.textContent = 'No transcript';
    trBadge.className = 'pill pill-neutral';
  }

  const sbBadge = document.getElementById('video-sb-badge') as HTMLElement;
  if (nonChapterSegs.length > 0) {
    sbBadge.classList.remove('hidden');
    sbBadge.textContent = `SB: ${nonChapterSegs.length} (${formatTimestamp(totalSponsorSec)})`;
  } else {
    sbBadge.classList.add('hidden');
  }

  const kbSaved = document.getElementById('kb-saved-badge') as HTMLElement;
  kbSaved.classList.toggle('hidden', !videoState.kbEntry);

  // Transcript trust / ownership badge
  const trustBadge = document.getElementById('video-trust-badge');
  const mismatchAlert = document.getElementById('transcript-mismatch-alert');
  const tv = videoState.transcriptVerification;
  if (trustBadge) {
    trustBadge.classList.remove('is-verified', 'is-mismatch');
    if (!tv) {
      trustBadge.classList.add('hidden');
    } else if (tv.ok) {
      trustBadge.classList.remove('hidden');
      trustBadge.classList.add('is-verified');
      trustBadge.textContent = '✓ Verified';
      trustBadge.title = `Transcript verified for this video (${Math.round(tv.overlapRatio * 100)}% lexical match)`;
    } else {
      trustBadge.classList.remove('hidden');
      trustBadge.classList.add('is-mismatch');
      trustBadge.textContent = '⚠ Mismatch';
      trustBadge.title = tv.reason || 'Transcript may belong to a different video';
    }
  }
  if (mismatchAlert) {
    if (tv && !tv.ok) {
      mismatchAlert.classList.remove('hidden');
      mismatchAlert.textContent = `⚠ Transcript guard: ${tv.reason || 'Transcript mismatch detected'} Auto-cuts are paused — click ↻ to refresh captions.`;
    } else {
      mismatchAlert.classList.add('hidden');
    }
  }

  const undoBtn = document.getElementById('undo-last-skip-btn');
  if (undoBtn) {
    undoBtn.classList.toggle('hidden', !videoState.lastSkipInfo);
    if (videoState.lastSkipInfo) {
      undoBtn.title = `Undo last skip (Alt+Z): ${videoState.lastSkipInfo.reason}`;
    }
  }

  // Plans from the page are read through migrateWatchPlan (old keep / fast / skip plans included).
  if (draftWatchPlan && draftWatchPlan.videoId !== meta.videoId) {
    draftWatchPlan = migrateWatchPlan(videoState.activeWatchPlan);
  } else if (!draftWatchPlan && videoState.activeWatchPlan?.videoId === meta.videoId) {
    draftWatchPlan = migrateWatchPlan(videoState.activeWatchPlan);
  }
  syncPlanWithPins();
  if (currentNoveltyReport && currentNoveltyReport.videoId !== meta.videoId) {
    currentNoveltyReport = null;
  }

  renderCutPresets();
  renderPaceBar();
  renderWatchPlanPreview();
  renderNoveltyReport();

  const tldrWrap = document.getElementById('tldr-wrap');
  const tldrEl = document.getElementById('video-tldr') as HTMLElement;
  const tldrToggle = document.getElementById('tldr-toggle-btn') as HTMLButtonElement | null;
  if (videoState.kbEntry?.tldr) {
    tldrEl.textContent = videoState.kbEntry.tldr;
    tldrWrap?.classList.remove('hidden');
    if (tldrToggle) {
      tldrToggle.classList.toggle('hidden', videoState.kbEntry.tldr.length < 130);
    }
  } else {
    tldrWrap?.classList.add('hidden');
  }

  // Timeline bar
  (document.getElementById('timeline-current') as HTMLElement).textContent = formatTimestamp(
    videoState.currentTimeSec
  );
  (document.getElementById('timeline-total') as HTMLElement).textContent = formatTimestamp(
    meta.durationSec
  );

  const timeline = document.getElementById('visual-timeline') as HTMLElement;
  timeline.textContent = '';
  const duration = Math.max(1, meta.durationSec);
  const chapters = getMergedChapters();

  for (const ch of chapters) {
    const block = document.createElement('div');
    block.className = 'vt-chapter';
    const left = (ch.startTime / duration) * 100;
    const width = Math.max(0.5, ((ch.endTime - ch.startTime) / duration) * 100);
    block.style.left = `${left}%`;
    block.style.width = `${width}%`;
    block.title = `${formatTimestamp(ch.startTime)} ${ch.title}`;
    timeline.appendChild(block);
  }

  if (draftWatchPlan && draftWatchPlan.videoId === meta.videoId) {
    for (const seg of draftWatchPlan.segments) {
      const bar = document.createElement('div');
      bar.className =
        seg.action === 'focus' ? 'vt-plan-focus' : seg.action === 'normal' ? 'vt-plan-normal' : 'vt-plan-skip';
      bar.style.left = `${(seg.startSec / duration) * 100}%`;
      bar.style.width = `${Math.max(0.6, ((seg.endSec - seg.startSec) / duration) * 100)}%`;
      bar.title = `${cutActionLabel(seg.action, settings.focusPlaybackRate ?? 1)}: ${seg.title}`;
      timeline.appendChild(bar);
    }
  }

  const peaks = videoState.heatmapPeaks ?? [];
  for (const peak of peaks) {
    const mark = document.createElement('div');
    mark.className = 'vt-heat';
    mark.style.left = `${Math.min(99, (peak.startSec / duration) * 100)}%`;
    mark.title = `🔥 Most Replayed ${formatTimestamp(peak.startSec)} (${Math.round(peak.intensity * 100)}%)`;
    timeline.appendChild(mark);
  }

  const heatBar = document.getElementById('heatmap-peaks-bar');
  if (heatBar) {
    heatBar.textContent = '';
    if (peaks.length === 0) {
      heatBar.classList.add('hidden');
    } else {
      heatBar.classList.remove('hidden');
      const lbl = document.createElement('span');
      lbl.className = 'muted-small';
      lbl.textContent = '🔥 Most Replayed:';
      heatBar.appendChild(lbl);
      for (const peak of peaks) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'heatmap-chip mono';
        const durSec = Math.max(2, peak.endSec - peak.startSec);
        chip.textContent = `${formatTimestamp(peak.startSec)} (${durSec}s) · ${Math.round(peak.intensity * 100)}%`;
        chip.title = `Jump to replayed section ${formatTimestamp(peak.startSec)}–${formatTimestamp(peak.endSec)} (${Math.round(peak.intensity * 100)}%)`;
        chip.addEventListener('click', () => void seekVideo(peak.startSec));
        heatBar.appendChild(chip);
      }
    }
  }

  for (const seg of nonChapterSegs) {
    if (seg.disabled) continue;
    const block = document.createElement('div');
    block.className = 'vt-sponsor';
    const left = (seg.startTime / duration) * 100;
    const width =
      seg.actionType === 'poi'
        ? 1
        : Math.max(0.6, ((seg.endTime - seg.startTime) / duration) * 100);
    block.style.left = `${left}%`;
    block.style.width = `${width}%`;
    block.style.background = CATEGORY_COLORS[seg.category] || '#00d400';
    block.title = `${CATEGORY_LABELS[seg.category]} (${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)})`;
    timeline.appendChild(block);
  }

  const playhead = document.createElement('div');
  playhead.className = 'vt-playhead';
  playhead.style.left = `${Math.min(100, (videoState.currentTimeSec / duration) * 100)}%`;
  timeline.appendChild(playhead);

  // Mode chips
  document.querySelectorAll('#chapter-mode-chips .seg-btn').forEach((chip) => {
    const mode = (chip as HTMLElement).dataset.mode;
    chip.classList.toggle('active', mode === settings.chapterFilterMode);
  });

  renderInterestFilterBar();

  // Chapters list
  const chList = document.getElementById('chapters-list') as HTMLElement;
  chList.textContent = '';
  const activeCh = getActiveChapter(chapters, videoState.currentTimeSec);
  let hiddenSkippedCount = 0;
  const filteredChapters = chapters.filter((c) => {
    if (
      chapterSearch &&
      !`${c.title} ${c.summary ?? ''}`.toLowerCase().includes(chapterSearch.toLowerCase())
    ) {
      return false;
    }
    if (settings.hideIgnoredChapters) {
      const rel = evaluateChapterRelevance(c, settings).relevance;
      if (rel === 'skip') {
        hiddenSkippedCount += 1;
        return false;
      }
    }
    return true;
  });

  if (filteredChapters.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent =
      chapters.length === 0
        ? 'No chapters yet. Click "Analyze" or pick Claude / ChatGPT / Gemini above.'
        : hiddenSkippedCount > 0
          ? `All ${hiddenSkippedCount} matching chapters are hidden by your Don't Care filter.`
          : 'No chapters match your filter.';
    chList.appendChild(p);
  } else {
    for (const ch of filteredChapters) {
      const rel = evaluateChapterRelevance(ch, settings);
      const card = document.createElement('div');
      card.className = `item-card${activeCh?.id === ch.id ? ' active' : ''}${
        rel.relevance === 'skip' ? ' is-skip' : rel.relevance === 'must_watch' ? ' is-care' : ''
      }`;
      card.dataset.chapterId = ch.id;
      card.addEventListener('click', () => void seekVideo(ch.startTime));
      if (activeCh?.id === ch.id) card.setAttribute('aria-current', 'true');

      const top = document.createElement('div');
      top.className = 'item-top';

      const left = document.createElement('div');
      left.className = 'item-left';

      const ts = document.createElement('span');
      ts.className = 'ts-badge';
      ts.textContent = formatTimestamp(ch.startTime);

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = ch.title;

      left.append(ts, title);
      makeActivatable(left, `Seek to ${formatTimestamp(ch.startTime)}: ${ch.title}`);

      const right = document.createElement('div');
      right.className = 'item-right';

      const fb = document.createElement('div');
      fb.className = `feedback-btns${
        rel.relevance === 'must_watch' || rel.relevance === 'skip' ? ' has-active' : ''
      }`;

      const careBtn = document.createElement('button');
      careBtn.type = 'button';
      careBtn.className = `fb-btn${rel.relevance === 'must_watch' ? ' is-active-care' : ''}`;
      careBtn.textContent = '★';
      careBtn.title =
        rel.relevance === 'must_watch' ? 'Remove from Topics I Care About' : 'I care about this topic';
      careBtn.setAttribute('aria-label', careBtn.title);
      careBtn.setAttribute('aria-pressed', String(rel.relevance === 'must_watch'));
      careBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const res = toggleChapterCare(ch, settings);
        void saveInterestUpdate({
          topicsCare: res.topicsCare,
          topicsIgnore: res.topicsIgnore,
          topicsAllow: res.topicsAllow,
        }).then(() => {
          showBanner(
            res.action === 'cared'
              ? `Added "${res.topic}" to Topics I Care About`
              : `Removed "${res.topic}" from Topics I Care About`,
            'success'
          );
        });
      });

      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = `fb-btn${rel.relevance === 'skip' ? ' is-active-skip' : ''}`;
      skipBtn.textContent = rel.relevance === 'skip' ? '↩' : '⊘';
      skipBtn.title =
        rel.relevance === 'skip'
          ? 'Un-ignore this topic (stop auto-skipping)'
          : "Don't care — auto-skip this topic in future videos too";
      skipBtn.setAttribute('aria-label', skipBtn.title);
      skipBtn.setAttribute('aria-pressed', String(rel.relevance === 'skip'));
      skipBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const res = toggleChapterIgnore(ch, settings);
        void saveInterestUpdate({
          topicsIgnore: res.topicsIgnore,
          topicsCare: res.topicsCare,
          topicsAllow: res.topicsAllow,
        }).then(() => {
          showBanner(
            res.action === 'ignored'
              ? `Added "${res.topic}" to Don't Care list — auto-skipping!`
              : `Un-ignored "${res.topic}" — no longer skipping`,
            'success'
          );
        });
      });

      // #21: pin the chapter for this video — never skipped or suggested for skipping.
      const chPinned = currentPinnedSpans().some(
        (sp) =>
          sp.id === ch.id ||
          (Math.abs(sp.startSec - ch.startTime) < 0.5 && Math.abs(sp.endSec - ch.endTime) < 0.5)
      );
      if (chPinned) card.classList.add('is-pinned');
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = `fb-btn ch-pin-btn${chPinned ? ' is-active-pin' : ''}`;
      pinBtn.textContent = '📌';
      pinBtn.title = chPinned
        ? 'Unpin this chapter'
        : 'Pin this chapter: never skipped or suggested for skipping in this video';
      pinBtn.setAttribute('aria-label', chPinned ? `Unpin chapter ${ch.title}` : `Pin chapter ${ch.title}`);
      pinBtn.setAttribute('aria-pressed', String(chPinned));
      pinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void setSpanPinned({ id: ch.id, startSec: ch.startTime, endSec: ch.endTime, title: ch.title }, !chPinned);
      });

      fb.append(pinBtn, careBtn, skipBtn);
      if (chPinned) fb.classList.add('has-active');
      right.appendChild(fb);

      top.append(left, right);
      card.appendChild(top);

      if (rel.reason || ch.summary) {
        const sub = document.createElement('div');
        sub.className = 'item-sub';
        sub.textContent =
          rel.relevance === 'skip' && rel.reason
            ? `${rel.reason}${ch.summary ? ` · ${ch.summary}` : ''}`
            : ch.summary || rel.reason || '';
        card.appendChild(sub);
      }

      chList.appendChild(card);
    }

    if (hiddenSkippedCount > 0) {
      const hint = document.createElement('p');
      hint.className = 'muted-small';
      hint.textContent = `${hiddenSkippedCount} "Don't Care" chapter(s) hidden`;
      chList.appendChild(hint);
    }
  }

  // Sponsor segments list
  (document.getElementById('sb-summary-text') as HTMLElement).textContent =
    `${nonChapterSegs.length} segments`;
  const fluffToggle = document.getElementById('quick-autoskip-fluff-toggle') as HTMLInputElement | null;
  if (fluffToggle) {
    fluffToggle.checked = settings.categoryRules?.filler === 'skip';
  }
  const segList = document.getElementById('segments-list') as HTMLElement;
  segList.textContent = '';

  if (nonChapterSegs.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent = 'No SponsorBlock or AI sponsor segments for this video.';
    segList.appendChild(p);
  } else {
    for (const seg of nonChapterSegs) {
      const card = document.createElement('div');
      card.className = 'item-card';
      card.addEventListener('click', () => void seekVideo(seg.startTime));

      const top = document.createElement('div');
      top.className = 'item-top';

      const left = document.createElement('div');
      left.className = 'item-left';

      const dot = document.createElement('span');
      dot.className = 'seg-dot';
      dot.style.background = CATEGORY_COLORS[seg.category] || '#00d400';

      const ts = document.createElement('span');
      ts.className = 'ts-badge';
      ts.textContent = `${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)}`;

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = CATEGORY_LABELS[seg.category] || seg.category;

      left.append(dot, ts, title);
      makeActivatable(
        left,
        `Seek to ${CATEGORY_LABELS[seg.category] || seg.category} at ${formatTimestamp(seg.startTime)}`
      );

      const segActions = document.createElement('div');
      segActions.className = 'kb-row-actions';

      const jumpPastBtn = document.createElement('button');
      jumpPastBtn.type = 'button';
      jumpPastBtn.className = 'btn btn-xs';
      jumpPastBtn.textContent = '⏭';
      jumpPastBtn.title = `Jump past this segment to ${formatTimestamp(seg.endTime)}`;
      jumpPastBtn.setAttribute('aria-label', jumpPastBtn.title);
      jumpPastBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void seekVideo(seg.endTime, { reason: 'Jumped past segment' });
      });

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-xs';
      const rule = settings.categoryRules?.[seg.category] ?? 'show';
      toggleBtn.textContent = seg.disabled
        ? 'Enable'
        : seg.source === 'ai'
          ? rule === 'skip'
            ? 'AI · Skip'
            : 'AI · Suggest'
          : 'Skip';
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeTabId) return;
        const nextDisabled = !seg.disabled;
        seg.disabled = nextDisabled;
        void sendTabMessage(activeTabId, {
          type: 'TOGGLE_SEGMENT_DISABLED',
          uuid: seg.uuid,
          disabled: nextDisabled,
        });
        renderWatchingTab();
      });

      segActions.append(jumpPastBtn, toggleBtn);
      top.append(left, segActions);
      card.appendChild(top);

      const segTranscriptSnippet = (() => {
        if (!videoState?.transcript?.length) return '';
        const winStart = Math.max(0, seg.startTime - 1);
        const winEnd = Math.max(seg.endTime + 1, seg.startTime + 8);
        const cues = videoState.transcript;
        const text = cues
          .filter((c, idx) => {
            const nextStart = cues[idx + 1]?.startSec;
            const cueEnd =
              c.durationSec && c.durationSec > 0
                ? c.startSec + c.durationSec
                : nextStart !== undefined
                  ? nextStart
                  : c.startSec + 8;
            return cueEnd > winStart && c.startSec < winEnd;
          })
          .map((c) => c.text.trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ');
        if (!text) return '';
        return text.length > 160 ? `“${text.slice(0, 157).trim()}…”` : `“${text}”`;
      })();

      if (seg.description || segTranscriptSnippet) {
        const sub = document.createElement('div');
        sub.className = 'item-sub';
        sub.textContent =
          seg.description && segTranscriptSnippet
            ? `${seg.description} — ${segTranscriptSnippet}`
            : seg.description || segTranscriptSnippet;
        card.appendChild(sub);
      }

      segList.appendChild(card);
    }
  }
}

function renderTranscriptTab() {
  const statusEl = document.getElementById('transcript-status') as HTMLElement;
  const listEl = document.getElementById('transcript-list') as HTMLElement;
  const hideSponsors = (document.getElementById('hide-sponsors-toggle') as HTMLInputElement).checked;
  listEl.textContent = '';

  if (!videoState?.meta) {
    statusEl.textContent = 'Open a YouTube video to inspect its transcript.';
    return;
  }

  // Collapse back to the first page whenever the video or the search changes (U-12).
  const windowKey = `${videoState.meta.videoId}|${transcriptSearch}|${hideSponsors}`;
  if (windowKey !== transcriptWindowKey) {
    transcriptWindowKey = windowKey;
    transcriptShowAll = false;
  }

  const rawCues = videoState.transcript;
  if (rawCues.length === 0) {
    statusEl.textContent = emptyTranscriptStatus(
      videoState.transcriptStatus,
      videoState.transcriptError
    );
    return;
  }

  const allSegs = [...videoState.sponsorSegments, ...videoState.aiSponsors];
  const stripped = stripSponsorSegmentsFromTranscript(rawCues, allSegs);
  const cuesToRender = hideSponsors ? stripped.cleanedCues : rawCues;
  const filtered = cuesToRender.filter((c) =>
    transcriptSearch ? c.text.toLowerCase().includes(transcriptSearch.toLowerCase()) : true
  );

  const { renderCount, remaining } = transcriptWindow(filtered.length, transcriptShowAll);
  const shownText =
    remaining > 0 ? `${renderCount} of ${filtered.length} lines shown` : `${filtered.length} lines shown`;
  statusEl.textContent = `${shownText} · ${stripped.removedCueCount} sponsor cues (${stripped.removedDurationSec}s) ${hideSponsors ? 'hidden' : 'marked'}`;

  const sponsorRanges = allSegs.filter(
    (s) => !s.disabled && s.category !== 'chapter' && s.category !== 'poi_highlight'
  );

  for (const cue of filtered.slice(0, renderCount)) {
    const row = document.createElement('div');
    const isSponsor =
      !hideSponsors &&
      sponsorRanges.some((r) => cue.startSec >= r.startTime && cue.startSec <= r.endTime);
    row.className = `cue-row${isSponsor ? ' is-sponsor' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = listEl.childElementCount === 0 ? 0 : -1;
    row.addEventListener('click', () => void seekVideo(cue.startSec));

    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(cue.startSec);

    const text = document.createElement('span');
    text.textContent = cue.text;

    row.append(ts, text);
    listEl.appendChild(row);
  }

  if (remaining > 0) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-sm transcript-more';
    moreBtn.textContent = `Show remaining ${remaining} line${remaining === 1 ? '' : 's'}`;
    moreBtn.addEventListener('click', () => {
      transcriptShowAll = true;
      renderTranscriptTab();
      // Keep keyboard users near where they were: focus the first newly revealed cue.
      const rows = listEl.querySelectorAll<HTMLElement>('.cue-row');
      rows[renderCount]?.focus();
    });
    listEl.appendChild(moreBtn);
  }
}

/**
 * Transcript cue rows are one Tab stop (roving tabindex): Up / Down / Home / End move between
 * rows, Enter / Space seek. Clicking or focusing a row makes it the Tab stop.
 */
function bindTranscriptRovingFocus() {
  const listEl = document.getElementById('transcript-list');
  if (!listEl) return;
  const rows = () => Array.from(listEl.querySelectorAll<HTMLElement>('.cue-row'));
  const makeCurrent = (row: HTMLElement) => {
    for (const r of rows()) r.tabIndex = r === row ? 0 : -1;
  };
  listEl.addEventListener('focusin', (e) => {
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('.cue-row');
    if (row) makeCurrent(row);
  });
  listEl.addEventListener('keydown', (e) => {
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('.cue-row');
    if (!row || e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      row.click();
      return;
    }
    const all = rows();
    const next = nextRovingIndex(all.indexOf(row), all.length, e.key);
    if (next === null) return;
    e.preventDefault();
    const target = all[next];
    if (target) {
      makeCurrent(target);
      target.focus();
    }
  });
}

async function saveInterestUpdate(partial: Partial<ExtensionSettings>) {
  const res = await sendMessage<{ settings: ExtensionSettings }>({
    type: 'SETTINGS_SAVE',
    settings: partial,
  });
  settings = res.settings;
  renderInterestFilterBar();
  renderSettingsInterestChips();
  renderWatchingTab();
}

function renderTopicChips(
  containerId: string,
  topics: string[],
  kind: 'ignore' | 'care',
  onRemove: (topic: string) => void
) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.textContent = '';

  if (topics.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'muted-small';
    empty.textContent = kind === 'ignore' ? 'No ignored topics yet.' : 'No priority topics yet.';
    container.appendChild(empty);
    return;
  }

  for (const topic of topics) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `topic-chip ${kind === 'ignore' ? 'topic-chip-ignore' : 'topic-chip-care'}`;
    chip.textContent = `${topic} ✕`;
    chip.title = `Remove "${topic}"`;
    chip.addEventListener('click', () => onRemove(topic));
    container.appendChild(chip);
  }
}

function renderInterestFilterBar() {
  const autoSkipEl = document.getElementById('quick-autoskip-toggle') as HTMLInputElement | null;
  if (autoSkipEl) autoSkipEl.checked = settings.autoSkipIgnoredChapters;
  const hideEl = document.getElementById('hide-skipped-toggle') as HTMLInputElement | null;
  if (hideEl) hideEl.checked = settings.hideIgnoredChapters;

  const countLabel = document.getElementById('interest-count-label');
  if (countLabel) {
    countLabel.textContent = String(settings.topicsIgnore.length);
  }

  renderTopicChips('quick-ignore-chips', settings.topicsIgnore, 'ignore', (topic) => {
    void saveInterestUpdate({ topicsIgnore: removeTopic(settings.topicsIgnore, topic) });
  });
}

function renderSettingsInterestChips() {
  const autoSkipEl = document.getElementById('set-autoskip-ignored') as HTMLInputElement | null;
  if (autoSkipEl) autoSkipEl.checked = settings.autoSkipIgnoredChapters;
  const autoReturnEl = document.getElementById('set-autoreturn-bridge') as HTMLInputElement | null;
  if (autoReturnEl) autoReturnEl.checked = settings.autoReturnAfterBridgeCapture;

  renderTopicChips('set-ignore-chips', settings.topicsIgnore, 'ignore', (topic) => {
    void saveInterestUpdate({ topicsIgnore: removeTopic(settings.topicsIgnore, topic) });
  });
  renderTopicChips('set-care-chips', settings.topicsCare, 'care', (topic) => {
    void saveInterestUpdate({ topicsCare: removeTopic(settings.topicsCare, topic) });
  });
}

function findCitedVideo(
  rawTitle: string,
  candidates: KnowledgeEntry[]
): KnowledgeEntry | undefined {
  const needle = rawTitle.trim().toLowerCase().replace(/^["'`]+|["'`]+$/g, '');
  if (!needle) return candidates[0];
  const pool = candidates.length > 0 ? [...candidates, ...kbEntries] : kbEntries;
  const exact = pool.find((e) => e.title.toLowerCase() === needle);
  if (exact) return exact;
  const contains = pool.find(
    (e) => e.title.toLowerCase().includes(needle) || needle.includes(e.title.toLowerCase().slice(0, 24))
  );
  if (contains) return contains;
  const words = needle.split(/\s+/).filter((w) => w.length >= 3);
  let best: { entry: KnowledgeEntry; hits: number } | null = null;
  for (const e of pool) {
    const t = e.title.toLowerCase();
    const hits = words.filter((w) => t.includes(w)).length;
    if (hits > 0 && (!best || hits > best.hits)) best = { entry: e, hits };
  }
  return best?.entry ?? candidates[0];
}

function renderKbAnswer(ansBox: HTMLElement, answerText: string, matchedEntries: KnowledgeEntry[] = []) {
  ansBox.classList.remove('hidden');
  ansBox.textContent = '';

  const textWrap = document.createElement('div');
  textWrap.className = 'answer-text';

  // Turn [Video Title @ MM:SS] or [Video Title @ H:MM:SS] into clickable jump pills
  const citeRe = /\[([^\]]+?)\s*@\s*(\d{1,2}:\d{2}(?::\d{2})?)\]/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = citeRe.exec(answerText)) !== null) {
    if (m.index > lastIdx) {
      textWrap.appendChild(document.createTextNode(answerText.slice(lastIdx, m.index)));
    }
    const citedTitle = m[1]!.trim();
    const tsStr = m[2]!;
    const sec = parseTimestamp(tsStr) ?? 0;
    const target = findCitedVideo(citedTitle, matchedEntries);

    if (target) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cite-pill';
      btn.textContent = `▶ ${citedTitle.slice(0, 34)}${citedTitle.length > 34 ? '…' : ''} @ ${tsStr}`;
      btn.title = `Jump to ${target.title} @ ${tsStr}`;
      btn.addEventListener('click', () => {
        void openOrSeekVideo(target.videoId, sec);
      });
      textWrap.appendChild(btn);
    } else {
      textWrap.appendChild(document.createTextNode(m[0]));
    }
    lastIdx = citeRe.lastIndex;
  }
  if (lastIdx < answerText.length) {
    textWrap.appendChild(document.createTextNode(answerText.slice(lastIdx)));
  }
  ansBox.appendChild(textWrap);
}

async function openOrSeekVideo(videoId: string, seconds: number) {
  const targetSec = Math.max(0, Math.floor(seconds));
  const ytTabs = await chrome.tabs.query({
    url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
  });
  const matching = ytTabs.find((t) => t.url?.includes(videoId));
  if (matching?.id) {
    activeTabId = matching.id;
    await chrome.tabs.update(matching.id, { active: true }).catch(() => {});
    await sendTabMessage(matching.id, { type: 'SEEK_TO', seconds: targetSec }).catch(() => {});
    return;
  }
  await chrome.tabs.create({
    url: `https://www.youtube.com/watch?v=${videoId}&t=${targetSec}s`,
  });
}

function renderCategoryChips() {
  const wrap = document.getElementById('kb-category-chips');
  if (!wrap) return;
  wrap.innerHTML = '';

  const categories = settings.kbCategories?.length
    ? settings.kbCategories
    : ['Work', 'AI & Tech', 'AI & Tech / Coding Agents', 'Learning', 'Personal'];

  const makeChip = (label: string, value: string, opts?: { color?: string; icon?: string; isSub?: boolean; title?: string }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip${opts?.isSub ? ' chip-subcat' : ''}${!kbViewingTrash && kbCategoryFilter === value ? ' active' : ''}`;
    if (opts?.title) btn.title = opts.title;
    if (opts?.color) {
      const dot = document.createElement('span');
      dot.className = 'cat-dot';
      dot.style.background = opts.color;
      btn.appendChild(dot);
    }
    btn.appendChild(document.createTextNode(opts?.icon ? `${opts.icon} ${label}` : label));
    btn.addEventListener('click', () => {
      kbViewingTrash = false;
      kbCategoryFilter = value;
      renderKbTab();
    });
    return btn;
  };

  wrap.appendChild(makeChip('All', 'all'));
  for (const cat of categories) {
    const style = getCategoryStyle(cat);
    const depth = getCategoryDepth(cat);
    const displayLabel = depth > 0 ? `↳ ${getCategoryLeaf(cat)}` : cat;
    wrap.appendChild(
      makeChip(displayLabel, cat, {
        color: style.color,
        icon: style.icon,
        isSub: depth > 0,
        title: depth > 0 ? `${cat} (nested subcategory)` : `${cat} (includes subcategories)`,
      })
    );
  }
  wrap.appendChild(makeChip('Uncategorized', 'uncategorized'));

  if (addingCategoryInline) {
    const creator = document.createElement('div');
    creator.className = 'cat-creator';

    let pickedIcon = CATEGORY_ICON_CHOICES[0]!;
    let pickedColor = CATEGORY_COLOR_CHOICES[0]!;

    const nameRow = document.createElement('div');
    nameRow.className = 'inline-add';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input input-sm';
    input.placeholder = 'Name or Parent / Sub (e.g. Work / AI)';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-primary btn-xs';
    saveBtn.textContent = 'Add';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-xs';
    cancelBtn.textContent = '✕';
    cancelBtn.title = 'Cancel new category';
    cancelBtn.setAttribute('aria-label', 'Cancel new category');
    nameRow.append(input, saveBtn, cancelBtn);

    const iconRow = document.createElement('div');
    iconRow.className = 'cat-creator-row';
    const iconBtns: HTMLButtonElement[] = [];
    for (const ico of CATEGORY_ICON_CHOICES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `icon-pick-btn${ico === pickedIcon ? ' active' : ''}`;
      b.textContent = ico;
      b.setAttribute('aria-label', `Category icon ${ico}`);
      b.addEventListener('click', () => {
        pickedIcon = ico;
        iconBtns.forEach((x) => x.classList.toggle('active', x === b));
      });
      iconBtns.push(b);
      iconRow.appendChild(b);
    }

    const colorRow = document.createElement('div');
    colorRow.className = 'cat-creator-row';
    const colorBtns: HTMLButtonElement[] = [];
    for (const col of CATEGORY_COLOR_CHOICES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `swatch-btn${col === pickedColor ? ' active' : ''}`;
      b.style.background = col;
      b.title = col;
      b.setAttribute('aria-label', `Category colour ${col}`);
      b.addEventListener('click', () => {
        pickedColor = col;
        colorBtns.forEach((x) => x.classList.toggle('active', x === b));
      });
      colorBtns.push(b);
      colorRow.appendChild(b);
    }

    const commit = () => {
      const val = normalizeCategoryPath(input.value);
      addingCategoryInline = false;
      if (val) {
        const nextCats = addUniqueTopic(categories, val);
        const nextMeta = {
          ...(settings.kbCategoryMeta ?? {}),
          [val]: { icon: pickedIcon, color: pickedColor },
        };
        kbCategoryFilter = val;
        kbViewingTrash = false;
        void saveInterestUpdate({ kbCategories: nextCats, kbCategoryMeta: nextMeta }).then(() => {
          renderKbTab();
        });
      } else {
        renderKbTab();
      }
    };

    saveBtn.addEventListener('click', commit);
    cancelBtn.addEventListener('click', () => {
      addingCategoryInline = false;
      renderKbTab();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        addingCategoryInline = false;
        renderKbTab();
      }
    });

    creator.append(nameRow, iconRow, colorRow);
    wrap.appendChild(creator);
    window.setTimeout(() => input.focus(), 0);
  } else {
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'chip';
    addBtn.textContent = '+';
    addBtn.title = 'Add category or nested subcategory (e.g. AI & Tech / Agents)';
    addBtn.setAttribute('aria-label', 'Add category');
    addBtn.addEventListener('click', () => {
      addingCategoryInline = true;
      renderKbTab();
    });
    wrap.appendChild(addBtn);
  }
}

function renderTagFilterBar(activeEntries: KnowledgeEntry[]) {
  const bar = document.getElementById('kb-tag-chips');
  if (!bar) return;
  bar.textContent = '';
  const counts = collectTagCounts(activeEntries).slice(0, 14);
  if (counts.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  if (kbTagFilter !== 'all') {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'kb-tag-filter-chip active';
    clear.textContent = `#${kbTagFilter} ×`;
    clear.title = 'Clear tag filter';
    clear.addEventListener('click', () => {
      kbTagFilter = 'all';
      renderKbTab();
    });
    bar.appendChild(clear);
  }
  for (const { tag, count } of counts) {
    if (tag === kbTagFilter) continue;
    // Two sibling buttons in one pill: filter, and remove-everywhere (keyboard reachable).
    const group = document.createElement('span');
    group.className = 'kb-tag-filter-group';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'kb-tag-filter-chip';
    btn.textContent = `#${tag} (${count})`;
    btn.title = `Show videos tagged #${tag}`;
    btn.addEventListener('click', () => {
      kbViewingTrash = false;
      kbTagFilter = tag;
      renderKbTab();
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'kb-tag-del-btn';
    del.textContent = '×';
    const delLabel = `Remove #${tag} from all ${count} video${count === 1 ? '' : 's'} in Library`;
    del.title = delLabel;
    del.setAttribute('aria-label', delLabel);
    del.addEventListener('click', async () => {
      if (
        count > 1 &&
        !(await confirmAction({
          title: `Remove #${tag}?`,
          message: `The tag will be removed from all ${count} videos in your Library.`,
          confirmLabel: 'Remove tag',
        }))
      ) {
        return;
      }
      try {
        const res = await sendMessage<{ updatedCount: number }>({
          type: 'KB_DELETE_TAG_GLOBAL',
          tag,
        });
        if (kbTagFilter === tag) kbTagFilter = 'all';
        await loadKb();
        showBanner(`Removed #${tag} from ${res.updatedCount} video(s).`, 'info');
        document.querySelector<HTMLElement>('#kb-tag-chips button')?.focus();
      } catch (err) {
        showErrorBanner(err, 'Could not remove the tag');
      }
    });

    group.append(btn, del);
    bar.appendChild(group);
  }
}

function renderBulkBar(categories: string[]) {
  const bar = document.getElementById('kb-bulk-bar');
  const toggleBtn = document.getElementById('kb-bulk-toggle-btn');
  toggleBtn?.classList.toggle('active', kbBulkMode);
  if (!bar) return;
  bar.classList.toggle('hidden', !kbBulkMode || kbViewingTrash);
  if (!kbBulkMode || kbViewingTrash) return;

  const countEl = document.getElementById('kb-bulk-count');
  if (countEl) countEl.textContent = `${selectedKbIds.size} selected`;

  const sel = document.getElementById('kb-bulk-cat-select') as HTMLSelectElement | null;
  if (sel) {
    const prev = sel.value;
    sel.textContent = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = 'Uncategorized';
    sel.appendChild(none);
    for (const c of categories) {
      const st = getCategoryStyle(c);
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = `${st.icon} ${c}`;
      sel.appendChild(opt);
    }
    if (prev && categories.includes(prev)) sel.value = prev;
  }
}

/** Banner action that restores a just-trashed entry via the existing KB_RESTORE message (U-3). */
function undoTrashAction(entry: KnowledgeEntry): BannerAction {
  return {
    label: 'Undo',
    onClick: async () => {
      try {
        await sendMessage({ type: 'KB_RESTORE', videoId: entry.videoId });
        await loadKb();
        showBanner(`Restored "${entry.title.slice(0, 36)}" to Library.`, 'success');
      } catch (err) {
        showErrorBanner(err, 'Restore failed');
      }
    },
  };
}

function renderKbTab() {
  const activeEntries = getActiveEntries(kbEntries);
  const trashedEntries = getTrashedEntries(kbEntries);
  const entityCount = activeEntries.reduce((acc, e) => acc + e.entities.length, 0);
  const strippedSec = activeEntries.reduce((acc, e) => acc + (e.sponsorTimeStrippedSec || 0), 0);

  (document.getElementById('stat-videos') as HTMLElement).textContent = String(activeEntries.length);
  (document.getElementById('stat-entities') as HTMLElement).textContent = String(entityCount);
  (document.getElementById('stat-saved-time') as HTMLElement).textContent =
    `${Math.round(strippedSec / 60)}m`;

  renderCategoryChips();

  const autoCatBtn = document.getElementById('kb-autocat-btn') as HTMLButtonElement | null;
  if (autoCatBtn && !autoCatBtn.disabled) {
    const uncatCount = activeEntries.filter((e) => !e.category).length;
    autoCatBtn.textContent = uncatCount > 0 ? `✨ Auto-Cat (${uncatCount})` : '✨ Auto-Cat';
    autoCatBtn.title =
      uncatCount > 0
        ? `Use AI to auto-categorize ${uncatCount} uncategorized video(s)`
        : 'Re-run AI auto-categorization across all Library videos';
  }

  const trashBtn = document.getElementById('kb-trash-tab-btn');
  if (trashBtn) {
    trashBtn.textContent = `🗑 Trash (${trashedEntries.length})`;
    trashBtn.classList.toggle('active', kbViewingTrash);
  }
  const trashBanner = document.getElementById('kb-trash-banner');
  const trashInfo = document.getElementById('kb-trash-info');
  const entityChips = document.getElementById('kb-entity-chips');
  const retentionDays = settings.trashRetentionDays || 30;
  trashBanner?.classList.toggle('hidden', !kbViewingTrash);
  entityChips?.classList.toggle('hidden', kbViewingTrash);
  if (trashInfo) {
    trashInfo.textContent = `${trashedEntries.length} in Recycle Bin (kept ${retentionDays}d before auto-purge).`;
  }

  const list = document.getElementById('kb-list') as HTMLElement;
  list.textContent = '';

  if (kbViewingTrash) {
    const filteredTrash = searchKnowledgeBase(trashedEntries, kbSearch, 'all', 'all');
    if (filteredTrash.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted-small';
      p.textContent = 'Recycle Bin is empty.';
      list.appendChild(p);
      return;
    }

    for (const { entry } of filteredTrash) {
      const card = document.createElement('div');
      card.className = 'item-card';

      const top = document.createElement('div');
      top.className = 'item-top';

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = entry.title;

      const daysLeft = Math.max(
        1,
        Math.ceil(retentionDays - (Date.now() - (entry.trashedAt ?? Date.now())) / 86_400_000)
      );
      const rowActions = document.createElement('div');
      rowActions.className = 'kb-row-actions';

      const daysBadge = document.createElement('span');
      daysBadge.className = 'muted-small';
      daysBadge.textContent = `${daysLeft}d left`;

      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'btn btn-xs';
      restoreBtn.textContent = '↩ Restore';
      restoreBtn.setAttribute('aria-label', `Restore "${entry.title}" to Library`);
      restoreBtn.addEventListener('click', async () => {
        await sendMessage({ type: 'KB_RESTORE', videoId: entry.videoId });
        await loadKb();
        showBanner(`Restored "${entry.title.slice(0, 36)}" to Library!`, 'success');
      });

      const delPermBtn = document.createElement('button');
      delPermBtn.type = 'button';
      delPermBtn.className = 'btn btn-xs btn-danger';
      delPermBtn.textContent = 'Delete';
      delPermBtn.title = 'Delete permanently now';
      delPermBtn.setAttribute('aria-label', `Delete "${entry.title}" permanently`);
      delPermBtn.addEventListener('click', async () => {
        // U-3: permanent delete needs an explicit confirmation.
        const ok = await confirmAction({
          title: 'Delete permanently?',
          message: `"${entry.title.slice(0, 80)}" will be removed from the Recycle Bin. This cannot be undone.`,
          confirmLabel: 'Delete',
        });
        if (!ok) return;
        await sendMessage({ type: 'KB_DELETE', videoId: entry.videoId });
        await loadKb();
        showBanner(`Permanently deleted "${entry.title.slice(0, 36)}".`, 'info');
      });

      rowActions.append(daysBadge, restoreBtn, delPermBtn);
      top.append(title, rowActions);

      const sub = document.createElement('div');
      sub.className = 'item-sub';
      sub.textContent = `${entry.channelName}${entry.category ? ` · ${entry.category}` : ''}`;

      card.append(top, sub);
      list.appendChild(card);
    }
    return;
  }

  const results = searchKnowledgeBase(
    activeEntries,
    kbSearch,
    kbEntityFilter,
    kbCategoryFilter,
    kbTagFilter
  );
  const categories = settings.kbCategories?.length
    ? settings.kbCategories
    : ['Work', 'AI & Tech', 'AI & Tech / Coding Agents', 'Learning', 'Personal'];
  renderTagFilterBar(activeEntries);
  lastVisibleKbIds = results.map((r) => r.entry.videoId);
  renderBulkBar(categories);
  if (results.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent =
      activeEntries.length === 0
        ? 'No saved videos yet. Analyze a YouTube video to build your AI Knowledge Base.'
        : 'No matching entries found.';
    list.appendChild(p);
    return;
  }

  for (const { entry, bestTimestampSec, matchSnippet } of results) {
    const card = document.createElement('div');
    card.className = 'item-card';

    const top = document.createElement('div');
    top.className = 'item-top';

    const left = document.createElement('div');
    left.className = 'item-left';

    if (kbBulkMode) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'kb-bulk-check';
      cb.checked = selectedKbIds.has(entry.videoId);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) selectedKbIds.add(entry.videoId);
        else selectedKbIds.delete(entry.videoId);
        renderBulkBar(categories);
      });
      left.appendChild(cb);
    }

    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(bestTimestampSec);
    ts.title = 'Jump to matched timestamp';
    ts.addEventListener('click', (e) => {
      e.stopPropagation();
      void openOrSeekVideo(entry.videoId, bestTimestampSec);
    });
    makeActivatable(ts, `Jump to ${formatTimestamp(bestTimestampSec)} in ${entry.title}`);

    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = entry.title;

    left.append(ts, title);

    const rowActions = document.createElement('div');
    rowActions.className = 'kb-row-actions';

    if (entry.category?.trim()) {
      const st = getCategoryStyle(entry.category);
      const catBadge = document.createElement('span');
      catBadge.className = 'kb-cat-badge';
      catBadge.style.borderColor = st.color;
      catBadge.style.color = st.color;
      catBadge.textContent = `${st.icon} ${getCategoryLeaf(entry.category)}`;
      catBadge.title = entry.category;
      rowActions.appendChild(catBadge);
    }

    const metaBadge = document.createElement('span');
    metaBadge.className = 'src-badge src-ai';
    metaBadge.textContent = `${entry.chapters.length} ch`;

    const quickTrashBtn = document.createElement('button');
    quickTrashBtn.type = 'button';
    quickTrashBtn.className = 'kb-trash-btn';
    quickTrashBtn.textContent = '🗑';
    quickTrashBtn.title = `Move to Recycle Bin (kept ${retentionDays} days)`;
    quickTrashBtn.setAttribute('aria-label', `Move "${entry.title}" to Recycle Bin`);
    quickTrashBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await sendMessage({ type: 'KB_TRASH', videoId: entry.videoId });
      await loadKb();
      showBanner(`Moved to Recycle Bin (kept ${retentionDays}d).`, 'info', undoTrashAction(entry));
    });

    rowActions.append(metaBadge, quickTrashBtn);
    top.append(left, rowActions);

    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = `${entry.channelName} · ${matchSnippet.slice(0, 120)}`;

    card.append(top, sub);

    card.addEventListener('click', () => {
      if (expandedKbIds.has(entry.videoId)) expandedKbIds.delete(entry.videoId);
      else expandedKbIds.add(entry.videoId);
      renderKbTab();
      // Re-render replaced the node: keep keyboard focus on this card.
      document
        .querySelector<HTMLElement>(
          `#kb-list [data-video-id="${CSS.escape(entry.videoId)}"] .item-title`
        )
        ?.focus();
    });
    card.dataset.videoId = entry.videoId;
    // Keyboard target is the title (clicks bubble to the card's toggle handler).
    makeActivatable(title);
    title.setAttribute('aria-expanded', String(expandedKbIds.has(entry.videoId)));

    if (expandedKbIds.has(entry.videoId)) {
      const detail = document.createElement('div');
      detail.className = 'kb-detail';
      detail.addEventListener('click', (e) => e.stopPropagation());

      const tldr = document.createElement('div');
      tldr.className = 'tldr';
      tldr.textContent = entry.tldr || 'No summary.';
      detail.appendChild(tldr);

      const filteredEntities =
        kbEntityFilter && kbEntityFilter !== 'all'
          ? entry.entities.filter((e) => e.type === kbEntityFilter)
          : entry.entities;

      if (filteredEntities.length > 0) {
        const entWrap = document.createElement('div');
        entWrap.className = 'chip-group';
        for (const ent of filteredEntities.slice(0, 30)) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'entity-chip';
          chip.textContent = `${ent.name} (${ent.type}) @ ${formatTimestamp(ent.timestampSec)}`;
          chip.title = ent.note;
          chip.addEventListener('click', () => {
            void openOrSeekVideo(entry.videoId, ent.timestampSec);
          });
          entWrap.appendChild(chip);
        }
        detail.appendChild(entWrap);
      }

      // Interactive inline tag editor (filter, remove, add)
      const tagWrap = document.createElement('div');
      tagWrap.className = 'chip-group';
      for (const tag of entry.tags) {
        const pill = document.createElement('span');
        pill.className = 'kb-tag-editable';

        const textBtn = document.createElement('button');
        textBtn.type = 'button';
        textBtn.className = 'kb-tag-text';
        textBtn.textContent = `#${tag}`;
        textBtn.title = `Filter Library by #${tag}`;
        textBtn.addEventListener('click', () => {
          kbTagFilter = tag;
          renderKbTab();
        });

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'kb-tag-rm';
        rmBtn.textContent = '×';
        rmBtn.title = `Remove #${tag}`;
        rmBtn.setAttribute('aria-label', `Remove tag ${tag}`);
        rmBtn.addEventListener('click', async () => {
          const nextTags = entry.tags.filter((t) => t !== tag);
          await sendMessage({ type: 'KB_SET_TAGS', videoId: entry.videoId, tags: nextTags });
          await loadKb();
        });

        pill.append(textBtn, rmBtn);
        tagWrap.appendChild(pill);
      }

      const addTagInput = document.createElement('input');
      addTagInput.type = 'text';
      addTagInput.className = 'kb-tag-add-input';
      addTagInput.placeholder = '+ tag';
      addTagInput.title = 'Type a tag and press Enter';
      addTagInput.addEventListener('keydown', async (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const clean = normalizeTag(addTagInput.value);
        addTagInput.value = '';
        if (!clean || entry.tags.includes(clean)) return;
        await sendMessage({
          type: 'KB_SET_TAGS',
          videoId: entry.videoId,
          tags: [...entry.tags, clean],
        });
        await loadKb();
      });
      tagWrap.appendChild(addTagInput);
      detail.appendChild(tagWrap);

      if (entry.keyTakeaways.length > 0) {
        const tkList = document.createElement('div');
        tkList.className = 'stack-sm';
        for (const tk of entry.keyTakeaways) {
          const row = document.createElement('div');
          row.className = 'takeaway-link';
          row.title = 'Jump to timestamp';
          row.addEventListener('click', () => {
            void openOrSeekVideo(entry.videoId, tk.timestampSec);
          });
          makeActivatable(row);
          const tkTs = document.createElement('span');
          tkTs.className = 'ts-badge';
          tkTs.textContent = formatTimestamp(tk.timestampSec);
          const tkText = document.createElement('span');
          tkText.textContent = tk.text;
          row.append(tkTs, tkText);
          tkList.appendChild(row);
        }
        detail.appendChild(tkList);
      }

      const catRow = document.createElement('div');
      catRow.className = 'kb-cat-select-row';
      const catLabel = document.createElement('span');
      catLabel.textContent = 'Category';
      const catSel = document.createElement('select');
      catSel.className = 'input kb-cat-select';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'Uncategorized';
      catSel.appendChild(noneOpt);
      for (const c of categories) {
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        catSel.appendChild(opt);
      }
      if (entry.category && !categories.includes(entry.category)) {
        const extraOpt = document.createElement('option');
        extraOpt.value = entry.category;
        extraOpt.textContent = entry.category;
        catSel.appendChild(extraOpt);
      }
      catSel.value = entry.category || '';
      catSel.addEventListener('change', async () => {
        await sendMessage({
          type: 'KB_SET_CATEGORY',
          videoId: entry.videoId,
          category: catSel.value,
        });
        await loadKb();
      });
      catRow.append(catLabel, catSel);
      detail.appendChild(catRow);

      const actions = document.createElement('div');
      actions.className = 'row-end';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-xs';
      openBtn.textContent = 'Jump / Open';
      openBtn.addEventListener('click', () => {
        void openOrSeekVideo(entry.videoId, bestTimestampSec);
      });

      const mdBtn = document.createElement('button');
      mdBtn.type = 'button';
      mdBtn.className = 'btn btn-xs';
      mdBtn.textContent = 'Export .md';
      mdBtn.addEventListener('click', () => {
        downloadTextFile(
          `${sanitizeFilename(entry.title)}.md`,
          exportEntryToMarkdown(entry),
          'text/markdown'
        );
      });

      const trashBtnCard = document.createElement('button');
      trashBtnCard.type = 'button';
      trashBtnCard.className = 'btn btn-xs btn-danger';
      trashBtnCard.textContent = 'Move to Trash';
      trashBtnCard.addEventListener('click', async () => {
        await sendMessage({ type: 'KB_TRASH', videoId: entry.videoId });
        await loadKb();
        showBanner(
          `Moved "${entry.title.slice(0, 36)}" to Recycle Bin.`,
          'info',
          undoTrashAction(entry)
        );
      });

      actions.append(openBtn, mdBtn, trashBtnCard);
      detail.appendChild(actions);
      card.appendChild(detail);
    }

    list.appendChild(card);
  }
}

function renderSettingsTab() {
  (document.getElementById('set-api-provider') as HTMLSelectElement).value = settings.apiProvider;
  formProvider = settings.apiProvider;
  for (const k of Object.keys(keyDrafts)) delete keyDrafts[k as AiProviderId];
  (document.getElementById('set-api-key') as HTMLInputElement).value =
    settings.providerKeys?.[settings.apiProvider] ?? settings.apiKey;
  (document.getElementById('set-api-model') as HTMLInputElement).value = settings.apiModel;
  (document.getElementById('set-custom-url') as HTMLInputElement).value = settings.customBaseUrl;
  (document.getElementById('set-or-autofree') as HTMLInputElement).checked = settings.openrouterAutoFree;
  (document.getElementById('set-or-freeonly') as HTMLInputElement).checked = settings.openrouterFreeOnly;
  (document.getElementById('set-or-daily-cap') as HTMLInputElement).value = String(
    settings.openrouterDailyCap ?? 0
  );
  (document.getElementById('set-or-paid-cap') as HTMLInputElement).value = String(
    settings.openrouterPaidDailyCap ?? 0
  );
  applyProviderUi(settings.apiProvider);
  renderEngineChip();
  (document.getElementById('set-sub-provider') as HTMLSelectElement).value =
    settings.subscriptionProvider;
  (document.getElementById('set-bridge-pill') as HTMLInputElement).checked =
    settings.bridgePillEnabled;
  (document.getElementById('set-sb-enabled') as HTMLInputElement).checked =
    settings.sponsorBlockEnabled;
  (document.getElementById('set-privacy-prefix') as HTMLInputElement).checked =
    settings.usePrivacyPrefix;
  (document.getElementById('set-strip-ai') as HTMLInputElement).checked =
    settings.stripSponsorsFromAi;
  (document.getElementById('set-ai-sponsors') as HTMLInputElement).checked =
    settings.aiFallbackSponsorDetection;
  (document.getElementById('set-inpage-hud') as HTMLInputElement).checked =
    settings.inPageHudEnabled;
  (document.getElementById('set-default-theater') as HTMLInputElement).checked =
    settings.defaultTheaterMode !== false;
  (document.getElementById('set-shortcuts') as HTMLInputElement).checked =
    settings.shortcutsEnabled;
  (document.getElementById('set-autopace-enabled') as HTMLInputElement).checked = Boolean(
    settings.autoPaceEnabled
  );
  (document.getElementById('set-target-wpm') as HTMLInputElement).value = String(
    settings.targetWpm ?? 185
  );

  (document.getElementById('set-gh-repo') as HTMLInputElement).value = settings.githubRepo;
  (document.getElementById('set-gh-branch') as HTMLInputElement).value = settings.githubBranch;
  (document.getElementById('set-gh-folder') as HTMLInputElement).value = settings.githubFolder;
  (document.getElementById('set-gh-token') as HTMLInputElement).value = settings.githubToken;
  (document.getElementById('set-gh-autopush') as HTMLInputElement).checked =
    settings.githubAutoPush;
  (document.getElementById('set-rag-enabled') as HTMLInputElement).checked = Boolean(
    settings.ragEnabled
  );
  (document.getElementById('set-rag-autoindex') as HTMLInputElement).checked =
    settings.ragAutoIndex !== false;
  (document.getElementById('set-rag-url') as HTMLInputElement).value = settings.ragEndpointUrl ?? '';
  (document.getElementById('set-rag-key') as HTMLInputElement).value = settings.ragApiKey ?? '';
  (document.getElementById('set-rag-cf-id') as HTMLInputElement).value =
    settings.ragCfAccessClientId ?? '';
  (document.getElementById('set-rag-cf-secret') as HTMLInputElement).value =
    settings.ragCfAccessClientSecret ?? '';
  const cfReady = Boolean(settings.ragEnabled && settings.ragEndpointUrl?.trim());
  document.getElementById('cf-sync-group')?.classList.toggle('hidden', !cfReady);

  renderSettingsInterestChips();
  renderInterestFilterBar();

  const rulesGrid = document.getElementById('category-rules-grid') as HTMLElement;
  rulesGrid.textContent = '';
  for (const cat of ALL_SPONSOR_CATEGORIES) {
    const row = document.createElement('div');
    row.className = 'rule-row';

    const left = document.createElement('div');
    left.className = 'rule-left';
    const dot = document.createElement('span');
    dot.className = 'seg-dot';
    dot.style.background = CATEGORY_COLORS[cat];
    const lbl = document.createElement('span');
    lbl.textContent = CATEGORY_LABELS[cat];
    left.append(dot, lbl);

    const sel = document.createElement('select');
    sel.className = 'input rule-select';
    sel.dataset.category = cat;
    for (const optVal of ['skip', 'mute', 'show', 'ignore'] as CategoryRule[]) {
      const opt = document.createElement('option');
      opt.value = optVal;
      opt.textContent = optVal[0]!.toUpperCase() + optVal.slice(1);
      sel.appendChild(opt);
    }
    sel.value = settings.categoryRules[cat] ?? 'show';

    row.append(left, sel);
    rulesGrid.appendChild(row);
  }
}

async function refreshGithubSyncPill() {
  const pill = document.getElementById('git-sync-pill');
  if (!pill) return;
  try {
    const res = await sendMessage<{
      configured: boolean;
      unsyncedCount: number;
      lastSyncedAt: number;
    }>({ type: 'GITHUB_SYNC_STATUS' });
    if (!res.configured) {
      pill.classList.add('hidden');
      return;
    }
    pill.classList.remove('hidden');
    if (res.unsyncedCount > 0) {
      pill.classList.add('unsynced');
      pill.textContent = `↑ ${res.unsyncedCount} unsynced`;
      pill.title = `${res.unsyncedCount} video(s) changed since last push — click to push now`;
    } else {
      pill.classList.remove('unsynced');
      pill.textContent = '✓ Synced';
      pill.title = res.lastSyncedAt
        ? `Last synced at ${new Date(res.lastSyncedAt).toLocaleTimeString()}`
        : 'All videos synced with GitHub';
    }
  } catch {
    pill.classList.add('hidden');
  }
}

async function loadKb() {
  const res = await sendMessage<{ entries: KnowledgeEntry[] }>({ type: 'KB_LIST' });
  kbEntries = res.entries ?? [];
  kbLoaded = true;
  renderKbTab();
  renderSetupCard();
  renderOpenTabsBar();
  void refreshGithubSyncPill();
}

async function syncActiveYouTubeTab() {
  let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isHeadless = (u?: string) => Boolean(u && u.includes('cm_headless=1'));
  if (!tab?.id || !tab.url?.includes('youtube.com/watch') || isHeadless(tab.url)) {
    const ytTabs = await chrome.tabs.query({
      url: ['https://www.youtube.com/watch*', 'https://www.youtube.com/shorts/*'],
      currentWindow: true,
    });
    tab = ytTabs.find((t) => !isHeadless(t.url)) ?? undefined;
  }
  activeTabId = tab?.id ?? null;

  if (!tab?.id || !tab.url?.includes('youtube.com/') || isHeadless(tab.url)) {
    videoState = null;
    renderWatchingTab();
    renderTranscriptTab();
    void refreshOpenYouTubeTabs();
    return;
  }

  try {
    const res = await sendTabMessage<{ state: ActiveVideoState }>(tab.id, {
      type: 'GET_ACTIVE_VIDEO_STATE',
    });
    videoState = res?.state ?? null;
    if (videoState) {
      tabStateByTabId.set(tab.id, videoState);
    }
  } catch {
    videoState = null;
  }

  renderWatchingTab();
  renderTranscriptTab();
  void refreshOpenYouTubeTabs();
}

/**
 * Before a settings-form save that would clear stored secrets (changed RAG URL, custom AI base URL
 * or GitHub repo while the form re-sends the old key), ask whether the existing key(s) belong to
 * the new server. Returns true = keep (save with secretsConfirmedForNewOrigin), false = clear.
 * Esc / backdrop also mean clear, the safe default.
 */
async function askKeepSecretsForNewServer(partial: Partial<ExtensionSettings>): Promise<boolean> {
  const check = checkSecretsBeforeSave(settings, partial);
  if (!check.ask) return false;
  return confirmDialog({
    title: 'Use the existing key(s) for the new server?',
    message:
      'The server or repository changed. Your stored key(s) were entered for the old one. Keep sending them to the new one, or clear them?',
    confirmLabel: 'Keep keys',
    cancelLabel: 'Clear keys',
    danger: false,
    details: check.wouldClear.map((label) => `${label} (cleared unless you keep it)`),
  }).then((r) => r.confirmed);
}

/** SETTINGS_SAVE for the settings forms; refills the secret fields when the save cleared any. */
async function saveSettingsForm(
  partial: Partial<ExtensionSettings>,
  keepSecrets: boolean
): Promise<{ settings: ExtensionSettings; clearedSecrets: string[] }> {
  const res = await sendMessage<{ settings: ExtensionSettings; clearedSecrets?: string[] }>({
    type: 'SETTINGS_SAVE',
    settings: partial,
    ...secretSaveFlags(keepSecrets),
  });
  settings = res.settings;
  const clearedSecrets = Array.isArray(res.clearedSecrets) ? res.clearedSecrets : [];
  if (clearedSecrets.length > 0) refillSecretFields();
  return { settings: res.settings, clearedSecrets };
}

/** Put the stored secrets (some now cleared) back into the form fields. */
function refillSecretFields() {
  const set = (id: string, value: string | undefined) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.value = value ?? '';
  };
  set('set-rag-key', settings.ragApiKey);
  set('set-rag-cf-id', settings.ragCfAccessClientId);
  set('set-rag-cf-secret', settings.ragCfAccessClientSecret);
  set('set-gh-token', settings.githubToken);
  const provider = (document.getElementById('set-api-provider') as HTMLSelectElement | null)?.value as
    | AiProviderId
    | undefined;
  if (provider) {
    delete keyDrafts[provider];
    set('set-api-key', settings.providerKeys?.[provider] ?? (settings.apiProvider === provider ? settings.apiKey : ''));
  }
}

function collectSettingsFromForm(): Partial<ExtensionSettings> {
  const categoryRules = { ...settings.categoryRules };
  document.querySelectorAll('#category-rules-grid select').forEach((el) => {
    const sel = el as HTMLSelectElement;
    const cat = sel.dataset.category as SponsorCategory | undefined;
    if (cat) {
      categoryRules[cat] = sel.value as CategoryRule;
    }
  });

  const provider = (document.getElementById('set-api-provider') as HTMLSelectElement)
    .value as AiProviderId;
  const apiKey = (document.getElementById('set-api-key') as HTMLInputElement).value.trim();
  const capRaw = Number((document.getElementById('set-or-daily-cap') as HTMLInputElement).value);
  const paidCapRaw = Number((document.getElementById('set-or-paid-cap') as HTMLInputElement).value);
  const providerKeys: Partial<Record<AiProviderId, string>> = {};
  for (const [p, v] of Object.entries(keyDrafts)) providerKeys[p as AiProviderId] = (v ?? '').trim();
  providerKeys[provider] = apiKey;

  return {
    apiProvider: provider,
    apiKey,
    providerKeys,
    apiModel: (document.getElementById('set-api-model') as HTMLInputElement).value.trim(),
    customBaseUrl: (document.getElementById('set-custom-url') as HTMLInputElement).value.trim(),
    openrouterAutoFree: (document.getElementById('set-or-autofree') as HTMLInputElement).checked,
    openrouterFreeOnly: (document.getElementById('set-or-freeonly') as HTMLInputElement).checked,
    openrouterDailyCap: Number.isFinite(capRaw) ? Math.min(Math.max(Math.floor(capRaw), 0), 1000) : 0,
    openrouterPaidDailyCap: Number.isFinite(paidCapRaw)
      ? Math.min(Math.max(Math.floor(paidCapRaw), 0), 10000)
      : 0,
    subscriptionProvider: (document.getElementById('set-sub-provider') as HTMLSelectElement)
      .value as SubscriptionProvider,
    bridgePillEnabled: (document.getElementById('set-bridge-pill') as HTMLInputElement).checked,
    sponsorBlockEnabled: (document.getElementById('set-sb-enabled') as HTMLInputElement).checked,
    usePrivacyPrefix: (document.getElementById('set-privacy-prefix') as HTMLInputElement).checked,
    stripSponsorsFromAi: (document.getElementById('set-strip-ai') as HTMLInputElement).checked,
    aiFallbackSponsorDetection: (
      document.getElementById('set-ai-sponsors') as HTMLInputElement
    ).checked,
    inPageHudEnabled: (document.getElementById('set-inpage-hud') as HTMLInputElement).checked,
    defaultTheaterMode: (document.getElementById('set-default-theater') as HTMLInputElement).checked,
    shortcutsEnabled: (document.getElementById('set-shortcuts') as HTMLInputElement).checked,
    autoPaceEnabled: (document.getElementById('set-autopace-enabled') as HTMLInputElement).checked,
    targetWpm: Math.min(
      280,
      Math.max(120, Math.round(Number((document.getElementById('set-target-wpm') as HTMLInputElement).value) || 185))
    ),
    autoSkipIgnoredChapters: (
      document.getElementById('set-autoskip-ignored') as HTMLInputElement
    ).checked,
    autoReturnAfterBridgeCapture: (
      document.getElementById('set-autoreturn-bridge') as HTMLInputElement
    ).checked,
    githubRepo: (document.getElementById('set-gh-repo') as HTMLInputElement).value.trim(),
    githubBranch:
      (document.getElementById('set-gh-branch') as HTMLInputElement).value.trim() || 'main',
    githubFolder:
      (document.getElementById('set-gh-folder') as HTMLInputElement).value.trim() ||
      'knowledge-base',
    githubToken: (document.getElementById('set-gh-token') as HTMLInputElement).value.trim(),
    githubAutoPush: (document.getElementById('set-gh-autopush') as HTMLInputElement).checked,
    ragEnabled: (document.getElementById('set-rag-enabled') as HTMLInputElement).checked,
    ragAutoIndex: (document.getElementById('set-rag-autoindex') as HTMLInputElement).checked,
    ragEndpointUrl: (document.getElementById('set-rag-url') as HTMLInputElement).value.trim(),
    ragApiKey: (document.getElementById('set-rag-key') as HTMLInputElement).value.trim(),
    ragCfAccessClientId: (document.getElementById('set-rag-cf-id') as HTMLInputElement).value.trim(),
    ragCfAccessClientSecret: (
      document.getElementById('set-rag-cf-secret') as HTMLInputElement
    ).value.trim(),
    categoryRules,
  };
}

// ---------------------------------------------------------------------------
// AI engine UI (provider cards, OpenRouter panel, engine chip)
// ---------------------------------------------------------------------------

function shortModelName(id: string): string {
  if (!id) return 'default';
  if (id === OPENROUTER_FREE_ROUTER) return 'Free router';
  const tail = id.split('/').pop() ?? id;
  return tail.replace(/:free$/i, '').slice(0, 28);
}

function formatCtx(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  return `${Math.round(n / 1000)}K`;
}

function currentFormKey(): string {
  return (document.getElementById('set-api-key') as HTMLInputElement | null)?.value.trim() ?? '';
}

function applyProviderUi(provider: AiProviderId) {
  const meta = PROVIDER_META[provider];
  document.querySelectorAll<HTMLElement>('.provider-card').forEach((card) => {
    const active = card.dataset.provider === provider;
    card.classList.toggle('active', active);
    card.setAttribute('aria-checked', String(active));
  });
  const isOr = provider === 'openrouter';
  document.getElementById('openrouter-panel')?.classList.toggle('hidden', !isOr);
  syncOpenRouterModelField();
  document.getElementById('custom-url-field')?.classList.toggle('hidden', provider !== 'custom');

  const keyInput = document.getElementById('set-api-key') as HTMLInputElement;
  keyInput.placeholder = meta.keyPlaceholder;
  const label = document.getElementById('api-key-label');
  if (label) label.textContent = provider === 'custom' ? 'API Key (optional)' : `${meta.label} API Key`;
  const link = document.getElementById('get-key-link') as HTMLAnchorElement | null;
  if (link) {
    link.href = meta.keyUrl;
    link.textContent = provider === 'custom' ? 'Get Ollama ↗' : 'Get a key ↗';
  }
  const modelInput = document.getElementById('set-api-model') as HTMLInputElement;
  modelInput.placeholder = isOr ? 'deepseek/deepseek-chat, anthropic/claude-sonnet-4, ...' : meta.defaultModel;
  updateKeyHint();
  if (isOr) {
    renderOpenRouterPanel();
    if (orModels.length === 0) void loadOpenRouterModels(false);
    void loadOpenRouterStatus(false);
  }
}

function syncOpenRouterModelField() {
  const isOr = formProvider === 'openrouter';
  const freeOnly = (document.getElementById('set-or-freeonly') as HTMLInputElement | null)?.checked ?? true;
  document.getElementById('model-field')?.classList.toggle('hidden', isOr && freeOnly);
}

function updateKeyHint() {
  const hint = document.getElementById('api-key-hint');
  if (!hint) return;
  const key = currentFormKey();
  hint.classList.remove('warn');
  if (formProvider === 'openrouter' && key && !looksLikeOpenRouterKey(key)) {
    hint.textContent = 'This does not look like an OpenRouter key (they start with "sk-or-").';
    hint.classList.add('warn');
    return;
  }
  hint.textContent =
    formProvider === 'custom'
      ? 'Only needed if your server requires one.'
      : `🔒 Stored locally in this browser and only sent to ${PROVIDER_META[formProvider].keyHost}.`;
}

function switchFormProvider(next: AiProviderId) {
  if (next === formProvider) return;
  keyDrafts[formProvider] = currentFormKey();
  formProvider = next;
  (document.getElementById('set-api-provider') as HTMLSelectElement).value = next;
  const keyInput = document.getElementById('set-api-key') as HTMLInputElement;
  keyInput.value = keyDrafts[next] ?? settings.providerKeys?.[next] ?? '';

  const modelInput = document.getElementById('set-api-model') as HTMLInputElement;
  const cur = modelInput.value.trim();
  const belongsElsewhere =
    !cur ||
    (next !== 'openrouter' && (cur.includes('/') || cur.endsWith(':free'))) ||
    (next === 'openrouter' && !cur.includes('/')) ||
    (next === 'deepseek' && !cur.startsWith('deepseek')) ||
    (next === 'gemini' && !cur.startsWith('gemini')) ||
    (next === 'anthropic' && !cur.startsWith('claude')) ||
    (next === 'openai' && (cur.startsWith('gemini') || cur.startsWith('claude') || cur.startsWith('deepseek')));
  if (belongsElsewhere) {
    modelInput.value =
      next === settings.apiProvider && settings.apiModel ? settings.apiModel : PROVIDER_META[next].defaultModel;
  }
  applyProviderUi(next);
}

async function loadOpenRouterModels(forceRefresh: boolean) {
  const list = document.getElementById('or-models-list');
  if (forceRefresh && list) list.classList.add('loading');
  try {
    const res = await sendMessage<{ models: OpenRouterModel[]; stale: boolean }>({
      type: 'OPENROUTER_MODELS',
      forceRefresh,
    });
    orModels = res.models ?? [];
    orModelsError = null;
    if (forceRefresh) {
      showBanner(
        res.stale
          ? 'OpenRouter unreachable — showing cached free models.'
          : `Found ${orModels.length} free models on OpenRouter.`,
        res.stale ? 'error' : 'success'
      );
    }
  } catch (err) {
    orModelsError = errorText(err) || 'Could not load models';
    if (forceRefresh) {
      showErrorBanner(err, 'Could not load models', { retry: () => void loadOpenRouterModels(true) });
    }
  } finally {
    list?.classList.remove('loading');
    renderOpenRouterPanel();
  }
}

async function loadOpenRouterStatus(forceRefresh: boolean) {
  try {
    const key = formProvider === 'openrouter' ? currentFormKey() : undefined;
    const res = await sendMessage<OpenRouterStatus>({
      type: 'OPENROUTER_STATUS',
      apiKey: key,
      forceRefresh,
    });
    orStatus = res;
  } catch {
    orStatus = null;
  }
  renderOpenRouterPanel();
  renderEngineChip();
}

function renderOpenRouterPanel() {
  // Usage meter
  const used = orStatus?.usage.requests ?? 0;
  const limit = orStatus?.dailyLimit ?? FREE_TIER_DAILY_LIMIT;
  const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  const fill = document.getElementById('or-meter-fill');
  if (fill) {
    fill.style.width = `${pct}%`;
    fill.classList.toggle('warn', pct >= 70 && pct < 100);
    fill.classList.toggle('danger', pct >= 100);
  }
  const count = document.getElementById('or-usage-count');
  if (count) count.textContent = `${used} / ${limit}`;

  const reset = document.getElementById('or-usage-reset');
  if (reset) {
    const now = Date.now();
    const cooldown = orStatus?.usage.cooldownUntil;
    if (cooldown && cooldown > now) {
      reset.textContent = `⏳ Rate-limited until ${formatClock(cooldown)}`;
      reset.className = 'warn-text';
    } else {
      const resetAt = orStatus?.resetAt ?? now;
      reset.textContent = `Resets in ${formatDuration(resetAt - now)} (00:00 UTC)`;
      reset.className = '';
    }
  }

  const keyStatus = document.getElementById('or-key-status');
  if (keyStatus) {
    keyStatus.className = 'key-status';
    if (!orStatus?.hasKey) {
      keyStatus.textContent = 'No key';
      keyStatus.classList.add('muted');
    } else if (orStatus.keyError) {
      keyStatus.textContent = '✕ Key rejected';
      keyStatus.classList.add('bad');
      keyStatus.title = orStatus.keyError;
    } else if (orStatus.keyInfo) {
      const ki = orStatus.keyInfo;
      keyStatus.textContent = ki.isFreeTier
        ? '✓ Free tier'
        : `✓ Credits${ki.limitRemaining !== null ? ` · $${ki.limitRemaining.toFixed(2)} left` : ''}`;
      keyStatus.classList.add('good');
      keyStatus.title = ki.label ? `Key: ${ki.label}` : '';
    } else {
      keyStatus.textContent = 'Key saved';
    }
  }

  const disconnectBtn = document.getElementById('or-oauth-disconnect-btn');
  disconnectBtn?.classList.toggle('hidden', !orStatus?.hasKey);
  const connectBtn = document.getElementById('or-oauth-connect-btn');
  if (connectBtn && !(connectBtn as HTMLButtonElement).disabled) {
    connectBtn.textContent = orStatus?.hasKey
      ? '↻ Reconnect OpenRouter (OAuth)'
      : '⚡ Connect with OpenRouter (OAuth)';
  }

  const paidEl = document.getElementById('or-usage-paid');
  if (paidEl) {
    const paidUsed = orStatus?.usage.paidRequests ?? 0;
    const paidCap = orStatus?.paidDailyCap ?? settings.openrouterPaidDailyCap ?? 0;
    const freeOnlyChecked = (document.getElementById('set-or-freeonly') as HTMLInputElement | null)?.checked ?? true;
    const showPaid = paidUsed > 0 || paidCap > 0 || !freeOnlyChecked;
    paidEl.classList.toggle('hidden', !showPaid);
    if (showPaid) {
      paidEl.textContent = paidCap > 0 ? `Paid today: ${paidUsed} / ${paidCap}` : `Paid today: ${paidUsed} (uncapped)`;
    }
  }

  const lastModel = document.getElementById('or-last-model');
  if (lastModel) {
    const m = orStatus?.usage.lastModel;
    lastModel.classList.toggle('hidden', !m);
    lastModel.textContent = m ? `Last answered by ${m}` : '';
  }

  renderModelsList();
}

function renderModelsList() {
  const list = document.getElementById('or-models-list');
  if (!list) return;
  const autoOn = (document.getElementById('set-or-autofree') as HTMLInputElement).checked;
  const freeOnly = (document.getElementById('set-or-freeonly') as HTMLInputElement).checked;
  const selectedModel = (document.getElementById('set-api-model') as HTMLInputElement).value.trim();
  list.textContent = '';

  const makeRow = (opts: {
    id: string;
    title: string;
    sub: string;
    badges: string[];
    active: boolean;
    onPick: () => void;
  }) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `model-row${opts.active ? ' active' : ''}`;
    row.setAttribute('role', 'radio');
    row.setAttribute('aria-checked', String(opts.active));
    row.title = opts.id;
    const radio = document.createElement('span');
    radio.className = 'model-radio';
    const body = document.createElement('span');
    body.className = 'model-body';
    const t = document.createElement('span');
    t.className = 'model-title';
    t.textContent = opts.title;
    const s = document.createElement('span');
    s.className = 'model-sub';
    s.textContent = opts.sub;
    body.append(t, s);
    const badges = document.createElement('span');
    badges.className = 'model-badges';
    for (const b of opts.badges) {
      const el = document.createElement('span');
      el.className = 'mini-badge';
      el.textContent = b;
      badges.appendChild(el);
    }
    row.append(radio, body, badges);
    row.addEventListener('click', opts.onPick);
    list.appendChild(row);
  };

  const chain = buildAutoFreeCandidates(orModels);
  makeRow({
    id: 'auto',
    title: '⚡ Auto — best free models',
    sub: chain.map(shortModelName).join(' → '),
    badges: ['RECOMMENDED'],
    active: autoOn,
    onPick: () => void pickOpenRouterModel(null),
  });

  if (orModels.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted-small model-empty';
    if (orModelsError) {
      empty.textContent = "Couldn't reach OpenRouter. ";
      empty.title = orModelsError;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-xs';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => void loadOpenRouterModels(true));
      empty.appendChild(retry);
    } else {
      empty.textContent = 'Loading free models from OpenRouter…';
    }
    list.appendChild(empty);
  }

  makeRow({
    id: OPENROUTER_FREE_ROUTER,
    title: 'OpenRouter Free Router',
    sub: 'openrouter/free — OpenRouter picks any available free model',
    badges: [],
    active: !autoOn && selectedModel === OPENROUTER_FREE_ROUTER,
    onPick: () => void pickOpenRouterModel(OPENROUTER_FREE_ROUTER),
  });

  for (const m of orModels.slice(0, 14)) {
    makeRow({
      id: m.id,
      title: m.name.replace(/\s*\(free\)\s*$/i, ''),
      sub: m.id,
      badges: [formatCtx(m.contextLength), ...(m.supportsJson ? ['JSON'] : [])],
      active: !autoOn && selectedModel === m.id,
      onPick: () => void pickOpenRouterModel(m.id),
    });
  }

  if (!freeOnly) {
    const paidPresets = [
      { id: 'deepseek/deepseek-chat', title: 'DeepSeek V3 (Chat)', sub: 'deepseek/deepseek-chat' },
      { id: 'google/gemini-2.5-flash', title: 'Gemini 2.5 Flash', sub: 'google/gemini-2.5-flash' },
      { id: 'openai/gpt-4.1-mini', title: 'GPT-4.1 Mini', sub: 'openai/gpt-4.1-mini' },
      { id: 'anthropic/claude-sonnet-4', title: 'Claude Sonnet 4', sub: 'anthropic/claude-sonnet-4' },
    ];
    for (const p of paidPresets) {
      makeRow({
        id: p.id,
        title: p.title,
        sub: p.sub,
        badges: ['PAID'],
        active: !autoOn && selectedModel === p.id,
        onPick: () => void pickOpenRouterModel(p.id),
      });
    }
  }

  const paidPresetIds = new Set([
    'deepseek/deepseek-chat',
    'google/gemini-2.5-flash',
    'openai/gpt-4.1-mini',
    'anthropic/claude-sonnet-4',
  ]);
  if (
    !autoOn &&
    selectedModel &&
    selectedModel !== OPENROUTER_FREE_ROUTER &&
    !orModels.some((m) => m.id === selectedModel) &&
    !( !freeOnly && paidPresetIds.has(selectedModel) )
  ) {
    makeRow({
      id: selectedModel,
      title: shortModelName(selectedModel),
      sub: `${selectedModel}${!isFreeModelId(selectedModel) ? (freeOnly ? ' — blocked: not free' : ' — PAID') : ''}`,
      badges: isFreeModelId(selectedModel) ? [] : ['PAID'],
      active: true,
      onPick: () => {},
    });
  }
}

async function pickOpenRouterModel(modelId: string | null) {
  const auto = document.getElementById('set-or-autofree') as HTMLInputElement;
  const modelInput = document.getElementById('set-api-model') as HTMLInputElement;
  auto.checked = modelId === null;
  if (modelId) modelInput.value = modelId;
  renderModelsList();
  // Persist immediately — picking a model is an explicit choice.
  try {
    const res = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: {
        apiProvider: 'openrouter',
        apiKey: currentFormKey(),
        openrouterAutoFree: modelId === null,
        openrouterFreeOnly: (document.getElementById('set-or-freeonly') as HTMLInputElement).checked,
        ...(modelId ? { apiModel: modelId } : {}),
      },
    });
    settings = res.settings;
    renderEngineChip();
    showBanner(modelId ? `Using ${shortModelName(modelId)} on OpenRouter.` : 'Auto free mode on.', 'success');
  } catch (err) {
    showErrorBanner(err, 'Could not save model');
  }
}

function engineLabel(): { text: string; ready: boolean } {
  const p = settings.apiProvider;
  const hasKey = p === 'custom' || Boolean((settings.providerKeys?.[p] ?? settings.apiKey ?? '').trim());
  if (!hasKey) return { text: 'Set up AI', ready: false };
  if (p === 'openrouter') {
    const used = orStatus?.usage.requests ?? 0;
    const limit = orStatus?.dailyLimit ?? FREE_TIER_DAILY_LIMIT;
    const name = settings.openrouterAutoFree ? 'Free auto' : shortModelName(settings.apiModel);
    return { text: `${name} · ${used}/${limit}`, ready: used < limit };
  }
  return { text: `${PROVIDER_META[p].label} · ${shortModelName(settings.apiModel)}`, ready: true };
}

function renderEngineChip() {
  const { text, ready } = engineLabel();
  const chip = document.getElementById('engine-chip');
  const label = document.getElementById('engine-chip-label');
  if (label) label.textContent = text;
  chip?.classList.toggle('not-ready', !ready);
  const hint = document.getElementById('analyze-engine-hint');
  if (hint) {
    hint.textContent = ready
      ? `Using ${settings.apiProvider === 'openrouter' ? 'OpenRouter' : PROVIDER_META[settings.apiProvider].label} · ${
          settings.apiProvider === 'openrouter' && settings.openrouterAutoFree
            ? 'auto-picked free models'
            : shortModelName(settings.apiModel)
        }`
      : 'No AI key yet. Click "Set up AI →", or use Claude / ChatGPT / Gemini beside it (web subscription).';
    hint.classList.toggle('warn', !ready);
  }
  updateAnalyzeButtonState();
  renderSetupCard();
}

/**
 * OpenRouter OAuth (PKCE) sign-in, shared by Settings → AI Engine and the first-run card.
 * Both buttons are disabled while the sign-in window is open.
 */
async function connectOpenRouterOAuth() {
  const btns = ['or-oauth-connect-btn', 'setup-oauth-btn']
    .map((id) => document.getElementById(id) as HTMLButtonElement | null)
    .filter((b): b is HTMLButtonElement => Boolean(b));
  const labels = btns.map((b) => b.textContent);
  for (const b of btns) {
    b.disabled = true;
    b.textContent = 'Opening OpenRouter…';
  }
  showBanner('Complete sign-in in the OpenRouter window (you can pick an Org/Project there)…', 'info');
  try {
    const res = await sendMessage<{ settings: ExtensionSettings; status: OpenRouterStatus }>({
      type: 'OPENROUTER_OAUTH_CONNECT',
    });
    settings = res.settings;
    orStatus = res.status;
    for (const k of Object.keys(keyDrafts)) delete keyDrafts[k as AiProviderId];
    (document.getElementById('set-api-key') as HTMLInputElement).value = settings.apiKey;
    updateKeyHint();
    renderOpenRouterPanel();
    renderEngineChip();
    showBanner('Connected to OpenRouter via OAuth PKCE!', 'success');
  } catch (err) {
    showErrorBanner(err, 'OpenRouter sign-in failed', { retry: () => void connectOpenRouterOAuth() });
  } finally {
    btns.forEach((b, i) => {
      b.disabled = false;
      b.textContent = labels[i] ?? b.textContent;
    });
    renderOpenRouterPanel();
  }
}

/**
 * S-7: settings export payload from the service worker (SETTINGS_EXPORT, authoritative stored
 * values). Falls back to the same shared builder on the panel's copy if the message fails.
 */
async function exportSettingsPayload(includeSecrets: boolean): Promise<Record<string, unknown>> {
  try {
    const res = await sendMessage<{ payload?: Record<string, unknown> }>({
      type: 'SETTINGS_EXPORT',
      includeSecrets,
    });
    if (res?.payload && typeof res.payload === 'object') return res.payload;
  } catch {
    // fall through
  }
  return buildSettingsExport(settings, { includeSecrets });
}

/** U-1: first-run checklist above the Now tab content. */
function renderSetupCard() {
  const card = document.getElementById('setup-card');
  if (!card) return;
  const state = setupCardState({
    engineConfigured: isAiEngineConfigured(settings),
    videoDetected: Boolean(videoState?.meta),
    libraryCount: getActiveEntries(kbEntries).length,
    dismissed: setupCardDismissed || !kbLoaded,
  });
  card.classList.toggle('hidden', !state.visible);
  if (!state.visible) return;
  const setStep = (id: string, done: boolean) => {
    const li = document.getElementById(id);
    if (!li) return;
    li.dataset.done = String(done);
    const num = li.querySelector('.setup-num');
    if (num) num.textContent = done ? '✓' : id === 'setup-step-engine' ? '1' : '2';
    const sr = li.querySelector('.setup-state');
    if (sr) sr.textContent = done ? '(done)' : '(to do)';
  };
  setStep('setup-step-engine', state.engineDone);
  setStep('setup-step-video', state.videoDone);
  const note = document.querySelector('#setup-step-engine .setup-done-note');
  if (note) {
    note.textContent = state.engineDone
      ? `Connected: ${settings.apiProvider === 'custom' ? 'Local / Custom server' : PROVIDER_META[settings.apiProvider].label}.`
      : '';
  }
  const disclosure = document.getElementById('setup-disclosure');
  if (disclosure && !disclosure.textContent) disclosure.textContent = DATA_DISCLOSURE;
}

async function dismissSetupCard() {
  setupCardDismissed = true;
  renderSetupCard();
  try {
    await chrome.storage.local.set({ [SETUP_CARD_DISMISSED_KEY]: true });
  } catch {
    // Not persisted; the card stays hidden for this panel session.
  }
  // Keep keyboard users in the Now tab rather than losing focus to <body>.
  document.getElementById('tabbtn-watching')?.focus();
}

async function loadSetupCardDismissed() {
  try {
    const res = await chrome.storage.local.get(SETUP_CARD_DISMISSED_KEY);
    setupCardDismissed = res?.[SETUP_CARD_DISMISSED_KEY] === true;
  } catch {
    setupCardDismissed = false;
  }
}

/** G-6 / K6: rebuild the "Target:" presets when the video (or its known duration) changes. */
function renderCutPresets() {
  const group = document.getElementById('cut-preset-group');
  const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
  if (!group || !input) return;
  const meta = videoState?.meta;
  const durationSec = meta?.durationSec ?? 0;
  const key = `${meta?.videoId ?? ''}|${durationSec}`;
  if (key === cutPresetKey) return;
  cutPresetKey = key;
  const presets = watchInPresets(durationSec);
  const selected = defaultWatchPreset(presets);
  group.textContent = '';
  for (const p of presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pace-opt-btn';
    btn.dataset.cutMin = String(p.minutes);
    btn.textContent = p.label;
    btn.title = p.title;
    group.appendChild(btn);
  }
  if (selected) input.value = String(selected.minutes);
  syncCutPresetSelection();
}

/** Marks the preset whose minutes equal the input value (none when a custom value is typed). */
function syncCutPresetSelection() {
  const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
  const val = Number(input?.value);
  document.querySelectorAll<HTMLButtonElement>('#cut-preset-group [data-cut-min]').forEach((b) => {
    const on = Number(b.dataset.cutMin) === val;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

/** Display name of the configured engine for status rows ("OpenRouter", "Gemini", ...). */
function engineName(): string {
  return PROVIDER_META[settings.apiProvider]?.label ?? 'AI';
}

function aiProviderLabels(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, meta] of Object.entries(PROVIDER_META)) out[id] = meta.label;
  return out;
}

const TAB_ORDER = ['watching', 'transcript', 'kb', 'settings'] as const;

/** Switches tabs, keeping role=tab state (aria-selected + roving tabindex) in sync (U-4). */
function activateTab(target: string, opts: { focus?: boolean } = {}) {
  hideBanner();
  document.querySelectorAll<HTMLElement>('.tab').forEach((b) => {
    const on = b.dataset.tab === target;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && opts.focus) b.focus();
  });
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  document.getElementById(`tab-${target}`)?.classList.add('active');
  if (target === 'kb') void loadKb();
}

/** U-2: route "Set up AI →" to Settings, open the AI Engine section and focus it. */
function openAiEngineSettings() {
  activateTab('settings');
  const card = document.getElementById('ai-config-card') as HTMLDetailsElement | null;
  if (!card) return;
  card.open = true;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const focusTarget =
    card.querySelector<HTMLElement>('.provider-card.active') ??
    card.querySelector<HTMLElement>('.provider-card') ??
    card.querySelector<HTMLElement>('summary');
  focusTarget?.focus({ preventScroll: true });
}

/** U-10 action "open search-index settings": Settings → Cloudflare Sync & RAG. */
function openSearchIndexSettings() {
  activateTab('settings');
  const card = document.getElementById('rag-settings-card') as HTMLDetailsElement | null;
  if (!card) return;
  card.open = true;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const focusTarget =
    card.querySelector<HTMLElement>('#set-rag-url') ?? card.querySelector<HTMLElement>('summary');
  focusTarget?.focus({ preventScroll: true });
}

/**
 * Asks Chrome for access to a user-configured endpoint (S-8). Must run from a click
 * handler: chrome.permissions.request needs a user gesture, so it is called first,
 * before any other await. Returns false when the URL is invalid or access is denied.
 */
async function ensureCustomHostPermission(baseUrl: string): Promise<boolean> {
  const pattern = originPatternForUrl(baseUrl);
  if (!pattern) return false;
  try {
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

/** Endpoints the user configured that need an optional host permission. */
function configuredEndpointPatterns(): Array<{ label: string; pattern: string }> {
  const out: Array<{ label: string; pattern: string }> = [];
  const rag = settings.ragEnabled ? settings.ragEndpointUrl?.trim() : '';
  if (rag) {
    const p = originPatternForUrl(rag);
    if (p) out.push({ label: 'RAG / Cloud Sync server', pattern: p });
  }
  const custom = settings.customBaseUrl?.trim();
  if (settings.apiProvider === 'custom' && custom) {
    const p = originPatternForUrl(custom);
    if (p && !out.some((o) => o.pattern === p)) out.push({ label: 'Local / Custom AI server', pattern: p });
  }
  return out;
}

/** S-8: show "Grant access" when a configured endpoint lost (or never had) host access. */
async function refreshPermissionBanner() {
  const banner = document.getElementById('perm-banner');
  const text = document.getElementById('perm-banner-text');
  if (!banner || !text) return;
  if (permBannerDismissed) {
    banner.classList.add('hidden');
    return;
  }
  const missing: Array<{ label: string; pattern: string }> = [];
  for (const ep of configuredEndpointPatterns()) {
    try {
      if (!(await chrome.permissions.contains({ origins: [ep.pattern] }))) missing.push(ep);
    } catch {
      // Invalid pattern for this Chrome; nothing we can request.
    }
  }
  if (missing.length === 0) {
    banner.classList.add('hidden');
    banner.dataset.patterns = '';
    return;
  }
  const hosts = missing.map((m) => m.pattern.replace(/\/\*$/, '')).join(', ');
  text.textContent = `ChapterMind needs your permission to reach your ${missing
    .map((m) => m.label)
    .join(' and ')} (${hosts}).`;
  banner.dataset.patterns = missing.map((m) => m.pattern).join(' ');
  banner.classList.remove('hidden');
}

function setInlineMsg(id: string, msg: string | null) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg ?? '';
  el.classList.toggle('hidden', !msg);
}

/** Alt+Z inside the panel: same UNDO_LAST_SKIP the YouTube page uses (U-21). */
async function undoLastSkipFromPanel() {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) {
    showBanner('No YouTube video tab found to undo a skip in.', 'error');
    return;
  }
  try {
    const res = await sendTabMessage<{ ok?: boolean }>(tabId, { type: 'UNDO_LAST_SKIP' });
    if (res?.ok) showBanner('Undid last skip and restored playback position.', 'info');
    else showBanner('No skip to undo yet.', 'info');
  } catch {
    showBanner('Refresh the YouTube tab once (F5) so ChapterMind reconnects.', 'error');
  }
}

function bindEvents() {
  document.getElementById('banner')?.addEventListener('click', () => hideBanner());

  // Tabs (WAI-ARIA tablist: click, Left/Right/Home/End with automatic activation)
  document.querySelectorAll<HTMLElement>('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      if (target) activateTab(target);
    });
  });
  document.querySelector('.tabs')?.addEventListener('keydown', (e) => {
    const ev = e as KeyboardEvent;
    const current = (ev.target as HTMLElement | null)?.dataset?.tab;
    if (!current) return;
    const idx = TAB_ORDER.indexOf(current as (typeof TAB_ORDER)[number]);
    const next = nextTabIndex(idx, TAB_ORDER.length, ev.key);
    if (next === null) return;
    ev.preventDefault();
    activateTab(TAB_ORDER[next]!, { focus: true });
  });

  // U-21: Alt+Z in the panel reverses the last skip on the YouTube tab.
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key.toLowerCase() !== 'z' && e.code !== 'KeyZ') return;
    e.preventDefault();
    void undoLastSkipFromPanel();
  });

  // S-8: permission banner for user-configured endpoints
  document.getElementById('perm-banner-grant-btn')?.addEventListener('click', async () => {
    const banner = document.getElementById('perm-banner');
    const patterns = (banner?.dataset.patterns ?? '').split(' ').filter(Boolean);
    if (patterns.length === 0) return;
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: patterns });
    } catch {
      granted = false;
    }
    if (granted) {
      showBanner('Access granted. Cloud Sync / custom AI server can be reached again.', 'success');
    } else {
      showBanner(
        'Access not granted. Sync and RAG to that server stay off until you click "Grant access".',
        'error'
      );
    }
    void refreshPermissionBanner();
  });
  document.getElementById('perm-banner-dismiss-btn')?.addEventListener('click', () => {
    permBannerDismissed = true;
    document.getElementById('perm-banner')?.classList.add('hidden');
  });

  // Interest filter quick controls (Now Watching tab)
  document.getElementById('quick-autoskip-toggle')?.addEventListener('change', (e) => {
    void saveInterestUpdate({
      autoSkipIgnoredChapters: (e.currentTarget as HTMLInputElement).checked,
    });
  });

  document.getElementById('hide-skipped-toggle')?.addEventListener('change', (e) => {
    void saveInterestUpdate({
      hideIgnoredChapters: (e.currentTarget as HTMLInputElement).checked,
    });
  });

  const addQuickIgnore = () => {
    const input = document.getElementById('quick-ignore-input') as HTMLInputElement | null;
    const val = input?.value.trim() ?? '';
    if (!val) return;
    if (input) input.value = '';
    void saveInterestUpdate({
      topicsIgnore: addUniqueTopic(settings.topicsIgnore, val),
      topicsCare: removeTopic(settings.topicsCare, val),
    }).then(() => {
      showBanner(`Added "${val}" to Don't Care auto-skip list!`, 'success');
    });
  };
  document.getElementById('quick-ignore-add-btn')?.addEventListener('click', addQuickIgnore);
  document.getElementById('quick-ignore-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addQuickIgnore();
    }
  });

  // Settings Interest Profile add controls
  const addSetIgnore = () => {
    const input = document.getElementById('set-ignore-input') as HTMLInputElement | null;
    const val = input?.value.trim() ?? '';
    if (!val) return;
    if (input) input.value = '';
    void saveInterestUpdate({
      topicsIgnore: addUniqueTopic(settings.topicsIgnore, val),
      topicsCare: removeTopic(settings.topicsCare, val),
    });
  };
  document.getElementById('set-ignore-add-btn')?.addEventListener('click', addSetIgnore);
  document.getElementById('set-ignore-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSetIgnore();
    }
  });

  const addSetCare = () => {
    const input = document.getElementById('set-care-input') as HTMLInputElement | null;
    const val = input?.value.trim() ?? '';
    if (!val) return;
    if (input) input.value = '';
    void saveInterestUpdate({
      topicsCare: addUniqueTopic(settings.topicsCare, val),
      topicsIgnore: removeTopic(settings.topicsIgnore, val),
    });
  };
  document.getElementById('set-care-add-btn')?.addEventListener('click', addSetCare);
  document.getElementById('set-care-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSetCare();
    }
  });

  document.getElementById('refresh-btn')?.addEventListener('click', async () => {
    hideBanner();
    if (activeTabId) {
      await sendTabMessage(activeTabId, { type: 'REFRESH_VIDEO' }).catch(() => {});
    }
    await syncActiveYouTubeTab();
  });

  document.getElementById('visual-timeline')?.addEventListener('click', (e) => {
    if (!videoState?.meta) return;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    void seekVideo(ratio * videoState.meta.durationSec);
  });

  document.getElementById('prev-ch-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const target = getAdjacentChapter(getMergedChapters(), videoState.currentTimeSec, 'prev');
    if (target) void seekVideo(target.startTime);
  });

  document.getElementById('next-ch-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const target = getAdjacentChapter(getMergedChapters(), videoState.currentTimeSec, 'next');
    if (target) void seekVideo(target.startTime);
  });

  document.getElementById('quick-autoskip-fluff-toggle')?.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  document.getElementById('quick-autoskip-fluff-toggle')?.addEventListener('change', async (e) => {
    const on = (e.currentTarget as HTMLInputElement).checked;
    const res = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: {
        categoryRules: {
          ...settings.categoryRules,
          filler: on ? 'skip' : 'show',
        },
      },
    });
    settings = res.settings;
    renderWatchingTab();
    showBanner(
      on
        ? 'Auto-Fluff ON: AI-detected segments (fluff, promo, repeats) now skip automatically. Alt+Z undoes any skip.'
        : 'Auto-Fluff OFF: AI-detected segments are shown as Skip? suggestions only.',
      'info'
    );
  });

  document.getElementById('deep-skip-scan-btn')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!videoState?.meta) return;
    if (videoState.transcript.length === 0) {
      showErrorBanner(new Error('No transcript loaded yet for this video.'), 'No transcript');
      return;
    }
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = 'Scanning…';
    const meta = videoState.meta;
    const transcript = videoState.transcript;
    const sponsorSegments = videoState.sponsorSegments;
    try {
      const res = await runLongJob(
        { label: 'Deep Scan: looking for fluff and self-promo', trigger: btn, timeoutMs: JOB_WAIT_MS.ai },
        () =>
          sendMessage<{ segments: SponsorSegment[] }>({
            type: 'DEEP_SKIP_SCAN',
            meta,
            transcript,
            sponsorSegments,
          })
      );
      if (!videoState || videoState.meta?.videoId !== meta.videoId) return;
      videoState.aiSponsors = res.segments ?? [];
      renderWatchingTab();
      const drawer = document.getElementById('sb-drawer') as HTMLDetailsElement | null;
      if (drawer) drawer.open = true;
      showBanner(
        res.segments.length > 0
          ? `Found ${res.segments.length} skippable fluff/promo segment(s)!`
          : 'No extra fluff or promo segments found — this video is pretty tight!',
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Deep Skip Scan failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '✂ Deep Scan';
    }
  });

  // Hero Cut & Novelty Prompt Box controls
  // G-6: presets are rebuilt per video (renderCutPresets), so listen on the group.
  document.getElementById('cut-preset-group')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-cut-min]');
    if (!btn) return;
    const mins = Number(btn.dataset.cutMin) || 12;
    const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
    if (input) input.value = String(mins);
    syncCutPresetSelection();
  });
  document.getElementById('cut-budget-input')?.addEventListener('input', () => syncCutPresetSelection());

  document.getElementById('plan-cut-btn')?.addEventListener('click', async (e) => {
    if (!videoState?.meta) return;
    if (videoState.transcriptVerification && !videoState.transcriptVerification.ok) {
      showErrorBanner(
        new Error('Transcript verification failed — refresh captions before planning.'),
        'Transcript mismatch'
      );
      return;
    }
    const btn = e.currentTarget as HTMLButtonElement;
    const goalPrompt =
      (document.getElementById('cut-goal-input') as HTMLTextAreaElement | null)?.value.trim() ||
      'Focus on live demos, core insights, and skip basic intro/setup.';
    const budgetMinutes = Math.max(
      1,
      Math.min(600, Number((document.getElementById('cut-budget-input') as HTMLInputElement | null)?.value) || 12)
    );
    btn.textContent = 'Planning…';
    const meta = videoState.meta;
    const chapters = getMergedChapters();
    const transcript = videoState.transcript;
    const sponsorSegments = [...videoState.sponsorSegments, ...videoState.aiSponsors];
    try {
      const res = await runLongJob(
        { label: `Planning a ${budgetMinutes}m target`, trigger: btn, timeoutMs: JOB_WAIT_MS.ai },
        () =>
          sendMessage<{ plan: WatchPlan; usedAi: boolean }>({
            type: 'PLAN_WATCH_CUT',
            meta,
            chapters,
            transcript,
            sponsorSegments,
            goalPrompt,
            budgetMinutes,
            protectedIds: currentPinnedSpans().map((sp) => sp.id),
            protectedSpans: currentPinnedSpans(),
            baseRate: viewerBaseRate(),
          })
      );
      draftWatchPlan = migrateWatchPlan(res.plan);
      renderWatchingTab();
      if (draftWatchPlan) {
        showBanner(
          `Plan ready (${res.usedAi ? 'AI-ranked' : 'local-ranked'}): ${formatWatchPlanSummary(summarizeWatchPlan(draftWatchPlan, viewerBaseRate()), viewerBaseRate())}. Review below and click ▶ Start.`,
          'success'
        );
      }
    } catch (err) {
      showErrorBanner(err, 'Failed to build the plan', { retry: () => btn.click() });
    } finally {
      btn.textContent = '🎯 Plan';
    }
  });

  document.getElementById('whats-new-btn')?.addEventListener('click', async (e) => {
    if (!videoState?.meta) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = 'Comparing…';
    const meta = videoState.meta;
    const chapters = getMergedChapters();
    const transcript = videoState.transcript;
    try {
      const res = await runLongJob(
        { label: 'Comparing with your Library', trigger: btn, timeoutMs: JOB_WAIT_MS.ai },
        () =>
          sendMessage<{ report: NoveltyReport; usedAi: boolean }>({
            type: 'CHECK_VIDEO_NOVELTY',
            meta,
            chapters,
            transcript,
          })
      );
      currentNoveltyReport = res.report;
      renderNoveltyReport();
      showBanner(
        `${res.report.noveltyScore}% New to You (compared against ${res.report.comparedCount} kept Library videos).`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Novelty comparison failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '🆕 New?';
    }
  });

  document.getElementById('undo-last-skip-btn')?.addEventListener('click', () => {
    void undoLastSkipFromPanel();
  });

  // Smart Pace popover toggle + custom speed controls
  document.getElementById('pace-popover-toggle')?.addEventListener('click', (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const bar = document.getElementById('pace-bar');
    if (!bar) return;
    const isNowOpen = !bar.classList.toggle('hidden');
    btn.classList.toggle('is-open', isNowOpen);
    btn.setAttribute('aria-expanded', String(isNowOpen));
  });

  document.getElementById('pace-wpm-badge')?.addEventListener('click', () => {
    document.getElementById('pace-gaps-list')?.classList.toggle('hidden');
  });

  document.getElementById('pace-auto-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const pace = estimateSpeakerPace(
      videoState.transcript,
      videoState.sponsorSegments,
      settings.targetWpm ?? 185
    );
    const target = pace ? pace.recommendedRate : 1.5;
    void setVideoPlaybackRate(target).then(() => {
      showBanner(
        pace
          ? `Speaker is ${pace.wpm} WPM (${pace.label}) → set speed to ${target.toFixed(2)}x!`
          : `Set playback speed to ${target.toFixed(2)}x.`,
        'success'
      );
    });
  });

  document.getElementById('pace-dec-btn')?.addEventListener('click', () => {
    const cur = normalizePlaybackRate(videoState?.playbackRate ?? 1);
    void setVideoPlaybackRate(cur - 0.1);
  });

  document.getElementById('pace-inc-btn')?.addEventListener('click', () => {
    const cur = normalizePlaybackRate(videoState?.playbackRate ?? 1);
    void setVideoPlaybackRate(cur + 0.1);
  });

  document.getElementById('pace-reset-btn')?.addEventListener('click', () => {
    void setVideoPlaybackRate(1.0);
  });

  document.getElementById('pace-rate-input')?.addEventListener('change', (e) => {
    const val = Number((e.currentTarget as HTMLInputElement).value);
    if (Number.isFinite(val)) void setVideoPlaybackRate(val);
  });

  document.getElementById('pace-dynamic-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'window' ? 'off' : 'window';
    await setPaceMode(next);
    showBanner(
      next === 'window'
        ? `Windowed Dynamic Pace ON (${settings.dynamicWindowSec ?? 60}s rolling window).`
        : 'Windowed Dynamic Pace OFF.',
      'info'
    );
  });

  document.getElementById('pace-chapter-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'chapter' ? 'off' : 'chapter';
    await setPaceMode(next);
    showBanner(
      next === 'chapter'
        ? 'Per-Chapter Pace ON — speed adapts automatically for each chapter.'
        : 'Per-Chapter Pace OFF.',
      'info'
    );
  });

  document.getElementById('pace-silence-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'silence' ? 'off' : 'silence';
    await setPaceMode(next);
    showBanner(
      next === 'silence'
        ? `Live Audio Silence Boost ON — pauses < ${settings.silenceThresholdDb ?? -38} dB speed up to ${(settings.silenceBoostRate ?? 2.5).toFixed(1)}x!`
        : 'Live Audio Silence Boost OFF.',
      'info'
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-pace-win]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const win = Number(btn.dataset.paceWin);
      if (!Number.isFinite(win)) return;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { dynamicWindowSec: win },
      });
      settings = res.settings;
      renderPaceBar();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-sil-rate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rate = Number(btn.dataset.silRate);
      if (!Number.isFinite(rate)) return;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { silenceBoostRate: rate },
      });
      settings = res.settings;
      renderPaceBar();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-sil-db]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const db = Number(btn.dataset.silDb);
      if (!Number.isFinite(db)) return;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { silenceThresholdDb: db },
      });
      settings = res.settings;
      renderPaceBar();
    });
  });

  document.getElementById('pace-crisp-btn')?.addEventListener('click', async () => {
    const nextEnabled = !settings.crispVoiceEnabled;
    try {
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { crispVoiceEnabled: nextEnabled },
      });
      settings = res.settings;
      renderPaceBar();
      showBanner(
        nextEnabled
          ? 'Crisp Voice ON — real-time EQ & compression active for clear fast speech.'
          : 'Crisp Voice OFF — bypassed to raw YouTube audio.',
        'info'
      );
    } catch {
      showBanner('Could not toggle Crisp Voice.', 'error');
    }
  });

  document.getElementById('tldr-toggle-btn')?.addEventListener('click', (e) => {
    const tldr = document.getElementById('video-tldr');
    const btn = e.currentTarget as HTMLButtonElement;
    if (!tldr) return;
    const expanded = !tldr.classList.toggle('clamped');
    btn.textContent = expanded ? 'Less' : 'More';
  });

  document.querySelectorAll('#chapter-mode-chips .seg-btn').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const mode = (chip as HTMLElement).dataset.mode as ChapterFilterMode;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { chapterFilterMode: mode },
      });
      settings = res.settings;
      renderWatchingTab();
    });
  });

  document.getElementById('chapter-search')?.addEventListener('input', (e) => {
    chapterSearch = (e.target as HTMLInputElement).value;
    renderWatchingTab();
  });

  // Analyze via API (safe across concurrent multi-tab / multi-video switches)
  document.getElementById('analyze-api-btn')?.addEventListener('click', async (e) => {
    if ((e.currentTarget as HTMLElement).dataset.mode === 'setup') {
      openAiEngineSettings();
      return;
    }
    if (!videoState?.meta) return;
    if (videoState.transcript.length === 0) {
      showErrorBanner(new Error('No transcript available for this video yet.'), 'No transcript');
      return;
    }

    const targetMeta = videoState.meta;
    const targetVideoId = targetMeta.videoId;
    if (analyzingVideoIds.has(targetVideoId)) return;

    const targetTranscript = [...videoState.transcript];
    const targetChapters = [...videoState.youtubeChapters];
    const targetSponsors = [...videoState.sponsorSegments];

    analyzingVideoIds.add(targetVideoId);
    updateAnalyzeButtonState();
    renderOpenTabsBar();

    try {
      const res = await runLongJob(
        {
          label: `Analyzing "${targetMeta.title.slice(0, 36)}" with ${engineName()}`,
          timeoutMs: JOB_WAIT_MS.ai,
        },
        () =>
          sendMessage<{ entry: KnowledgeEntry }>({
            type: 'ANALYZE_VIDEO_API',
            meta: targetMeta,
            transcript: targetTranscript,
            youtubeChapters: targetChapters,
            sponsorSegments: targetSponsors,
          })
      );

      for (const [tid, st] of tabStateByTabId.entries()) {
        if (st.meta?.videoId === res.entry.videoId) {
          tabStateByTabId.set(tid, {
            ...st,
            kbEntry: res.entry,
            aiSponsors: res.entry.aiSponsors,
          });
        }
      }

      if (videoState?.meta?.videoId === res.entry.videoId) {
        videoState.kbEntry = res.entry;
        videoState.aiSponsors = res.entry.aiSponsors;
        renderWatchingTab();
      }
      await loadKb();
      showBanner(
        `Saved ${res.entry.chapters.length} AI chapters for "${res.entry.title.slice(0, 36)}"!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'API analysis failed', {
        retry: () => document.getElementById('analyze-api-btn')?.click(),
      });
    } finally {
      analyzingVideoIds.delete(targetVideoId);
      updateAnalyzeButtonState();
      renderOpenTabsBar();
      if (settings.apiProvider === 'openrouter') void loadOpenRouterStatus(false);
    }
  });

  // Subscription Bridge buttons (Gemini / ChatGPT / Claude)
  document.querySelectorAll('[data-bridge-provider]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!videoState?.meta) return;
      if (videoState.transcript.length === 0) {
        showErrorBanner(new Error('No transcript loaded yet for this video.'), 'No transcript');
        return;
      }
      const provider = (btn as HTMLElement).dataset.bridgeProvider as SubscriptionProvider;
      try {
        const res = await sendMessage<{ prompt: string }>({
          type: 'START_SUBSCRIPTION_BRIDGE',
          provider,
          kind: 'analyze_video',
          meta: videoState.meta,
          transcript: videoState.transcript,
          youtubeChapters: videoState.youtubeChapters,
          sponsorSegments: videoState.sponsorSegments,
          tabId: activeTabId ?? undefined,
        });
        await navigator.clipboard.writeText(res.prompt).catch(() => {});
        showBanner(
          `Opened ${provider} & copied sponsor-free prompt! Use the floating Bridge Pill ("Paste Prompt" → "Capture Reply") or paste below.`,
          'success'
        );
      } catch (err) {
        showErrorBanner(err, 'Could not launch bridge');
      }
    });
  });

  // Manual Paste Reply
  document.getElementById('toggle-manual-paste-btn')?.addEventListener('click', () => {
    document.getElementById('manual-paste-box')?.classList.toggle('hidden');
  });

  document.getElementById('copy-prompt-only-btn')?.addEventListener('click', async () => {
    if (!videoState?.meta || videoState.transcript.length === 0) {
      showBanner('Need an active YouTube video with transcript first.', 'error');
      return;
    }
    const stripped = stripSponsorSegmentsFromTranscript(
      videoState.transcript,
      videoState.sponsorSegments
    );
    const { buildVideoAnalysisPrompt } = await import('../shared/prompts');
    const { formatTranscriptForPrompt } = await import('../shared/transcript');
    const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
    const prompt = buildVideoAnalysisPrompt(
      videoState.meta,
      formatted.text,
      videoState.youtubeChapters,
      videoState.sponsorSegments.filter((s) => s.category !== 'chapter').length,
      {
        topicsCare: settings.topicsCare,
        topicsIgnore: settings.topicsIgnore,
      }
    );
    await navigator.clipboard.writeText(prompt);
    showBanner('Copied sponsor-free AI prompt to clipboard!', 'success');
  });

  document.getElementById('import-manual-btn')?.addEventListener('click', async () => {
    if (!videoState?.meta) return;
    const rawText = (document.getElementById('manual-paste-input') as HTMLTextAreaElement).value;
    if (!rawText.trim()) {
      showBanner('Paste the AI reply JSON first.', 'error');
      return;
    }
    try {
      const res = await sendMessage<{ entry: KnowledgeEntry }>({
        type: 'PARSE_MANUAL_ANALYSIS',
        rawText,
        meta: videoState.meta,
        transcript: videoState.transcript,
        sponsorSegments: videoState.sponsorSegments,
      });
      videoState.kbEntry = res.entry;
      videoState.aiSponsors = res.entry.aiSponsors;
      document.getElementById('manual-paste-box')?.classList.add('hidden');
      renderWatchingTab();
      await loadKb();
      showBanner(`Imported ${res.entry.chapters.length} chapters into KB!`, 'success');
    } catch (err) {
      showErrorBanner(err, 'Failed to parse reply');
    }
  });

  // Transcript tab
  bindTranscriptRovingFocus();
  document
    .getElementById('hide-sponsors-toggle')
    ?.addEventListener('change', () => renderTranscriptTab());
  document.getElementById('transcript-search')?.addEventListener('input', (e) => {
    transcriptSearch = (e.target as HTMLInputElement).value;
    renderTranscriptTab();
  });
  document.getElementById('copy-transcript-btn')?.addEventListener('click', async () => {
    if (!videoState?.transcript.length) return;
    const stripped = stripSponsorSegmentsFromTranscript(
      videoState.transcript,
      [...videoState.sponsorSegments, ...videoState.aiSponsors]
    );
    const text = stripped.cleanedCues
      .map((c) => `[${formatTimestamp(c.startSec)}] ${c.text}`)
      .join('\n');
    await navigator.clipboard.writeText(text);
    showBanner(`Copied ${stripped.cleanedCues.length} sponsor-free transcript lines!`, 'success');
  });

  document.getElementById('kb-autotag-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const activeEntries = getActiveEntries(kbEntries);
    if (activeEntries.length === 0) return;
    const ok = await confirmAction({
      title: 'Auto-tag the Library?',
      message: `AI will standardize tags across all ${activeEntries.length} videos (merging duplicates and dropping generic or unneeded tags).`,
      confirmLabel: 'Auto-tag',
      danger: false,
    });
    if (!ok) return;
    btn.textContent = '🏷 Tagging…';
    try {
      const res = await runLongJob(
        {
          label: `Auto-tagging ${activeEntries.length} video(s)`,
          trigger: btn,
          timeoutMs: JOB_WAIT_MS.bulk,
        },
        () => sendMessage<{ updated: number; total: number }>({ type: 'KB_AUTO_TAG_ALL' })
      );
      kbTagFilter = 'all';
      await loadKb();
      showBanner(
        `Auto-tagged & cleaned ${res.updated}/${res.total} video(s)!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Auto-tag failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '🏷 Auto-Tags';
    }
  });

  document.getElementById('kb-autocat-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const activeEntries = getActiveEntries(kbEntries);
    const uncatCount = activeEntries.filter((x) => !x.category).length;
    const onlyUncategorized = uncatCount > 0;
    if (
      !onlyUncategorized &&
      !(await confirmAction({
        title: 'Re-categorize every video?',
        message: `All ${activeEntries.length} videos already have categories. AI auto-categorization will run on all of them again.`,
        confirmLabel: 'Re-categorize',
        danger: false,
      }))
    ) {
      return;
    }
    btn.textContent = '✨ Categorizing…';
    const n = onlyUncategorized ? uncatCount : activeEntries.length;
    try {
      const res = await runLongJob(
        { label: `Auto-categorizing ${n} video(s)`, trigger: btn, timeoutMs: JOB_WAIT_MS.bulk },
        () =>
          sendMessage<{ categorized: number; totalCandidates: number }>({
            type: 'KB_AUTO_CATEGORIZE_ALL',
            onlyUncategorized,
          })
      );
      await loadKb();
      showBanner(
        `Auto-categorized ${res.categorized}/${res.totalCandidates} video(s)!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Auto-categorize failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '✨ Auto-Cat';
      renderKbTab();
    }
  });

  // KB tab
  document.getElementById('kb-search-input')?.addEventListener('input', (e) => {
    kbSearch = (e.target as HTMLInputElement).value;
    renderKbTab();
  });

  document.querySelectorAll('#kb-entity-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      kbEntityFilter = (chip as HTMLElement).dataset.entity || 'all';
      document.querySelectorAll('#kb-entity-chips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      renderKbTab();
    });
  });

  document.getElementById('ask-kb-api-btn')?.addEventListener('click', async (e) => {
    const q = (document.getElementById('kb-question-input') as HTMLTextAreaElement).value.trim();
    if (!q) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    const ansBox = document.getElementById('kb-answer-box') as HTMLElement;
    ansBox.classList.remove('hidden', 'is-error');
    ansBox.removeAttribute('title');
    ansBox.textContent = settings.ragEnabled
      ? 'Searching Hybrid RAG index & querying AI...'
      : 'Searching Knowledge Base & querying AI API...';
    try {
      const res = await sendMessage<{ answer: string; entries?: KnowledgeEntry[]; ragUsed?: boolean }>({
        type: 'ASK_KB_API',
        question: q,
        categoryFilter: kbCategoryFilter,
        tagFilter: kbTagFilter,
        entityTypeFilter: kbEntityFilter,
      });
      renderKbAnswer(ansBox, res.answer, res.entries ?? []);
      if (res.ragUsed) {
        showBanner('Answered using Hybrid Semantic RAG (D1 FTS5 + vectors)!', 'success');
      }
    } catch (err) {
      const fe = friendlyError(err, { labels: aiProviderLabels(), fallback: 'Query failed' });
      ansBox.textContent = fe.message;
      ansBox.classList.add('is-error');
      if (fe.raw && fe.raw !== fe.message) ansBox.title = fe.raw;
      if (fe.action) {
        const handler = friendlyActionHandler(fe.action, () => btn.click());
        if (handler) {
          const act = document.createElement('button');
          act.type = 'button';
          act.className = 'btn btn-xs answer-action';
          act.textContent = FRIENDLY_ACTION_LABELS[fe.action];
          act.addEventListener('click', handler);
          ansBox.append(' ', act);
        }
      }
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-ask-sub]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const q = (document.getElementById('kb-question-input') as HTMLTextAreaElement).value.trim();
      if (!q) {
        showBanner('Enter a question for your Knowledge Base first.', 'error');
        return;
      }
      const provider = (btn as HTMLElement).dataset.askSub as SubscriptionProvider;
      try {
        const res = await sendMessage<{ prompt: string; ragUsed?: boolean }>({
          type: 'START_SUBSCRIPTION_BRIDGE',
          provider,
          kind: 'ask_kb',
          question: q,
          categoryFilter: kbCategoryFilter,
          tagFilter: kbTagFilter,
          entityTypeFilter: kbEntityFilter,
        });
        await navigator.clipboard.writeText(res.prompt).catch(() => {});
        showBanner(
          `Opened ${provider} with your ${res.ragUsed ? 'Hybrid Semantic RAG' : 'Knowledge Base'} context! Click "Paste Prompt" → "Capture Reply".`,
          'success'
        );
      } catch (err) {
        showErrorBanner(err, 'Bridge launch failed');
      }
    });
  });

  document.getElementById('git-push-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    showBanner('Pushing Knowledge Base JSON & Markdown to GitHub...', 'info');
    try {
      const res = await sendMessage<{
        pushedFiles: number;
        skippedFiles: number;
        deltaSkippedVideos?: number;
        videoCount: number;
      }>({ type: 'GITHUB_PUSH_ALL' });
      const deltaMsg = res.deltaSkippedVideos ? `, ${res.deltaSkippedVideos} delta-skipped` : '';
      showBanner(
        `Synced ${res.videoCount} video(s) to GitHub (${res.pushedFiles} updated${deltaMsg}).`,
        'success'
      );
      void refreshGithubSyncPill();
    } catch (err) {
      showErrorBanner(err, 'GitHub push failed');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('git-sync-pill')?.addEventListener('click', () => {
    (document.getElementById('git-push-btn') as HTMLButtonElement | null)?.click();
  });

  // Semantic RAG Settings
  document.getElementById('toggle-rag-key-btn')?.addEventListener('click', (e) => {
    const input = document.getElementById('set-rag-key') as HTMLInputElement | null;
    const btn = e.currentTarget as HTMLButtonElement;
    if (!input) return;
    const revealing = input.type === 'password';
    input.type = revealing ? 'text' : 'password';
    btn.textContent = revealing ? 'Hide' : 'Show';
  });

  document.getElementById('deploy-cf-rag-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    const href = (e.currentTarget as HTMLAnchorElement).href;
    if (/^https:\/\//.test(href)) void chrome.tabs.create({ url: href });
  });

  document.getElementById('save-rag-settings-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm();
    if (partial.ragEndpointUrl) {
      const statusEl = document.getElementById('rag-status-msg');
      const showRagError = (msg: string) => {
        showBanner(msg, 'error');
        if (statusEl) {
          statusEl.classList.remove('hidden');
          statusEl.textContent = msg;
          statusEl.style.color = '#fca5a5';
        }
      };
      if (!originPatternForUrl(partial.ragEndpointUrl)) {
        showRagError('RAG Endpoint URL must be https:// (http only for localhost / 127.0.0.1).');
        return;
      }
      // S-8: request the exact origin from this click (user gesture) before saving.
      if (!(await ensureCustomHostPermission(partial.ragEndpointUrl))) {
        showRagError(
          'Chrome access to that RAG server was not granted, so settings were not saved. Click Save again and choose Allow.'
        );
        return;
      }
      statusEl?.classList.add('hidden');
    }
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const saved = await saveSettingsForm(partial, keepSecrets);
    renderSettingsTab();
    void refreshPermissionBanner();
    showBanner(settingsSavedMessage('Cloudflare Sync & RAG settings saved!', saved.clearedSecrets), 'success');
  });

  const runCloudPush = async (btn: HTMLButtonElement) => {
    try {
      const res = await runLongJob(
        { label: 'Pushing to Cloudflare and indexing', trigger: btn, timeoutMs: JOB_WAIT_MS.bulk },
        () =>
          sendMessage<{
            syncedCount: number;
            skippedCount: number;
            indexedCount: number;
            githubBackupQueued: boolean;
          }>({ type: 'CLOUD_SYNC_PUSH' })
      );
      const ghNote = res.githubBackupQueued ? ' + GitHub backup queued' : '';
      showBanner(
        `Cloud Sync done: ${res.syncedCount} synced, ${res.skippedCount} unchanged, ${res.indexedCount} RAG-indexed${ghNote}!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Cloud Sync push failed', { retry: () => void runCloudPush(btn) });
    }
  };

  const runCloudPull = async (btn: HTMLButtonElement) => {
    btn.disabled = true;
    showBanner('Pulling Library & Profile from Cloudflare D1...', 'info');
    try {
      const res = await sendMessage<{ saved: number; totalRemote: number }>({
        type: 'CLOUD_SYNC_PULL',
      });
      const settingsRes = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
      settings = settingsRes.settings;
      renderSettingsTab();
      await loadKb();
      showBanner(
        `Pulled ${res.saved} new/updated video(s) from Cloudflare D1 (${res.totalRemote} total).`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Cloud Sync pull failed');
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById('cf-sync-push-btn')?.addEventListener('click', (e) => {
    void runCloudPush(e.currentTarget as HTMLButtonElement);
  });
  document.getElementById('cf-sync-push-settings-btn')?.addEventListener('click', (e) => {
    void runCloudPush(e.currentTarget as HTMLButtonElement);
  });
  document.getElementById('cf-sync-pull-btn')?.addEventListener('click', (e) => {
    void runCloudPull(e.currentTarget as HTMLButtonElement);
  });
  document.getElementById('cf-sync-pull-settings-btn')?.addEventListener('click', (e) => {
    void runCloudPull(e.currentTarget as HTMLButtonElement);
  });

  document.getElementById('rag-test-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const statusEl = document.getElementById('rag-status-msg');
    const setRagStatus = (msg: string, kind: 'info' | 'success' | 'error') => {
      showBanner(msg, kind);
      if (statusEl) {
        statusEl.classList.remove('hidden');
        statusEl.textContent = msg;
        statusEl.style.color =
          kind === 'error' ? '#fca5a5' : kind === 'success' ? '#6ee7b7' : 'var(--muted)';
      }
    };
    btn.disabled = true;
    const partial = collectSettingsFromForm();
    if (!partial.ragEndpointUrl) {
      setRagStatus('Enter your Cloudflare Worker URL first.', 'error');
      btn.disabled = false;
      return;
    }
    setRagStatus('Testing Cloudflare Worker (/health)...', 'info');
    try {
      if (!(await ensureCustomHostPermission(partial.ragEndpointUrl))) {
        setRagStatus(
          'Chrome access to that server was not granted (or the URL is not https / localhost).',
          'error'
        );
        return;
      }
      void refreshPermissionBanner();
      const res = await sendMessage<{
        health: {
          backend: string;
          embeddingModel: string;
          dims: number;
          chunkCount: number;
          syncedVideos?: number;
        };
      }>({
        type: 'RAG_TEST_CONNECTION',
        endpointUrl: partial.ragEndpointUrl,
        apiKey: partial.ragApiKey,
        cfAccessClientId: partial.ragCfAccessClientId,
        cfAccessClientSecret: partial.ragCfAccessClientSecret,
      });
      const h = res.health;
      setRagStatus(
        `Connected! ${h.backend} · ${h.syncedVideos ?? 0} videos · ${h.chunkCount} chunks (${h.dims}d)`,
        'success'
      );
    } catch (err) {
      setRagStatus(err instanceof Error ? err.message : 'RAG connection failed', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('rag-index-all-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    try {
      const res = await runLongJob(
        { label: 'Indexing the Library for search', trigger: btn, timeoutMs: JOB_WAIT_MS.bulk },
        () =>
          sendMessage<{
            indexed: number;
            skipped: number;
            totalChunks: number;
            totalVideos: number;
          }>({ type: 'RAG_INDEX_ALL' })
      );
      showBanner(
        `Indexed ${res.indexed}/${res.totalVideos} video(s) (${res.skipped} unchanged, ${res.totalChunks} chunks)!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'RAG indexing failed', { retry: () => btn.click() });
    }
  });

  document.getElementById('git-fetch-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    showBanner('Fetching Knowledge Base from GitHub...', 'info');
    try {
      const res = await sendMessage<{ fetchedCount: number; totalRemote: number }>({
        type: 'GITHUB_FETCH_ALL',
      });
      const settingsRes = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_GET',
      });
      settings = settingsRes.settings;
      renderSettingsTab();
      await loadKb();
      showBanner(
        `Fetched ${res.fetchedCount} new/updated video(s) from GitHub (${res.totalRemote} total remote).`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'GitHub fetch failed');
    } finally {
      btn.disabled = false;
    }
  });

  const openConfiguredGithubRepo = () => {
    const formRepo = (document.getElementById('set-gh-repo') as HTMLInputElement | null)?.value.trim();
    const formBranch = (
      document.getElementById('set-gh-branch') as HTMLInputElement | null
    )?.value.trim();
    const formFolder = (
      document.getElementById('set-gh-folder') as HTMLInputElement | null
    )?.value.trim();

    const repoInput = formRepo || settings.githubRepo;
    if (!repoInput.trim()) {
      showBanner('Set your GitHub repo in Settings → GitHub Knowledge Base Sync first.', 'error');
      return;
    }

    try {
      const { owner, repo } = parseGithubRepo(repoInput);
      const branch = formBranch || settings.githubBranch || 'main';
      const folder = (formFolder || settings.githubFolder || 'knowledge-base').replace(
        /^\/+|\/+$/g,
        ''
      );
      const url = folder
        ? `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}/${folder}`
        : `https://github.com/${owner}/${repo}`;
      void chrome.tabs.create({ url });
    } catch (err) {
      showErrorBanner(err, 'Invalid GitHub repository');
    }
  };

  document.getElementById('git-open-btn')?.addEventListener('click', openConfiguredGithubRepo);
  document.getElementById('open-gh-repo-btn')?.addEventListener('click', openConfiguredGithubRepo);

  document.getElementById('export-all-md-btn')?.addEventListener('click', () => {
    const active = getActiveEntries(kbEntries);
    if (active.length === 0) return;
    downloadTextFile('chaptermind-knowledge-base.md', exportAllToMarkdown(active), 'text/markdown');
  });

  document.getElementById('export-all-json-btn')?.addEventListener('click', () => {
    const active = getActiveEntries(kbEntries);
    if (active.length === 0) return;
    downloadTextFile(
      'chaptermind-knowledge-base.json',
      JSON.stringify(active, null, 2),
      'application/json'
    );
  });

  document.getElementById('kb-trash-tab-btn')?.addEventListener('click', () => {
    kbViewingTrash = !kbViewingTrash;
    renderKbTab();
  });

  document.getElementById('kb-empty-trash-btn')?.addEventListener('click', async () => {
    const count = getTrashedEntries(kbEntries).length;
    if (count === 0) {
      showBanner('Recycle Bin is already empty.', 'info');
      return;
    }
    // U-3: confirm with a count before deleting everything in the bin.
    const ok = await confirmAction({
      title: 'Empty Recycle Bin?',
      message: `${count} item${count === 1 ? '' : 's'} will be deleted permanently. This cannot be undone.`,
      confirmLabel: `Delete ${count}`,
    });
    if (!ok) return;
    const res = await sendMessage<{ ok: boolean; deletedCount: number }>({ type: 'KB_EMPTY_TRASH' });
    await loadKb();
    showBanner(`Permanently deleted ${res.deletedCount} trashed item(s).`, 'info');
  });

  document.getElementById('import-json-input')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as KnowledgeEntry[];
      if (!Array.isArray(parsed)) throw new Error('Expected JSON array of KnowledgeEntry items.');
      await sendMessage({ type: 'KB_IMPORT_BULK', entries: parsed });
      await loadKb();
      showBanner(`Imported ${parsed.length} Knowledge Base entries!`, 'success');
    } catch (err) {
      showErrorBanner(err, 'JSON import failed');
    }
  });

  // Bulk categorize controls in Library
  document.getElementById('kb-bulk-toggle-btn')?.addEventListener('click', () => {
    kbBulkMode = !kbBulkMode;
    if (!kbBulkMode) selectedKbIds.clear();
    renderKbTab();
  });

  document.getElementById('kb-bulk-all-btn')?.addEventListener('click', () => {
    const allSelected =
      lastVisibleKbIds.length > 0 && lastVisibleKbIds.every((id) => selectedKbIds.has(id));
    if (allSelected) {
      lastVisibleKbIds.forEach((id) => selectedKbIds.delete(id));
    } else {
      lastVisibleKbIds.forEach((id) => selectedKbIds.add(id));
    }
    renderKbTab();
  });

  document.getElementById('kb-bulk-apply-btn')?.addEventListener('click', async () => {
    if (selectedKbIds.size === 0) {
      showBanner('Select at least one video first.', 'error');
      return;
    }
    const sel = document.getElementById('kb-bulk-cat-select') as HTMLSelectElement | null;
    const cat = sel?.value ?? '';
    const ids = Array.from(selectedKbIds);
    const res = await sendMessage<{ updatedCount: number }>({
      type: 'KB_BULK_SET_CATEGORY',
      videoIds: ids,
      category: cat,
    });
    selectedKbIds.clear();
    kbBulkMode = false;
    await loadKb();
    showBanner(
      `Categorized ${res.updatedCount} video(s) as "${cat || 'Uncategorized'}".`,
      'success'
    );
  });

  // Settings tab — AI engine
  document.querySelectorAll<HTMLElement>('.provider-card').forEach((card) => {
    card.addEventListener('click', () => {
      switchFormProvider(card.dataset.provider as AiProviderId);
    });
  });

  document.getElementById('set-api-provider')?.addEventListener('change', (e) => {
    switchFormProvider((e.target as HTMLSelectElement).value as AiProviderId);
  });

  document.getElementById('set-api-key')?.addEventListener('input', () => updateKeyHint());
  document.getElementById('set-api-key')?.addEventListener('change', () => {
    if (formProvider === 'openrouter') void loadOpenRouterStatus(true);
  });

  document.getElementById('toggle-api-key-btn')?.addEventListener('click', (e) => {
    const input = document.getElementById('set-api-key') as HTMLInputElement;
    const btn = e.currentTarget as HTMLButtonElement;
    const revealing = input.type === 'password';
    input.type = revealing ? 'text' : 'password';
    btn.textContent = revealing ? 'Hide' : 'Show';
  });

  document.getElementById('get-key-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    const href = (e.currentTarget as HTMLAnchorElement).href;
    if (/^https:\/\//.test(href)) void chrome.tabs.create({ url: href });
  });

  document.getElementById('set-or-autofree')?.addEventListener('change', (e) => {
    const on = (e.currentTarget as HTMLInputElement).checked;
    if (!on) {
      const modelInput = document.getElementById('set-api-model') as HTMLInputElement;
      if (!modelInput.value.includes('/')) modelInput.value = OPENROUTER_FREE_ROUTER;
    }
    renderModelsList();
  });
  document.getElementById('set-or-freeonly')?.addEventListener('change', () => {
    syncOpenRouterModelField();
    renderModelsList();
  });

  document.getElementById('set-api-model')?.addEventListener('input', () => {
    if (formProvider === 'openrouter') {
      const auto = document.getElementById('set-or-autofree') as HTMLInputElement | null;
      if (auto?.checked) auto.checked = false;
      renderModelsList();
    }
  });

  document.getElementById('or-oauth-connect-btn')?.addEventListener('click', () => {
    void connectOpenRouterOAuth();
  });
  document.getElementById('setup-oauth-btn')?.addEventListener('click', () => {
    void connectOpenRouterOAuth();
  });
  document.getElementById('setup-own-key-btn')?.addEventListener('click', () => {
    openAiEngineSettings();
  });
  document.getElementById('setup-dismiss-btn')?.addEventListener('click', () => {
    void dismissSetupCard();
  });


  document.getElementById('or-oauth-disconnect-btn')?.addEventListener('click', async () => {
    // U-3: removing the stored key is not reversible from the panel.
    const ok = await confirmAction({
      title: 'Disconnect OpenRouter?',
      message:
        'The stored OpenRouter key will be removed from this browser. You will need to reconnect or paste a key again to use the API.',
      confirmLabel: 'Disconnect',
    });
    if (!ok) return;
    try {
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { apiProvider: 'openrouter', apiKey: '' },
      });
      settings = res.settings;
      delete keyDrafts.openrouter;
      (document.getElementById('set-api-key') as HTMLInputElement).value = '';
      updateKeyHint();
      await loadOpenRouterStatus(true);
      showBanner('Disconnected OpenRouter key from this browser.', 'info');
    } catch (err) {
      showErrorBanner(err, 'Disconnect failed');
    }
  });

  document.getElementById('or-refresh-models-btn')?.addEventListener('click', () => {
    void loadOpenRouterModels(true);
    void loadOpenRouterStatus(true);
  });

  document.getElementById('engine-chip')?.addEventListener('click', () => {
    openAiEngineSettings();
  });

  document.getElementById('save-settings-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm();
    setInlineMsg('ai-settings-msg', null);
    if (partial.apiProvider === 'custom' && partial.customBaseUrl) {
      if (!originPatternForUrl(partial.customBaseUrl)) {
        const msg = 'Custom Base URL must be a valid https:// URL (http only for localhost / 127.0.0.1).';
        setInlineMsg('ai-settings-msg', msg);
        showBanner(msg, 'error');
        return;
      }
      // S-8: localhost is no longer a required permission; ask for the exact host on this click.
      if (!(await ensureCustomHostPermission(partial.customBaseUrl))) {
        const msg =
          'Chrome access to that server was not granted, so settings were not saved. Click Save again and choose Allow.';
        setInlineMsg('ai-settings-msg', msg);
        showBanner(msg, 'error');
        return;
      }
    }
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const saved = await saveSettingsForm(partial, keepSecrets);
    for (const k of Object.keys(keyDrafts)) delete keyDrafts[k as AiProviderId];
    renderEngineChip();
    if (settings.apiProvider === 'openrouter') void loadOpenRouterStatus(true);
    void refreshPermissionBanner();
    showBanner(settingsSavedMessage('Settings saved!', saved.clearedSecrets), 'success');
  });

  // S-7: exports leave secrets out unless the user explicitly asks for them.
  document.getElementById('export-settings-safe-btn')?.addEventListener('click', async () => {
    const payload = await exportSettingsPayload(false);
    downloadTextFile('chaptermind-settings.json', JSON.stringify(payload, null, 2), 'application/json');
    showBanner('Exported settings without API keys, tokens or RAG secrets.', 'success');
  });

  document.getElementById('export-settings-secrets-btn')?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: 'Export with secrets?',
      message:
        'The file will contain your AI API keys, GitHub token and RAG / Cloudflare Access secrets in plain text. Anyone who gets the file can use them. Store it somewhere private.',
      confirmLabel: 'Export with secrets',
    });
    if (!ok) return;
    const payload = await exportSettingsPayload(true);
    downloadTextFile(
      'chaptermind-settings-with-secrets.json',
      JSON.stringify(payload, null, 2),
      'application/json'
    );
    showBanner('Exported settings including secrets. Keep this file private.', 'info');
  });

  // S-3: show which servers the file sets, apply secrets only on an explicit opt-in.
  document.getElementById('import-settings-json-input')?.addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = parseImportedSettingsJson(text);
      const preview = describeSettingsImport(settings, imported);
      if (preview.applyCount === 0 && (preview.secretKeys.length === 0 || !preview.secretsAllowed)) {
        showBanner(
          preview.secretKeys.length > 0
            ? 'Nothing imported: the file only holds secrets, and it also changes a server, so they were not applied.'
            : 'Nothing to import in that file.',
          'info'
        );
        return;
      }
      const details = [...preview.endpointLines];
      for (const c of preview.clearedSecrets) details.push(`Stored ${c} will be cleared (its server changes).`);
      if (preview.secretKeys.length > 0 && !preview.secretsAllowed) {
        details.push(
          `The file also holds ${preview.secretKeys.length} secret(s); they are not applied because it changes a server. Add them in Settings after checking it.`
        );
      }
      const secretWord = preview.secretKeys.length === 1 ? 'secret' : 'secrets';
      const res = await confirmDialog({
        title: 'Import settings?',
        message: preview.endpointChanged
          ? `This file changes where ChapterMind sends data. Check the servers below before importing ${preview.applyCount} setting(s).`
          : `${preview.applyCount} setting(s) will be applied.${details.length ? ' Servers in the file:' : ''}`,
        confirmLabel: 'Import',
        danger: preview.endpointChanged,
        details,
        checkbox:
          preview.secretKeys.length > 0 && preview.secretsAllowed
            ? {
                label: `Also apply the ${preview.secretKeys.length} ${secretWord} in this file (API keys / tokens)`,
              }
            : undefined,
      });
      if (!res.confirmed) return;
      const applySecrets = res.checked && preview.secretsAllowed;
      // The service worker applies the same policy (shared/settings-security.ts) and is the
      // authority; the panel preview above only describes it.
      const saved = await sendMessage<{
        settings: ExtensionSettings;
        applied?: string[];
        droppedSecrets?: string[];
        clearedSecrets?: string[];
      }>({
        type: 'SETTINGS_IMPORT',
        settings: imported,
        allowSecrets: applySecrets,
        confirmEndpointChanges: true,
      });
      settings = saved.settings;
      renderSettingsTab();
      void refreshPermissionBanner();
      const appliedCount =
        saved.applied?.length ?? Object.keys(settingsImportPatch(settings, imported, { applySecrets })).length;
      const secretNote =
        preview.secretKeys.length === 0 ? '' : applySecrets ? ' including secrets' : ', secrets not applied';
      showBanner(settingsSavedMessage(`Imported ${appliedCount} setting(s)${secretNote}.`, saved.clearedSecrets), 'success');
    } catch (err) {
      showErrorBanner(err, 'Settings JSON import failed');
    } finally {
      input.value = '';
    }
  });

  document.getElementById('queue-clear-done-btn')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void sendMessage<{ jobs: QueueJob[] }>({ type: 'QUEUE_CLEAR_DONE' }).then((res) => {
      queueJobs = res.jobs ?? [];
      renderQueueCard();
    });
  });

  document.getElementById('logs-copy-btn')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activityLogs.length === 0) {
      showBanner('No activity logs to copy yet.', 'info');
      return;
    }
    await navigator.clipboard.writeText(formatActivityLogsText(activityLogs));
    showBanner(`Copied ${activityLogs.length} log entries to clipboard!`, 'success');
  });

  document.getElementById('logs-clear-btn')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activityLogs.length === 0) return;
    // U-3: confirm before discarding the activity history.
    const n = activityLogs.length;
    const ok = await confirmAction({
      title: 'Clear activity logs?',
      message: `${n} log ${n === 1 ? 'entry' : 'entries'} will be deleted. Use Copy first if you need them.`,
      confirmLabel: 'Clear logs',
    });
    if (!ok) return;
    await sendMessage({ type: 'LOGS_CLEAR' });
    activityLogs = [];
    renderLogsDrawer();
  });

  document.getElementById('queue-open-tabs-btn')?.addEventListener('click', async () => {
    try {
      const res = await sendMessage<{
        ok: boolean;
        queuedCount: number;
        skippedSavedCount: number;
        jobs: QueueJob[];
      }>({ type: 'QUEUE_ADD_OPEN_TABS', onlyUnsaved: true });
      queueJobs = res.jobs ?? [];
      renderQueueCard();
      renderOpenTabsBar();
      if (res.queuedCount > 0) {
        showBanner(
          `Queued ${res.queuedCount} open YouTube video${res.queuedCount > 1 ? 's' : ''} in Library → Headless Queue!`,
          'success'
        );
      } else {
        showBanner(
          `All ${res.skippedSavedCount} open YouTube videos are already in your Library.`,
          'info'
        );
      }
    } catch (err) {
      showErrorBanner(err, 'Could not queue open tabs');
    }
  });

  document.getElementById('queue-add-btn')?.addEventListener('click', async () => {
    const input = document.getElementById('queue-url-input') as HTMLInputElement | null;
    const raw = input?.value.trim() ?? '';
    if (!raw) return;
    const ids = extractAllYouTubeVideoIds(raw);
    if (ids.length === 0) {
      showBanner('Could not recognize a valid YouTube URL or 11-char video ID.', 'error');
      return;
    }

    if (ids.length === 1) {
      const res = await sendMessage<{ ok: boolean; jobs: QueueJob[] }>({
        type: 'QUEUE_ADD',
        urlOrId: ids[0]!,
      });
      if (!res.ok) {
        showBanner('Could not recognize a valid YouTube URL or 11-char video ID.', 'error');
        return;
      }
      queueJobs = res.jobs ?? [];
      showBanner('Queued video for headless background analysis!', 'success');
    } else {
      const res = await sendMessage<{ ok: boolean; addedCount: number; jobs: QueueJob[] }>({
        type: 'QUEUE_ADD_BATCH',
        items: ids.map((id) => ({ urlOrId: id })),
      });
      queueJobs = res.jobs ?? [];
      showBanner(`Queued ${res.addedCount} videos for headless analysis!`, 'success');
    }

    if (input) input.value = '';
    renderQueueCard();
    renderOpenTabsBar();
  });

  document.getElementById('queue-url-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('queue-add-btn')?.click();
    }
  });

  document.getElementById('save-gh-settings-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm();
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const saved = await saveSettingsForm(partial, keepSecrets);
    showBanner(settingsSavedMessage('GitHub Sync settings saved!', saved.clearedSecrets), 'success');
  });

  document.getElementById('toggle-gh-token-btn')?.addEventListener('click', (e) => {
    const input = document.getElementById('set-gh-token') as HTMLInputElement | null;
    const btn = e.currentTarget as HTMLButtonElement;
    if (!input) return;
    const revealing = input.type === 'password';
    input.type = revealing ? 'text' : 'password';
    btn.textContent = revealing ? 'Hide' : 'Show';
  });

  document.getElementById('test-gh-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm();
    // Ask before the test: a token the viewer clears is not tried against the new repository.
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const candidate = {
      ...settings,
      ...applyOriginSecretPolicy(settings, partial, secretSaveFlags(keepSecrets)).patch,
    };
    showBanner('Testing GitHub repository access...', 'info');
    try {
      const res = await sendMessage<{
        info: { fullName: string; isPrivate: boolean; canPush: boolean; defaultBranch: string };
      }>({
        type: 'GITHUB_TEST_CONNECTION',
        settings: candidate,
      });
      const saved = await saveSettingsForm(partial, keepSecrets);
      const access = res.info.canPush ? 'Read & Write' : 'Read-only';
      showBanner(
        settingsSavedMessage(
          `Connected & saved! ${res.info.fullName} (${res.info.isPrivate ? 'Private' : 'Public'}, ${access})`,
          saved.clearedSecrets
        ),
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'GitHub test failed');
    }
  });

  document.getElementById('test-api-btn')?.addEventListener('click', async () => {
    const candidate = { ...settings, ...collectSettingsFromForm() };
    const btn = document.getElementById('test-api-btn') as HTMLButtonElement;
    // S-8: a local/custom server needs its optional host permission (requested on this click).
    if (candidate.apiProvider === 'custom' && candidate.customBaseUrl?.trim()) {
      if (!(await ensureCustomHostPermission(candidate.customBaseUrl))) {
        const msg = 'Chrome access to that server was not granted (or the URL is not https / localhost).';
        setInlineMsg('ai-settings-msg', msg);
        showBanner(msg, 'error');
        return;
      }
    }
    btn.disabled = true;
    showBanner(`Testing ${PROVIDER_META[candidate.apiProvider].label} connection...`, 'info');
    try {
      const res = await sendMessage<{ reply: string; model?: string }>({
        type: 'TEST_API_CONNECTION',
        settings: candidate,
      });
      showBanner(
        `Connected! ${res.model ? `${res.model.replace(/^[a-z]+:/, '')} replied` : 'Reply'}: "${res.reply}"`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'API test failed', { retry: () => btn.click() });
    } finally {
      btn.disabled = false;
      if (candidate.apiProvider === 'openrouter') void loadOpenRouterStatus(false);
    }
  });
}

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, sender) => {
  if (msg.type === 'VIDEO_STATE_CHANGED') {
    if (sender.tab?.url?.includes('cm_headless=1')) {
      return;
    }
    if (sender.tab?.id) {
      tabStateByTabId.set(sender.tab.id, msg.state);
      // Never let an inactive background YouTube tab overwrite the currently inspected video
      if (!sender.tab.active && sender.tab.id !== activeTabId) {
        renderOpenTabsBar();
        return;
      }
      if (sender.tab.active) {
        activeTabId = sender.tab.id;
      }
    }
    videoState = msg.state;
    const nextSig = getWatchingRenderSignature();
    if (nextSig === lastWatchingRenderSig) {
      updateWatchingPlaybackOnly();
    } else {
      renderWatchingTab();
      renderTranscriptTab();
    }
    renderOpenTabsBar();
  } else if (sender.tab) {
    // Everything below is a broadcast from the service worker; content scripts may not send it (S-11).
    return;
  } else if (msg.type === 'PROTECTED_SPANS_UPDATED') {
    if (videoState?.meta?.videoId === msg.videoId && Array.isArray(msg.spans)) {
      videoState.protectedSpans = msg.spans;
      syncPlanWithPins();
      renderWatchingTab();
    }
  } else if (msg.type === 'SETTINGS_UPDATED') {
    settings = msg.settings;
    renderWatchingTab();
    renderTranscriptTab();
    renderSettingsInterestChips();
    void refreshPermissionBanner();
  } else if (msg.type === 'ANALYSIS_COMPLETED') {
    for (const [tid, st] of tabStateByTabId.entries()) {
      if (st.meta?.videoId === msg.entry.videoId) {
        tabStateByTabId.set(tid, {
          ...st,
          kbEntry: msg.entry,
          aiSponsors: msg.entry.aiSponsors,
        });
      }
    }
    if (videoState?.meta?.videoId === msg.entry.videoId) {
      videoState.kbEntry = msg.entry;
      videoState.aiSponsors = msg.entry.aiSponsors;
      renderWatchingTab();
    }
    void loadKb();
  } else if (msg.type === 'BRIDGE_ANALYSIS_READY') {
    for (const [tid, st] of tabStateByTabId.entries()) {
      if (st.meta?.videoId === msg.entry.videoId) {
        tabStateByTabId.set(tid, {
          ...st,
          kbEntry: msg.entry,
          aiSponsors: msg.entry.aiSponsors,
        });
      }
    }
    if (videoState?.meta?.videoId === msg.entry.videoId) {
      videoState.kbEntry = msg.entry;
      videoState.aiSponsors = msg.entry.aiSponsors;
      renderWatchingTab();
    }
    void loadKb();
    showBanner(
      `Captured ${msg.entry.chapters.length} chapters from AI subscription & saved to KB!`,
      'success'
    );
  } else if (msg.type === 'OPENROUTER_USAGE_UPDATED') {
    void loadOpenRouterStatus(false);
  } else if (msg.type === 'BRIDGE_KB_ANSWER_READY') {
    const ansBox = document.getElementById('kb-answer-box');
    if (ansBox) {
      renderKbAnswer(ansBox, msg.answer, msg.entries ?? []);
    }
    showBanner('Captured answer from your AI subscription!', 'success');
  } else if (msg.type === 'QUEUE_UPDATED') {
    queueJobs = msg.jobs;
    renderQueueCard();
    renderOpenTabsBar();
    updateAnalyzeButtonState();
    if (queueJobs.some((j) => j.status === 'done')) {
      void loadKb();
    }
  } else if (msg.type === 'LOGS_UPDATED') {
    activityLogs = msg.logs;
    renderLogsDrawer();
  }
});

let queueJobs: QueueJob[] = [];
let queueElapsedTimer: number | null = null;

function formatActiveQueueText(status: QueueJob['status'], sinceMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  const suffix = sec >= 1 ? ` ${sec}s` : '';
  if (status === 'queued') return `Queued${suffix}`;
  if (status === 'fetching_transcript') return `Extracting captions…${suffix}`;
  if (status === 'analyzing') return `Analyzing AI…${suffix}`;
  return '';
}

function formatQueueStatusLabel(job: QueueJob): { label: string; cls: string; activeSince?: number } {
  const since = job.updatedAt || job.addedAt || Date.now();
  if (job.status === 'queued' || job.status === 'fetching_transcript' || job.status === 'analyzing') {
    return { label: formatActiveQueueText(job.status, since), cls: 'is-running', activeSince: since };
  }
  if (job.status === 'done') {
    const ch = job.chapterCount ?? 0;
    const ent = job.entityCount ?? 0;
    return { label: `✓ ${ch} ch · ${ent} ent`, cls: 'is-done' };
  }
  return { label: 'Failed', cls: 'is-error' };
}

function syncQueueElapsedTimer() {
  const hasRunning = queueJobs.some(
    (j) => j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing'
  );
  if (hasRunning && queueElapsedTimer === null) {
    queueElapsedTimer = window.setInterval(() => {
      document.querySelectorAll<HTMLElement>('.queue-badge[data-queue-since]').forEach((el) => {
        const st = el.dataset.queueStatus as QueueJob['status'] | undefined;
        const since = Number(el.dataset.queueSince);
        if (st && Number.isFinite(since)) {
          el.textContent = formatActiveQueueText(st, since);
        }
      });
    }, 1000);
  } else if (!hasRunning && queueElapsedTimer !== null) {
    window.clearInterval(queueElapsedTimer);
    queueElapsedTimer = null;
  }
}

function renderQueueCard() {
  const card = document.getElementById('queue-card') as HTMLDetailsElement | null;
  const badge = document.getElementById('queue-summary-badge');
  const list = document.getElementById('queue-list');
  if (!card || !badge || !list) return;

  if (queueJobs.length === 0) {
    card.classList.add('hidden');
    badge.textContent = '0';
    list.innerHTML = '';
    syncQueueElapsedTimer();
    return;
  }

  card.classList.remove('hidden');
  const activeCount = queueJobs.filter(
    (j) => j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing'
  ).length;
  if (activeCount > 0) {
    card.open = true;
  }
  badge.textContent = activeCount > 0 ? `${activeCount} active` : `${queueJobs.length}`;

  list.innerHTML = '';
  for (const job of queueJobs) {
    const item = document.createElement('div');
    item.className = 'queue-item';

    const head = document.createElement('div');
    head.className = 'queue-item-head';

    const title = document.createElement('span');
    title.className = 'queue-item-title';
    title.textContent = job.title || job.videoId;
    title.title = job.title || job.videoId;

    const headActions = document.createElement('div');
    headActions.className = 'kb-row-actions';

    if (job.status === 'fetching_transcript' || job.status === 'analyzing') {
      const forceRetryBtn = document.createElement('button');
      forceRetryBtn.type = 'button';
      forceRetryBtn.className = 'btn btn-ghost btn-xs';
      forceRetryBtn.textContent = '↻';
      forceRetryBtn.title = 'Cancel stuck attempt & retry now';
      forceRetryBtn.setAttribute('aria-label', `Retry ${job.title || job.videoId} now`);
      forceRetryBtn.addEventListener('click', async () => {
        await sendMessage({ type: 'QUEUE_REMOVE', videoId: job.videoId });
        const res = await sendMessage<{ jobs: QueueJob[] }>({
          type: 'QUEUE_ADD',
          urlOrId: job.videoId,
          title: job.title,
          channelName: job.channelName,
        });
        queueJobs = res.jobs ?? [];
        renderQueueCard();
      });
      headActions.appendChild(forceRetryBtn);
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'btn btn-ghost btn-xs';
    rmBtn.textContent = '✕';
    rmBtn.title = 'Remove / cancel from queue';
    rmBtn.setAttribute('aria-label', `Remove ${job.title || job.videoId} from queue`);
    rmBtn.addEventListener('click', () => {
      void sendMessage<{ jobs: QueueJob[] }>({
        type: 'QUEUE_REMOVE',
        videoId: job.videoId,
      }).then((res) => {
        queueJobs = res.jobs ?? [];
        renderQueueCard();
      });
    });

    headActions.appendChild(rmBtn);
    head.append(title, headActions);

    const meta = document.createElement('div');
    meta.className = 'queue-item-meta';

    const statusInfo = formatQueueStatusLabel(job);
    const pill = document.createElement('span');
    pill.className = `queue-badge ${statusInfo.cls}`;
    pill.textContent = statusInfo.label;
    if (statusInfo.activeSince) {
      pill.dataset.queueStatus = job.status;
      pill.dataset.queueSince = String(statusInfo.activeSince);
    }
    if (job.error) pill.title = job.error;

    const actions = document.createElement('span');
    if (job.status === 'error') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-ghost btn-xs';
      retryBtn.textContent = 'Retry';
      retryBtn.addEventListener('click', () => {
        void sendMessage<{ jobs: QueueJob[] }>({
          type: 'QUEUE_ADD',
          urlOrId: job.videoId,
          title: job.title,
          channelName: job.channelName,
        }).then((res) => {
          queueJobs = res.jobs ?? [];
          renderQueueCard();
        });
      });
      actions.appendChild(retryBtn);
    } else if (job.status === 'done') {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-ghost btn-xs';
      openBtn.textContent = 'Open ↗';
      openBtn.addEventListener('click', () => {
        void chrome.tabs.create({ url: job.url, active: true });
      });
      actions.appendChild(openBtn);
    } else if (job.channelName) {
      actions.textContent = job.channelName;
    }

    meta.append(pill, actions);
    item.append(head, meta);
    if (job.error) {
      const errEl = document.createElement('div');
      errEl.className = 'muted-small';
      errEl.textContent = job.error;
      item.appendChild(errEl);
    }
    list.appendChild(item);
  }
  syncQueueElapsedTimer();
}

async function loadQueue() {
  try {
    const res = await sendMessage<{ jobs?: QueueJob[] }>({ type: 'QUEUE_LIST' });
    queueJobs = res.jobs ?? [];
    renderQueueCard();
  } catch {
    // ignore
  }
}

let activityLogs: ActivityLogEntry[] = [];

function renderLogsDrawer() {
  const badge = document.getElementById('logs-count-badge');
  const list = document.getElementById('logs-list');
  if (!badge || !list) return;

  badge.textContent = String(activityLogs.length);
  list.innerHTML = '';

  if (activityLogs.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent = 'No activity yet. Analyze or queue a video to see timing and debug logs.';
    list.appendChild(p);
    return;
  }

  for (const entry of activityLogs) {
    const row = document.createElement('div');
    row.className = `log-row is-${entry.level}`;

    const timeEl = document.createElement('span');
    timeEl.className = 'log-time';
    timeEl.textContent = formatLogTimestamp(entry.ts);

    const scopeEl = document.createElement('span');
    scopeEl.className = 'log-scope';
    scopeEl.textContent = `[${entry.scope}]`;

    const msgEl = document.createElement('span');
    msgEl.className = 'log-msg';
    msgEl.textContent = entry.videoId ? `${entry.message} (${entry.videoId})` : entry.message;

    row.append(timeEl, scopeEl, msgEl);
    list.appendChild(row);
  }
}

async function loadLogs() {
  try {
    const res = await sendMessage<{ logs?: ActivityLogEntry[] }>({ type: 'LOGS_GET' });
    activityLogs = res.logs ?? [];
    renderLogsDrawer();
  } catch {
    // ignore
  }
}

chrome.tabs.onActivated.addListener(() => void syncActiveYouTubeTab());
chrome.windows?.onFocusChanged?.addListener(() => void syncActiveYouTubeTab());
chrome.tabs.onCreated?.addListener(() => void refreshOpenYouTubeTabs());
chrome.tabs.onRemoved?.addListener((tabId) => {
  tabStateByTabId.delete(tabId);
  void refreshOpenYouTubeTabs();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete') {
    void refreshOpenYouTubeTabs();
  }
  if (tabId === activeTabId && (changeInfo.status === 'complete' || changeInfo.url)) {
    void syncActiveYouTubeTab();
  }
});

async function init() {
  const app = document.getElementById('app');
  if (app) observeGlyphButtons(app);
  bindEvents();
  await loadSetupCardDismissed();
  const res = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
  settings = res.settings;
  renderSettingsTab();
  updateAnalyzeButtonState();
  void refreshPermissionBanner();
  chrome.permissions?.onAdded?.addListener(() => void refreshPermissionBanner());
  chrome.permissions?.onRemoved?.addListener(() => void refreshPermissionBanner());
  void loadOpenRouterStatus(false);
  // Keep the "resets in" countdown fresh.
  window.setInterval(() => {
    if (settings.apiProvider === 'openrouter' || formProvider === 'openrouter') renderOpenRouterPanel();
  }, 60_000);
  await Promise.all([syncActiveYouTubeTab(), loadKb(), loadQueue(), loadLogs()]);
  await refreshOpenYouTubeTabs();
}

void init();
