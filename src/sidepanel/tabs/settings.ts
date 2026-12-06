/** Settings tab: AI engine, interest profile, sync / RAG / GitHub forms, settings import/export. */
import type {
  CategoryRule,
  ExtensionSettings,
  SponsorCategory,
  SubscriptionProvider,
} from '../../shared/types';
import {
  ALL_SPONSOR_CATEGORIES,
  CATEGORY_COLORS,
  CATEGORY_LABELS,
} from '../../shared/sponsorblock';
import { addUniqueTopic, removeTopic } from '../../shared/interests';
import { parseImportedSettingsJson } from '../../shared/settings-export';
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
import { originPatternForUrl } from '../ui-logic';
import { type AiProviderId, formProvider, settings, setFormProvider, setSettings } from '../store';
import { sendMessage } from '../messaging';
import { downloadTextFile } from '../dom-utils';
import { showBanner, showErrorBanner } from '../components/banner';
import { confirmAction, confirmDialog } from '../components/confirm-dialog';
import { JOB_WAIT_MS, runLongJob } from '../components/job-row';
import { openAiEngineSettings } from '../components/tab-nav';
import {
  ensureCustomHostPermission,
  refreshPermissionBanner,
} from '../components/permission-banner';
import { renderSetupCard } from '../components/setup-card';
import {
  updateAnalyzeButtonState,
  saveInterestUpdate,
  renderTopicChips,
  renderInterestFilterBar,
} from './now';
import { runCloudPush, runCloudPull, openConfiguredGithubRepo } from './library';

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
/** U-13: last OpenRouter model-list failure, shown in place of "Loading…". */
let orModelsError: string | null = null;

export function renderSettingsInterestChips() {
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

export function renderSettingsTab() {
  (document.getElementById('set-api-provider') as HTMLSelectElement).value = settings.apiProvider;
  setFormProvider(settings.apiProvider);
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
export async function connectOpenRouterOAuth() {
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
    setSettings(res.settings);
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

export function bindSettingsEvents() {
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
  document.getElementById('open-gh-repo-btn')?.addEventListener('click', openConfiguredGithubRepo);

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
      setSettings(res.settings);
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
