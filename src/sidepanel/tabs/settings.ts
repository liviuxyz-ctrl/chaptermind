/**
 * Settings tab: grouped sections (AI engine, Skip topics, Playback, Library and sync, Search index,
 * Privacy and data, Advanced). Simple toggles save on change; sections with keys or servers keep an
 * explicit Save (permission prompts need the click, and the keep-keys question needs an answer).
 */
import type {
  CategoryRule,
  KnowledgeEntry,
  ExtensionSettings,
  SponsorCategory,
} from '../../shared/types';
import { bindWebTabs } from '../components/web-tabs';
import {
  ALL_SPONSOR_CATEGORIES,
  CATEGORY_COLORS,
  CATEGORY_LABELS,
} from '../../shared/sponsorblock';
import { addUniqueTopic, removeTopic } from '../../shared/interests';
import { parseImportedSettingsJson } from '../../shared/settings-export';
import { parseGithubRepo } from '../../shared/github-sync';
import { DEFAULT_CLAUDE_MODEL, replaceRetiredModel } from '../../shared/claude-models';
import { connectionVersion, localProviders } from '../../shared/account-providers';
import { applyOriginSecretPolicy } from '../../shared/settings-security';
import {
  buildSettingsExport,
  checkSecretsBeforeSave,
  describeSettingsImport,
  secretSaveFlags,
  settingsImportPatch,
  settingsSavedMessage,
} from '../settings-transfer';
import { errorText } from '../friendly-error';
import { bindAccount, accountMoments, sendBookmark, type Account } from '../account';
import { getEntry as syncedVideo } from '../../shared/kb-storage';
import { bindSync, refreshAccountLibrary } from '../account-sync';
import { bindBackup } from '../backup-controls';
import { bindRepository } from '../repository-controls';
import { bindGitHubBackup } from '../github-backup';
import { bindBackupImport } from '../backup-import-panel';
import { bindManualSetup, showLibrarySync, showManualSettings } from '../library-settings';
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
} from '../../shared/openrouter';
import { DATA_DISCLOSURE, matchesSettingsQuery, originPatternForUrl, parseThemePreference } from '../ui-logic';
import { S } from '../strings';
import { icon } from '../icons';
import { getThemePreference, setThemePreference } from '../theme';
import { type AiProviderId, formProvider, settings, setFormProvider, setSettings } from '../store';
import { sendMessage } from '../messaging';
import { downloadTextFile } from '../dom-utils';
import { showBanner, showErrorBanner } from '../components/banner';
import { confirmAction, confirmDialog } from '../components/confirm-dialog';
import { openAiEngineSettings, openSettingsSection } from '../components/tab-nav';
import {
  ensureCustomHostPermission,
  refreshPermissionBanner,
} from '../components/permission-banner';
import { renderSetupCard, resetSetupCard } from '../components/setup-card';
import {
  updateAnalyzeButtonState,
  renderWatchingTab,
  saveInterestUpdate,
  renderTopicChips,
  renderInterestFilterBar,
} from './now';
import { loadKb, runCloudPush, runCloudPull, openConfiguredGithubRepo, openLogsPanel, startBulkJob } from './library';
import { jobLabel } from '../components/bulk-jobs';

interface OpenRouterStatus {
  usage: OpenRouterUsageState;
  dailyLimit: number;
  paidDailyCap?: number;
  resetAt: number;
  keyInfo: OpenRouterKeyInfo | null;
  keyError?: string;
  hasKey: boolean;
}

export const PROVIDER_META: Record<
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
    defaultModel: DEFAULT_CLAUDE_MODEL,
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

// Chapters and highlights are navigation markers, never playback actions.
const communityControls = ALL_SPONSOR_CATEGORIES.filter(cat => cat !== 'chapter');
const communityRanges = communityControls.filter(cat => cat !== 'poi_highlight');
function ruleValue(category: SponsorCategory, rule: CategoryRule = 'show'): CategoryRule {
  // Old configurations may say “skip” or “mute” for a point. It was only ever displayed.
  return category === 'poi_highlight' && rule !== 'ignore' ? 'show' : rule;
}
let orModels: OpenRouterModel[] = [];
let orStatus: OpenRouterStatus | null = null;
/** Unsaved key edits per provider, so flipping between provider cards never loses typing. */
const keyDrafts: Partial<Record<AiProviderId, string>> = {};
/** U-13: last OpenRouter model-list failure, shown in place of "Loading…". */
let orModelsError: string | null = null;

export function renderSettingsInterestChips() {
  const autoSkipEl = document.getElementById('set-autoskip-ignored') as HTMLInputElement | null;
  if (autoSkipEl) autoSkipEl.checked = settings.autoSkipIgnoredChapters;

  renderTopicChips('set-ignore-chips', settings.topicsIgnore, 'ignore', (topic) => {
    void saveInterestUpdate({ topicsIgnore: removeTopic(settings.topicsIgnore, topic) });
  });
  renderTopicChips('set-care-chips', settings.topicsCare, 'care', (topic) => {
    void saveInterestUpdate({ topicsCare: removeTopic(settings.topicsCare, topic) });
  });
}

/** Only update provider fields after an account import. Preserve other in-progress form edits. */
function hasProviderDraft() {
  const provider = settings.apiProvider;
  return formProvider !== provider ||
    currentFormKey() !== (settings.providerKeys?.[provider] ?? settings.apiKey) ||
    (document.getElementById('set-api-model') as HTMLInputElement).value !== shownModel(settings) ||
    (document.getElementById('set-or-autofree') as HTMLInputElement).checked !== settings.openrouterAutoFree ||
    (Object.keys(keyDrafts) as AiProviderId[]).some(p => keyDrafts[p] !== (settings.providerKeys?.[p] ?? ''));
}

function renderProviderFields() {
  (document.getElementById('set-api-provider') as HTMLSelectElement).value = settings.apiProvider;
  setFormProvider(settings.apiProvider);
  for (const k of Object.keys(keyDrafts)) delete keyDrafts[k as AiProviderId];
  (document.getElementById('set-api-key') as HTMLInputElement).value =
    settings.providerKeys?.[settings.apiProvider] ?? settings.apiKey;
  (document.getElementById('set-api-model') as HTMLInputElement).value = shownModel(settings);
  (document.getElementById('set-or-autofree') as HTMLInputElement).checked = settings.openrouterAutoFree;
}

/** Keep the form in step with saves from other panels unless this one has unsaved edits. */
export function applyIncomingSettings(next: ExtensionSettings) {
  const changed = settings.apiProvider !== next.apiProvider || settings.apiModel !== next.apiModel ||
    settings.apiKey !== next.apiKey || settings.openrouterAutoFree !== next.openrouterAutoFree ||
    JSON.stringify(settings.providerKeys) !== JSON.stringify(next.providerKeys);
  const updateForm = changed && !hasProviderDraft();
  setSettings(next);
  renderPlanSwitch();
  renderSectionSummaries();
  const master = document.getElementById('set-sb-enabled') as HTMLInputElement | null;
  if (master) master.checked = next.sponsorBlockEnabled;
  for (const cat of communityControls) {
    const control = document.getElementById('rule-' + cat) as HTMLSelectElement | null;
    if (control) control.value = ruleValue(cat, next.categoryRules[cat]);
  }
  if (changed) {
    const status = document.getElementById('account-test-result');
    if (status) status.textContent = '';
  }
  if (updateForm) {
    renderProviderFields();
    applyProviderUi(next.apiProvider);
  }
}

function renderDirectProvider() {
  const label = document.getElementById('account-model');
  const test = document.getElementById('account-test') as HTMLButtonElement | null;
  if (!label || !test) return;
  const saved = document.getElementById('account-saved');
  saved?.replaceChildren();
  for (const id of ['openai', 'openrouter', 'anthropic', 'gemini', 'deepseek'] as const) {
    if (!saved || !settings.providerKeys[id] || settings.apiProvider === id) continue;
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'btn btn-secondary btn-sm';
    select.textContent = 'Configure ' + PROVIDER_META[id].label;
    select.onclick = () => {
      switchFormProvider(id);
      openAiEngineSettings();
    };
    saved.append(select);
  }
  test.hidden = true;
  try {
    const { selection: selected, repair } = localProviders(settings);
    if (repair) {
      label.textContent = 'Choose an OpenRouter model such as openrouter/free, then save. Your key is already here.';
      return;
    }
    if (!selected) {
      label.textContent = 'Choose OpenAI, OpenRouter or another built-in provider to use a saved key. Provider charges may apply.';
      return;
    }
    const { provider, model } = selected;
    const blocked = provider === 'openrouter' && settings.openrouterFreeOnly && !isFreeModelId(model);
    if (!settings.apiKey) {
      label.textContent = 'A saved key is ready. Confirm the provider and model before testing. Provider charges may apply.';
      return;
    }
    test.hidden = blocked;
    label.textContent = PROVIDER_META[provider].label + ' · ' + model + '. ' + (blocked
      ? 'Free models only is enabled on this device. Choose a free model or change that setting to allow charges.'
      : 'Test sends a short check without Library content. Provider charges may apply.');
  } catch {
    label.textContent = 'Check the saved provider key and model ID in AI settings.';
  }
}

function bindDirectProvider() {
  document.getElementById('account-provider')?.addEventListener('click', () => openAiEngineSettings());
  const button = document.querySelector<HTMLButtonElement>('#account-test');
  const status = document.getElementById('account-test-result');
  let generation = 0;
  return (account: Account | null) => {
    const current = ++generation;
    if (!button || !status) return;
    button.disabled = !account;
    status.textContent = '';
    button.onclick = !account ? null : async () => {
      if (settings.apiProvider === 'custom' || !settings.apiKey) return;
      const snapshot = settings;
      const name = PROVIDER_META[snapshot.apiProvider].label;
      button.disabled = true;
      status.textContent = 'Testing ' + name + '…';
      try {
        const res = await sendMessage<{ reply: string }>({
          type: 'TEST_API_CONNECTION', expectedConnections: await connectionVersion(snapshot),
        });
        if (generation !== current) return;
        status.textContent = settings.apiKey !== snapshot.apiKey || settings.apiProvider !== snapshot.apiProvider ||
          settings.apiModel !== snapshot.apiModel || settings.openrouterAutoFree !== snapshot.openrouterAutoFree
          ? 'Connection changed. Test again.'
          : res.reply.trim().toUpperCase() === 'OK' ? name + ' connection verified.' : 'Unexpected provider reply.';
      } catch {
        if (generation === current) status.textContent = 'Could not verify ' + name + '. Check the key, model and provider limits.';
      } finally {
        if (generation === current) button.disabled = false;
      }
    };
  };
}

function renderPlanSwitch() {
  const control = document.getElementById('set-watch-plan') as HTMLInputElement | null;
  if (control) control.checked = settings.watchPlanEnabled === true;
  const cost = document.getElementById('set-analysis-cost') as HTMLInputElement | null;
  if (cost) cost.checked = settings.showAnalysisCost !== false;
}

export function renderSettingsTab() {
  renderPlanSwitch();
  renderProviderFields();
  (document.getElementById('set-custom-url') as HTMLInputElement).value = settings.customBaseUrl;
  (document.getElementById('set-or-freeonly') as HTMLInputElement).checked = settings.openrouterFreeOnly;
  (document.getElementById('set-or-daily-cap') as HTMLInputElement).value = String(
    settings.openrouterDailyCap ?? 0
  );
  (document.getElementById('set-or-paid-cap') as HTMLInputElement).value = String(
    settings.openrouterPaidDailyCap ?? 0
  );
  applyProviderUi(settings.apiProvider);
  renderEngineChip();
  const routingSummaryEl = document.getElementById('settings-routing-summary');
  if (routingSummaryEl) {
    const routeCount = Object.keys(settings.aiRouting?.routes ?? {}).length;
    const nodeCount = (settings.aiRouting?.customNodes ?? []).filter((n) => n.enabled !== false).length;
    routingSummaryEl.textContent = `${
      routeCount > 0 ? `${routeCount} custom task route(s)` : 'Default engine for all tasks'
    } · ${nodeCount} local/Tailscale node(s)`;
  }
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
  (document.getElementById('set-player-toolbar') as HTMLSelectElement).value = settings.playerToolbarMode;
  (document.getElementById('set-toolbar-visibility') as HTMLSelectElement).value = settings.playerToolbarVisibility;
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
  // F4 / F2 switches (save on change via data-autosave); missing keys read as the default "on".
  const analyzeSaves = document.getElementById('set-analyze-saves') as HTMLInputElement | null;
  if (analyzeSaves) analyzeSaves.checked = settings.analyzeSavesByDefault !== false;
  const libThumbs = document.getElementById('set-lib-thumbs') as HTMLInputElement | null;
  if (libThumbs) libThumbs.checked = settings.libraryShowThumbnails !== false;
  const libTldr = document.getElementById('set-lib-tldr') as HTMLInputElement | null;
  if (libTldr) libTldr.checked = settings.libraryShowTldrPreview !== false;
  const autoWatch = document.getElementById('set-auto-watch-progress') as HTMLInputElement | null;
  if (autoWatch) autoWatch.checked = settings.autoTrackWatchProgress !== false;
  const watchlistBadges = document.getElementById('set-watchlist-badges') as HTMLInputElement | null;
  if (watchlistBadges) watchlistBadges.checked = settings.watchlistBadges !== false;
  // Preview (v0.4 Phase 5): off unless the user turned it on.
  const frameArtifacts = document.getElementById('set-frame-artifacts') as HTMLInputElement | null;
  if (frameArtifacts) frameArtifacts.checked = settings.frameArtifactsEnabled === true;
  const framePhotoSync = document.getElementById('set-frame-photo-sync') as HTMLSelectElement | null;
  if (framePhotoSync) framePhotoSync.value = settings.framePhotoSyncMode ?? 'off';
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
  document.querySelectorAll('.cf-only').forEach((el) => el.classList.toggle('hidden', !cfReady));

  const disclosure = document.getElementById('privacy-disclosure');
  if (disclosure) disclosure.textContent = DATA_DISCLOSURE;
  const themeSel = document.getElementById('theme-select') as HTMLSelectElement | null;
  if (themeSel) themeSel.value = getThemePreference();
  const ver = document.getElementById('app-version');
  if (ver) ver.textContent = (chrome.runtime?.getManifest?.().version_name || chrome.runtime?.getManifest?.().version) ?? '';

  renderSettingsInterestChips();
  renderInterestFilterBar();

  const rulesGrid = document.getElementById('category-rules-grid') as HTMLElement;
  rulesGrid.textContent = '';
  for (const cat of communityControls) {
    const row = document.createElement('div');
    row.className = 'rule-row';

    const left = document.createElement('label');
    left.className = 'rule-left';
    left.htmlFor = `rule-${cat}`;
    const dot = document.createElement('span');
    dot.className = 'seg-dot';
    dot.style.background = CATEGORY_COLORS[cat];
    dot.setAttribute('aria-hidden', 'true');
    const lbl = document.createElement('span');
    lbl.textContent = cat === 'poi_highlight' ? 'Highlight marker' : CATEGORY_LABELS[cat];
    left.append(dot, lbl);

    const sel = document.createElement('select');
    sel.className = 'input rule-select';
    sel.id = `rule-${cat}`;
    sel.dataset.category = cat;
    const choices: CategoryRule[] = cat === 'poi_highlight' ? ['show', 'ignore'] : ['skip', 'mute', 'show', 'ignore'];
    for (const optVal of choices) {
      const opt = document.createElement('option');
      opt.value = optVal;
      opt.textContent = cat === 'poi_highlight' && optVal === 'show' ? 'Show' : S.ruleLabels[optVal] ?? optVal;
      sel.appendChild(opt);
    }
    sel.value = ruleValue(cat, settings.categoryRules[cat]);
    sel.addEventListener('change', () => {
      // The worker serializes and merges per-category patches. A stale panel
      // must not restore a skip rule changed in another window.
      void autosave({ categoryRules: { [cat]: sel.value } as ExtensionSettings['categoryRules'] }, sel);
    });

    row.append(left, sel);
    rulesGrid.appendChild(row);
  }
  renderSectionSummaries();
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
  setSettings(res.settings);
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

// A provider or repository form must never resubmit stale auto-skip choices.
// Those controls save immediately and independently.
function collectSettingsFromForm(group?: 'github'): Partial<ExtensionSettings> {
  const provider = (document.getElementById('set-api-provider') as HTMLSelectElement)
    .value as AiProviderId;
  const apiKey = (document.getElementById('set-api-key') as HTMLInputElement).value.trim();
  const capRaw = Number((document.getElementById('set-or-daily-cap') as HTMLInputElement).value);
  const paidCapRaw = Number((document.getElementById('set-or-paid-cap') as HTMLInputElement).value);
  const providerKeys: Partial<Record<AiProviderId, string>> = {};
  for (const [p, v] of Object.entries(keyDrafts)) providerKeys[p as AiProviderId] = (v ?? '').trim();
  providerKeys[provider] = apiKey;

  const fields = {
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
    usePrivacyPrefix: (document.getElementById('set-privacy-prefix') as HTMLInputElement).checked,
    stripSponsorsFromAi: (document.getElementById('set-strip-ai') as HTMLInputElement).checked,
    aiFallbackSponsorDetection: (
      document.getElementById('set-ai-sponsors') as HTMLInputElement
    ).checked,
    playerToolbarMode: (document.getElementById('set-player-toolbar') as HTMLSelectElement).value as ExtensionSettings['playerToolbarMode'],
    playerToolbarVisibility: (document.getElementById('set-toolbar-visibility') as HTMLSelectElement).value as ExtensionSettings['playerToolbarVisibility'],
    inPageHudEnabled: (document.getElementById('set-inpage-hud') as HTMLInputElement).checked,
    defaultTheaterMode: (document.getElementById('set-default-theater') as HTMLInputElement).checked,
    shortcutsEnabled: (document.getElementById('set-shortcuts') as HTMLInputElement).checked,
    autoPaceEnabled: (document.getElementById('set-autopace-enabled') as HTMLInputElement).checked,
    targetWpm: Math.min(
      280,
      Math.max(120, Math.round(Number((document.getElementById('set-target-wpm') as HTMLInputElement).value) || 185))
    ),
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
  };
  // Keep the manual destination and token independent of ordinary settings saves.
  const { githubRepo, githubToken, githubFolder, githubBranch, githubAutoPush, ...other } = fields;
  return group === 'github' ? { githubRepo, githubToken, githubFolder, githubBranch, githubAutoPush } : other;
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
  if (label) label.textContent = provider === 'custom' ? 'API key (optional)' : `${meta.label} API key`;
  const link = document.getElementById('get-key-link') as HTMLAnchorElement | null;
  if (link) {
    link.href = meta.keyUrl;
    link.textContent = provider === 'custom' ? 'Get Ollama' : 'Get a key';
  }
  const modelInput = document.getElementById('set-api-model') as HTMLInputElement;
  modelInput.placeholder = isOr ? 'deepseek/deepseek-chat, anthropic/claude-sonnet-5.6, ...' : meta.defaultModel;
  updateKeyHint();
  if (isOr) {
    renderOpenRouterPanel();
    if (orModels.length === 0) void loadOpenRouterModels(false);
    void loadOpenRouterStatus(false);
  }
}

/** The saved model, or its replacement when the provider has switched it off. */
function shownModel(s: ExtensionSettings): string {
  return s.apiProvider === 'custom' ? s.apiModel : replaceRetiredModel(s.apiModel);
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
      : `Used with ${PROVIDER_META[formProvider].keyHost}. Account sync also shares this key when enabled.`;
}

function switchFormProvider(next: AiProviderId) {
  if (next === formProvider) return;
  keyDrafts[formProvider] = currentFormKey();
  setFormProvider(next);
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
      next === settings.apiProvider && settings.apiModel ? shownModel(settings) : PROVIDER_META[next].defaultModel;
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

export async function loadOpenRouterStatus(forceRefresh: boolean) {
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

export function renderOpenRouterPanel() {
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
      reset.textContent = `Rate-limited until ${formatClock(cooldown)}`;
      reset.className = 'warn-text';
    } else {
      const resetAt = orStatus?.resetAt ?? now;
      reset.textContent = `Resets in ${formatDuration(resetAt - now)} (00:00 UTC)`;
      reset.className = '';
    }
  }

  const keyStatus = document.getElementById('or-key-status');
  if (keyStatus) {
    keyStatus.className = 'pill key-status';
    keyStatus.textContent = '';
    if (!orStatus?.hasKey) {
      keyStatus.textContent = 'No key';
      keyStatus.classList.add('pill-neutral');
    } else if (orStatus.keyError) {
      keyStatus.append(icon('alert', 12), document.createTextNode('Key rejected'));
      keyStatus.classList.add('pill-danger');
      keyStatus.title = orStatus.keyError;
    } else if (orStatus.keyInfo) {
      const ki = orStatus.keyInfo;
      keyStatus.append(
        icon('check', 12),
        document.createTextNode(
          ki.isFreeTier ? 'Free tier' : `Credits${ki.limitRemaining !== null ? ` · $${ki.limitRemaining.toFixed(2)} left` : ''}`
        )
      );
      keyStatus.classList.add('pill-ok');
      keyStatus.title = ki.label ? `Key: ${ki.label}` : '';
    } else {
      keyStatus.textContent = 'Key saved';
      keyStatus.classList.add('pill-neutral');
    }
  }

  const disconnectBtn = document.getElementById('or-oauth-disconnect-btn');
  disconnectBtn?.classList.toggle('hidden', !orStatus?.hasKey);
  const connectBtn = document.getElementById('or-oauth-connect-btn');
  if (connectBtn && !(connectBtn as HTMLButtonElement).disabled) {
    connectBtn.textContent = orStatus?.hasKey ? 'Reconnect OpenRouter' : 'Connect with OpenRouter';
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
      el.className = `pill pill-xs ${b === 'Paid' ? 'pill-warn' : b === 'Recommended' ? 'pill-ok' : 'pill-neutral'}`;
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
    title: 'Auto: best free models',
    sub: chain.map(shortModelName).join(', then '),
    badges: ['Recommended'],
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
      retry.className = 'btn btn-secondary btn-sm';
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
    sub: 'openrouter/free: OpenRouter picks any available free model',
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
      { id: 'anthropic/claude-sonnet-5.6', title: 'Claude Sonnet 5.6', sub: 'anthropic/claude-sonnet-5.6' },
    ];
    for (const p of paidPresets) {
      makeRow({
        id: p.id,
        title: p.title,
        sub: p.sub,
        badges: ['Paid'],
        active: !autoOn && selectedModel === p.id,
        onPick: () => void pickOpenRouterModel(p.id),
      });
    }
  }

  const paidPresetIds = new Set([
    'deepseek/deepseek-chat',
    'google/gemini-2.5-flash',
    'openai/gpt-4.1-mini',
    'anthropic/claude-sonnet-5.6',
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
      sub: `${selectedModel}${!isFreeModelId(selectedModel) ? (freeOnly ? ' (blocked: not free)' : ' (paid)') : ''}`,
      badges: isFreeModelId(selectedModel) ? [] : ['Paid'],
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
    setSettings(res.settings);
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
    const name = settings.openrouterAutoFree ? 'Free auto' : shortModelName(shownModel(settings));
    return { text: `${name} · ${used}/${limit}`, ready: used < limit };
  }
  return { text: `${PROVIDER_META[p].label} · ${shortModelName(shownModel(settings))}`, ready: true };
}

export function renderEngineChip() {
  renderDirectProvider();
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
            : shortModelName(shownModel(settings))
        }`
      : 'Choose “Set up AI” to connect a provider or a local model.';
    hint.classList.toggle('warn', !ready);
  }
  updateAnalyzeButtonState();
  renderSetupCard();
  renderSectionSummaries();
}

/**
 * OpenRouter OAuth (PKCE) sign-in, shared by Settings → AI Engine and the first-run card.
 * Both buttons are disabled while the sign-in window is open.
 */
export async function connectOpenRouterOAuth() {
  const btns = ['or-oauth-connect-btn', 'setup-oauth-btn']
    .map((id) => document.getElementById(id) as HTMLButtonElement | null)
    .filter((b): b is HTMLButtonElement => Boolean(b));
  const labels = btns.map((b) => b.textContent);
  for (const b of btns) {
    b.disabled = true;
    b.textContent = 'Opening OpenRouter…';
  }
  showBanner('Finish signing in in the OpenRouter window (you can pick an organization or project there).', 'info');
  try {
    const res = await sendMessage<{ settings: ExtensionSettings; status: OpenRouterStatus }>({
      type: 'OPENROUTER_OAUTH_CONNECT',
    });
    setSettings(res.settings);
    orStatus = res.status;
    renderProviderFields();
    applyProviderUi('openrouter');
    updateKeyHint();
    renderOpenRouterPanel();
    renderEngineChip();
    void refreshAccountLibrary();
    showBanner('Connected to OpenRouter.', 'success');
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

/** Display name of the configured engine for status rows ("OpenRouter", "Gemini", ...). */
export function engineName(): string {
  return PROVIDER_META[settings.apiProvider]?.label ?? 'AI';
}

export function aiProviderLabels(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, meta] of Object.entries(PROVIDER_META)) out[id] = meta.label;
  return out;
}

function setInlineMsg(id: string, msg: string | null) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg ?? '';
  el.classList.toggle('hidden', !msg);
}

function bindMoments() {
  const panel = document.getElementById('account-moments');
  const button = document.querySelector<HTMLButtonElement>('#load-moments');
  const list = document.getElementById('moment-list');
  let revision = 0;
  return (account: Account | null) => {
    if (!panel || !button || !list) return;
    const current = ++revision;
    panel.hidden = !account;
    const form = document.querySelector<HTMLDetailsElement>('#send-bookmark');
    const videos = document.querySelector<HTMLSelectElement>('#bookmark-video');
    const time = document.querySelector<HTMLInputElement>('#bookmark-time');
    const send = document.querySelector<HTMLButtonElement>('#send-moment');
    const status = document.getElementById('send-result');
    if (form && videos && time && send && status) {
      form.open = false;
      videos.replaceChildren();
      time.value = '0';
      send.disabled = true;
      status.textContent = '';
      form.ontoggle = !account ? null : async () => {
        if (!form.open) return;
        send.disabled = true;
        status.textContent = 'Loading Library…';
        try {
          const { entries } = await sendMessage<{ entries: KnowledgeEntry[] }>({ type: 'KB_LIST' });
          if (current !== revision || !form.open) return;
          const items = entries.filter(row => !row.trashedAt && /^[\w-]{11}$/.test(row.videoId));
          videos.replaceChildren(...items.map(row => new Option(row.title && row.title !== row.videoId ? row.title : 'Saved YouTube video', row.videoId)));
          const select = () => {
            const row = items[videos.selectedIndex];
            time.value = String(Math.max(0, Math.floor(row?.watchedSec || 0)));
            status.textContent = row ? '' : 'Save a video in your browser Library first.';
            send.disabled = !row;
          };
          videos.onchange = select;
          select();
        } catch {
          if (current === revision) status.textContent = 'Could not load the browser Library.';
        }
      };
      send.onclick = !account ? null : async () => {
        if (!videos.value || !time.value || !time.reportValidity()) return;
        send.disabled = videos.disabled = time.disabled = true;
        status.textContent = 'Sending…';
        try {
          await sendBookmark(account.id, videos.value, time.valueAsNumber);
          if (current !== revision) return;
          status.textContent = 'Saved to your account. Refresh Library on Android.';
          button.click();
        } catch {
          if (current === revision) status.textContent = 'Could not confirm the save. Check sign-in and retry.';
        } finally {
          if (current === revision) send.disabled = videos.disabled = time.disabled = false;
        }
      };
      videos.disabled = time.disabled = false;
    }
    list.replaceChildren();
    button.disabled = false;
    button.textContent = 'Show saves';
    button.onclick = !account ? null : async () => {
      button.disabled = true;
      list.textContent = 'Loading saves…';
      try {
        await refreshAccountLibrary();
        const rows = await accountMoments(account.id);
        await loadKb();
        if (revision !== current) return;
        list.replaceChildren();
        if (!rows.length) list.textContent = 'No moments saved to this account yet.';
        for (const row of rows) {
          const link = document.createElement('a');
          link.href = row.url;
          link.className = 'account-link';
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          const video = await syncedVideo(row.videoId);
          if (current !== revision) return;
          const name = video?.title && video.title !== row.videoId ? video.title : 'Saved YouTube video';
          link.textContent = row.time + ' · ' + name + (row.label === 'Saved YouTube video' ? '' : ' · ' + row.label);
          list.append(link);
        }
      } catch {
        if (current === revision) list.textContent = 'Could not load saves. Check your connection and account.';
      } finally {
        if (current === revision) {
          button.disabled = false;
          button.textContent = 'Refresh';
        }
      }
    };
  };
}

export function bindSettingsEvents() {
  bindWebTabs();
  const moments = bindMoments();
  document.getElementById('refresh-btn')?.addEventListener('click', () => {
    const saves = document.querySelector<HTMLButtonElement>('#load-moments');
    if (!document.getElementById('account-moments')?.hidden && saves && !saves.disabled) saves.click();
    else void loadKb();
  });
  document.getElementById('library-sync-settings')?.addEventListener('click', () => openSettingsSection('account-card'));
  const direct = bindDirectProvider();
  const applyAccountPatch = async (patch: Partial<ExtensionSettings>, expectedConnections?: string) => {
    if (expectedConnections && hasProviderDraft()) throw new Error('unsaved');
    const { settings: updated } = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE', settings: patch, expectedConnections,
    });
    applyIncomingSettings(updated);
    if (!expectedConnections) renderSettingsTab();
    else renderEngineChip();
  };
  const backup = bindBackup(applyAccountPatch);
  const repository = bindRepository(refreshAccountLibrary);
  bindManualSetup();
  const importer = bindBackupImport(() => openSettingsSection('account-card'), refreshAccountLibrary);
  const github = bindGitHubBackup(() => openSettingsSection('account-card'), importer.linked);
  const sync = bindSync(applyAccountPatch, loadKb, showLibrarySync);
  bindAccount(() => openSettingsSection('account-card'), (account, check) => {
    sync(account, check);
    direct(account);
    moments(account);
    backup(account);
    repository(account);
    importer.account(account);
    github(account, check);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-preferences]').forEach((link) => {
    link.addEventListener('click', () => openSettingsSection(link.dataset.preferences!));
  });
  bindSettingsUx();
  // Settings Interest Profile add controls
  const addSetIgnore = () => {
    const input = document.getElementById('set-ignore-input') as HTMLInputElement | null;
    const val = input?.value.trim() ?? '';
    if (!val) return;
    if (input) input.value = '';
    void saveInterestUpdate({
      topicsIgnore: addUniqueTopic(settings.topicsIgnore, val),
      topicsCare: removeTopic(settings.topicsCare, val),
    }).then(() => {
      flashSaved('interests-save-status');
      renderSectionSummaries();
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
    }).then(() => {
      flashSaved('interests-save-status');
      renderSectionSummaries();
    });
  };
  document.getElementById('set-care-add-btn')?.addEventListener('click', addSetCare);
  document.getElementById('set-care-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSetCare();
    }
  });

  // Semantic RAG Settings
  document.getElementById('toggle-rag-key-btn')?.addEventListener('click', (e) => {
    const input = document.getElementById('set-rag-key') as HTMLInputElement | null;
    const btn = e.currentTarget as HTMLButtonElement;
    if (!input) return;
    const revealing = input.type === 'password';
    input.type = revealing ? 'text' : 'password';
    btn.textContent = revealing ? S.hide : S.show;
    btn.setAttribute('aria-pressed', String(revealing));
  });

  document.getElementById('deploy-cf-rag-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    const href = (e.currentTarget as HTMLAnchorElement).href;
    if (/^https:\/\//.test(href)) void chrome.tabs.create({ url: href });
  });

  document.getElementById('save-rag-settings-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm();
    if (partial.ragEndpointUrl) {
      setFieldError('set-rag-url', null);
      if (!originPatternForUrl(partial.ragEndpointUrl)) {
        setFieldError('set-rag-url', S.urlInvalid);
        return;
      }
      // S-8: request the exact origin from this click (user gesture) before saving.
      if (!(await ensureCustomHostPermission(partial.ragEndpointUrl))) {
        setFieldError('set-rag-url', S.accessDenied);
        return;
      }
    }
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const saved = await saveSettingsForm(partial, keepSecrets);
    renderSettingsTab();
    void refreshPermissionBanner();
    flashSaved('rag-save-status');
    if (saved.clearedSecrets.length > 0) showBanner(settingsSavedMessage('Search index saved.', saved.clearedSecrets), 'success');
  });
  document.getElementById('cf-sync-push-settings-btn')?.addEventListener('click', (e) => {
    void runCloudPush(e.currentTarget as HTMLButtonElement);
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
        statusEl.classList.toggle('inline-alert-danger', kind === 'error');
        statusEl.classList.toggle('inline-alert-ok', kind === 'success');
      }
    };
    btn.disabled = true;
    const partial = collectSettingsFromForm();
    if (!partial.ragEndpointUrl) {
      setRagStatus('Enter your Worker URL first.', 'error');
      btn.disabled = false;
      return;
    }
    setRagStatus('Testing the Worker (/health)…', 'info');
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
        `Connected: ${h.backend} · ${h.syncedVideos ?? 0} videos · ${h.chunkCount} chunks (${h.dims}d)`,
        'success'
      );
    } catch (err) {
      setRagStatus(err instanceof Error ? err.message : 'Search index connection failed', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('rag-index-all-btn')?.addEventListener('click', async () => {
    // Persisted bulk job (#23): returns at once; progress, Cancel and the result are in the Library.
    if (await startBulkJob('rag-index-all')) showBanner(S.jobStartedElsewhere(jobLabel('rag-index-all')), 'info');
  });
  document.getElementById('open-gh-repo-btn')?.addEventListener('click', openConfiguredGithubRepo);
  document.getElementById('manual-gh-import')?.addEventListener('click', () => {
    const fields = collectSettingsFromForm('github');
    if (!settings.githubRepo || Object.entries(fields).some(([key, value]) => settings[key as keyof ExtensionSettings] !== value)) {
      showBanner('Save your manual GitHub settings before importing.', 'error');
      return;
    }
    if (confirm('Import from ' + settings.githubRepo + '? Newer remote versions can change local videos and Trash. Topics and categories can also merge.')) {
      document.getElementById('git-fetch-btn')?.click();
    }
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
    btn.textContent = revealing ? S.hide : S.show;
    btn.setAttribute('aria-pressed', String(revealing));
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


  document.getElementById('or-oauth-disconnect-btn')?.addEventListener('click', async () => {
    // U-3: removing the stored key is not reversible from the panel.
    const ok = await confirmAction({
      title: 'Disconnect OpenRouter?',
      message:
        'This removes the OpenRouter key from this browser. With account sync enabled, the removal also syncs to your other devices.',
      confirmLabel: 'Disconnect',
    });
    if (!ok) return;
    try {
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { apiProvider: 'openrouter', apiKey: '' },
      });
      setSettings(res.settings);
      delete keyDrafts.openrouter;
      (document.getElementById('set-api-key') as HTMLInputElement).value = '';
      updateKeyHint();
      await loadOpenRouterStatus(true);
      void refreshAccountLibrary();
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
    setFieldError('set-custom-url', null);
    if (partial.apiProvider === 'custom' && partial.customBaseUrl) {
      if (!originPatternForUrl(partial.customBaseUrl)) {
        setFieldError('set-custom-url', S.urlInvalid);
        return;
      }
      // S-8: localhost is no longer a required permission; ask for the exact host on this click.
      if (!(await ensureCustomHostPermission(partial.customBaseUrl))) {
        setFieldError('set-custom-url', S.accessDenied);
        return;
      }
    }
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const saved = await saveSettingsForm(partial, keepSecrets);
    for (const k of Object.keys(keyDrafts)) delete keyDrafts[k as AiProviderId];
    renderEngineChip();
    if (settings.apiProvider === 'openrouter') void loadOpenRouterStatus(true);
    void refreshPermissionBanner();
    flashSaved('ai-save-status');
    void refreshAccountLibrary();
    if (saved.clearedSecrets.length > 0) showBanner(settingsSavedMessage('AI engine saved.', saved.clearedSecrets), 'success');
  });

  // S-7: exports leave secrets out unless the user explicitly asks for them.
  document.getElementById('export-settings-safe-btn')?.addEventListener('click', async () => {
    const payload = await exportSettingsPayload(false);
    downloadTextFile('chaptermind-settings.json', JSON.stringify(payload, null, 2), 'application/json');
    showBanner('Exported settings without API keys, tokens or search-index secrets.', 'success');
  });

  document.getElementById('export-settings-secrets-btn')?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: 'Export with secrets?',
      message:
        'The file will contain your AI API keys, GitHub token and search-index secrets in plain text. Anyone who gets the file can use them. Store it somewhere private.',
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
      if (imported.autoSkipIgnoredChapters === true && !settings.autoSkipIgnoredChapters) {
        details.push('Chapters matching your skip topics will be skipped automatically.');
      }
      if (imported.autoSkipAiSegments === true && !settings.autoSkipAiSegments) {
        details.push('AI auto-skip will turn on for eligible segments.');
      }
      if (communityRanges.some(cat => imported.categoryRules?.[cat] === 'skip')) {
        details.push('This file includes automatic SponsorBlock skips. Check Playback after importing.');
      }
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
          : `${preview.applyCount} setting(s) will be applied.`,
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
      setSettings(saved.settings);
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

  document.getElementById('save-gh-settings-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm('github');
    if (!validateRepoField()) return;
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const saved = await saveSettingsForm(partial, keepSecrets);
    flashSaved('gh-save-status');
    renderSectionSummaries();
    if (saved.clearedSecrets.length > 0) showBanner(settingsSavedMessage('Library and sync saved.', saved.clearedSecrets), 'success');
  });

  document.getElementById('toggle-gh-token-btn')?.addEventListener('click', (e) => {
    const input = document.getElementById('set-gh-token') as HTMLInputElement | null;
    const btn = e.currentTarget as HTMLButtonElement;
    if (!input) return;
    const revealing = input.type === 'password';
    input.type = revealing ? 'text' : 'password';
    btn.textContent = revealing ? S.hide : S.show;
    btn.setAttribute('aria-pressed', String(revealing));
  });

  document.getElementById('test-gh-btn')?.addEventListener('click', async () => {
    const partial = collectSettingsFromForm('github');
    if (!validateRepoField()) return;
    // Ask before the test: a token the viewer clears is not tried against the new repository.
    const keepSecrets = await askKeepSecretsForNewServer(partial);
    const candidate = applyOriginSecretPolicy(settings, partial, secretSaveFlags(keepSecrets)).patch;
    showBanner('Testing GitHub repository access…', 'info');
    try {
      const res = await sendMessage<{
        info: { fullName: string; isPrivate: boolean; canPush: boolean; defaultBranch: string };
      }>({
        type: 'GITHUB_TEST_CONNECTION',
        settings: candidate,
      });
      const saved = await saveSettingsForm(partial, keepSecrets);
      renderSectionSummaries();
      const access = res.info.canPush ? 'read and write' : 'read only';
      showBanner(
        settingsSavedMessage(
          `Connected and saved: ${res.info.fullName} (${res.info.isPrivate ? 'private' : 'public'}, ${access}).`,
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
        setFieldError('set-custom-url', S.accessDenied);
        return;
      }
    }
    btn.disabled = true;
    showBanner(`Testing the ${PROVIDER_META[candidate.apiProvider].label} connection…`, 'info');
    try {
      const res = await sendMessage<{ reply: string; model?: string }>({
        type: 'TEST_API_CONNECTION',
        settings: candidate,
      });
      showBanner(
        `Connected. ${res.model ? `${res.model.replace(/^[a-z]+:/, '')} replied` : 'Reply'}: "${res.reply}"`,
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

// ---------------------------------------------------------------------------
// Section status, autosave, inline validation, settings search, theme
// ---------------------------------------------------------------------------

const savedTimers = new Map<string, number>();

/** Shows "Saved" (with a check icon, not colour alone) in a section's status slot for a few seconds. */
function flashSaved(statusId: string, ok = true) {
  const el = document.getElementById(statusId);
  if (!el) return;
  el.textContent = '';
  el.classList.toggle('is-error', !ok);
  el.classList.add('is-visible');
  el.append(icon(ok ? 'check' : 'alert', 13), document.createTextNode(ok ? S.saved : S.saveFailed));
  const prev = savedTimers.get(statusId);
  if (prev) window.clearTimeout(prev);
  savedTimers.set(
    statusId,
    window.setTimeout(() => {
      el.classList.remove('is-visible');
      el.textContent = '';
    }, 4000)
  );
}

/** Inline field error next to the input (aria-invalid + the #<id>-error element). */
function setFieldError(inputId: string, msg: string | null, focus = true) {
  const input = document.getElementById(inputId);
  const err = document.getElementById(`${inputId}-error`);
  if (input) {
    if (msg) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  if (err) {
    err.textContent = msg ?? '';
    err.classList.toggle('hidden', !msg);
  }
  if (msg && focus) {
    const section = input?.closest('details');
    if (section) (section as HTMLDetailsElement).open = true;
    input?.focus();
  }
}

function repoError(): string | null {
  const val = (document.getElementById('set-gh-repo') as HTMLInputElement | null)?.value.trim() ?? '';
  if (!val) return null;
  try {
    parseGithubRepo(val);
    return null;
  } catch {
    return S.repoInvalid;
  }
}

function validateRepoField(): boolean {
  const err = repoError();
  setFieldError('set-gh-repo', err);
  return !err;
}

function statusIdFor(el: Element): string | null {
  if (el.closest('.library-preferences')) return 'library-save-status';
  return el.closest('.settings-section')?.querySelector('.save-status')?.id ?? null;
}

/** Saves one simple setting at once and flashes "Saved" in its section. */
async function autosave(partial: Partial<ExtensionSettings>, source: Element) {
  const statusId = statusIdFor(source);
  try {
    const res = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_SAVE', settings: partial });
    setSettings(res.settings);
    if ('showAnalysisCost' in partial || 'watchPlanEnabled' in partial || 'categoryRules' in partial || 'sponsorBlockEnabled' in partial) renderWatchingTab();
    if (statusId) flashSaved(statusId);
    renderSectionSummaries();
    renderInterestFilterBar();
  } catch (err) {
    if ('watchPlanEnabled' in partial) renderPlanSwitch();
    if ('categoryRules' in partial || 'sponsorBlockEnabled' in partial) {
      if (source instanceof HTMLSelectElement && source.dataset.category) {
        const category = source.dataset.category as SponsorCategory;
        source.value = ruleValue(category, settings.categoryRules[category]);
      }
      if (source instanceof HTMLInputElement && source.id === 'set-sb-enabled') source.checked = settings.sponsorBlockEnabled;
      renderWatchingTab();
    }
    if (statusId) flashSaved(statusId, false);
    showErrorBanner(err, S.saveFailed);
  }
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

/** G-11: one-line live status on each section header. */
export function renderSectionSummaries() {
  const set = (id: string, text: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const eng = engineLabel();
  set('sum-ai', eng.text === 'Set up AI' ? S.sumAiNone : eng.text);
  set('sum-interests', S.sumInterests(settings.topicsIgnore.length, settings.topicsCare.length));
  const mode = settings.playerToolbarMode;
  const visibility = settings.playerToolbarVisibility;
  set('sum-video-player', mode === 'off' ? 'Off' : mode === 'fullscreen' ? 'Fullscreen only' : 'All viewing modes');
  const visibilitySelect = document.getElementById('set-toolbar-visibility') as HTMLSelectElement | null;
  if (visibilitySelect) visibilitySelect.disabled = mode === 'off';
  set('toolbar-hint', mode === 'off' ? 'Choose a viewing mode to turn on the ChapterMind toolbar.' :
    visibility === 'movement' ? 'Move your mouse over the video to show the toolbar above the YouTube controls. It hides after 3 seconds of inactivity.' :
    visibility === 'always' ? 'The toolbar stays visible above the YouTube controls.' :
    'The toolbar appears and hides with the YouTube controls.');
  set('sum-playback', S.sumPlayback(
    settings.sponsorBlockEnabled && settings.autoSkipAiSegments === true,
    settings.sponsorBlockEnabled && communityRanges.some(cat => settings.categoryRules[cat] === 'skip'),
    settings.autoSkipIgnoredChapters === true, settings.targetWpm ?? 185));
  showManualSettings(settings.githubRepo, settings.githubAutoPush);
  set('sum-search', S.sumSearch(Boolean(settings.ragEnabled), hostOf(settings.ragEndpointUrl)));
  set('sum-privacy', S.sumPrivacy(settings.usePrivacyPrefix));
  set('sum-advanced', S.sumAdvanced(settings.aiFallbackSponsorDetection));
}

function filterSettingsSections(query: string) {
  const q = query.trim();
  let shown = 0;
  document.querySelectorAll<HTMLDetailsElement>('#tab-settings details.settings-section').forEach((sec) => {
    const match = !q || matchesSettingsQuery(sec.textContent ?? '', q);
    sec.classList.toggle('hidden', !match);
    if (match) shown += 1;
    if (q && match && !sec.open) {
      sec.open = true;
      sec.dataset.searchOpened = '1';
    } else if (!q && sec.dataset.searchOpened) {
      sec.open = false;
      delete sec.dataset.searchOpened;
    }
  });
  document.getElementById('settings-search-empty')?.classList.toggle('hidden', shown > 0);
}

function bindSettingsUx() {
  // Simple toggles and selects save on change.
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-autosave]').forEach((el) => {
    el.addEventListener('change', () => {
      const key = el.dataset.autosave as keyof ExtensionSettings;
      const value = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value;
      void autosave({ [key]: value } as Partial<ExtensionSettings>, el);
    });
  });

  // Words-per-minute target: inline range check, then save.
  const wpm = document.getElementById('set-target-wpm') as HTMLInputElement | null;
  wpm?.addEventListener('change', () => {
    const n = Number(wpm.value);
    if (!Number.isFinite(n) || n < 120 || n > 280) {
      setFieldError('set-target-wpm', S.wpmRange, false);
      return;
    }
    setFieldError('set-target-wpm', null);
    void autosave({ targetWpm: Math.round(n) }, wpm);
  });

  // URL and repository fields: validate as soon as the user leaves the field.
  for (const id of ['set-rag-url', 'set-custom-url']) {
    const input = document.getElementById(id) as HTMLInputElement | null;
    input?.addEventListener('blur', () => {
      const v = input.value.trim();
      setFieldError(id, v && !originPatternForUrl(v) ? S.urlInvalid : null, false);
    });
  }
  document.getElementById('set-gh-repo')?.addEventListener('blur', () => {
    setFieldError('set-gh-repo', repoError(), false);
  });

  // Toggles in sections with an explicit Save say so until saved.
  for (const id of ['set-gh-autopush', 'set-rag-enabled', 'set-rag-autoindex', 'set-or-autofree', 'set-or-freeonly']) {
    document.getElementById(id)?.addEventListener('change', (e) => {
      const statusId = statusIdFor(e.currentTarget as Element);
      const el = statusId ? document.getElementById(statusId) : null;
      if (el) {
        el.textContent = 'Not saved yet';
        el.classList.add('is-visible');
        el.classList.remove('is-error');
      }
    });
  }

  document.getElementById('settings-search')?.addEventListener('input', (e) => {
    filterSettingsSections((e.target as HTMLInputElement).value);
  });

  document.getElementById('theme-select')?.addEventListener('change', (e) => {
    setThemePreference(parseThemePreference((e.target as HTMLSelectElement).value));
  });

  document.getElementById('settings-open-logs-btn')?.addEventListener('click', () => openLogsPanel());
  document.getElementById('open-studio-routes-btn')?.addEventListener('click', async () => {
    const url = chrome.runtime.getURL('studio.html#routes');
    const baseUrl = chrome.runtime.getURL('studio.html');
    const existing = await chrome.tabs.query({ url: `${baseUrl}*` }).catch(() => []);
    if (existing[0]?.id) {
      await chrome.tabs.update(existing[0].id, { active: true, url }).catch(() => {});
    } else {
      await chrome.tabs.create({ url }).catch(() => {});
    }
  });
  document.getElementById('sync-frame-photos-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('sync-frame-photos-btn') as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      const res = await sendMessage<{
        ok?: boolean;
        totalLocal?: number;
        uploadedR2?: number;
        uploadedGithub?: number;
        error?: string;
      }>({ type: 'FRAME_PHOTOS_BACKFILL' });
      if (!res?.ok) {
        showBanner(res?.error || 'Could not sync frame photos', 'error');
      } else {
        showBanner(
          `Synced ${res.totalLocal ?? 0} local photo(s) (R2: ${res.uploadedR2 ?? 0}, GitHub: ${res.uploadedGithub ?? 0})`,
          'success'
        );
      }
    } catch (err) {
      showErrorBanner(err, 'Could not sync frame photos');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  document.getElementById('reset-setup-btn')?.addEventListener('click', async () => {
    await resetSetupCard();
    flashSaved('advanced-save-status');
    showBanner(S.setupShownAgain, 'success');
  });
}
