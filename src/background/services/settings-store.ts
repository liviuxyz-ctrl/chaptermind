/** Settings persistence: load with defaults/migration, sanitise patches, save and broadcast. */

import { DEFAULT_SETTINGS, redactSecrets, type ExtensionSettings } from '../../shared/types';
import { connectionVersion } from '../../shared/account-providers';
import { currentOwner } from '../../shared/account-trash';
import { topicsVersion } from '../../shared/account-watch';
import { markSignedEdit } from '../../shared/account-edits';
import { applyOriginSecretPolicy } from '../../shared/settings-security';
import { cancelPlanJobs } from './jobs';
import { addActivityLog } from './logs';
import { setKeyInfoCache } from '../state';
import { syncSnapFrameMenu } from './context-menus';
import { hasWebTabAccess, resetWebTabs } from './bridge-store';

export const SETTINGS_STORAGE_KEY = 'chaptermind_settings';

export async function loadSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const partial = (stored[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined) ?? {};
  const merged: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    ...partial,
    // Older versions used the chapter strip switch for both surfaces.
    playerToolbarMode: partial.playerToolbarMode ?? (partial.inPageHudEnabled === false ? 'off' : DEFAULT_SETTINGS.playerToolbarMode),
    webTabsEnabled: partial.webTabsEnabled === true,
    autoSkipAiSegments: partial.autoSkipAiSegments === true,
    autoSkipIgnoredChapters: partial.autoSkipIgnoredChapters === true,
    sponsorBlockEnabled: partial.sponsorBlockEnabled === undefined
      ? DEFAULT_SETTINGS.sponsorBlockEnabled : partial.sponsorBlockEnabled === true,
    providerKeys: { ...(partial.providerKeys ?? {}) },
    topicsIgnore: Array.isArray(partial.topicsIgnore)
      ? partial.topicsIgnore
      : [...DEFAULT_SETTINGS.topicsIgnore],
    topicsCare: Array.isArray(partial.topicsCare)
      ? partial.topicsCare
      : [...DEFAULT_SETTINGS.topicsCare],
    topicsAllow: Array.isArray(partial.topicsAllow)
      ? partial.topicsAllow
      : [...DEFAULT_SETTINGS.topicsAllow],
    kbCategories:
      Array.isArray(partial.kbCategories) && partial.kbCategories.length > 0
        ? partial.kbCategories
        : [...DEFAULT_SETTINGS.kbCategories],
    kbCategoryMeta: {
      ...DEFAULT_SETTINGS.kbCategoryMeta,
      ...(partial.kbCategoryMeta ?? {}),
    },
    watchPlanEnabled: partial.watchPlanEnabled === true,
    showAnalysisCost: partial.showAnalysisCost !== false,
    trashRetentionDays:
      typeof partial.trashRetentionDays === 'number' && partial.trashRetentionDays > 0
        ? partial.trashRetentionDays
        : DEFAULT_SETTINGS.trashRetentionDays,
    categoryRules: {
      ...DEFAULT_SETTINGS.categoryRules,
      ...(partial.categoryRules ?? {}),
    },
  };
  // Older builds mapped both “AI auto-skip” and “Filler / Tangent” to this
  // one value. Neither preference can be inferred. Retain all other choices.
  if (typeof partial.autoSkipAiSegments !== 'boolean' && partial.categoryRules?.filler === 'skip') {
    merged.categoryRules.filler = 'show';
    merged.reviewLegacyFiller = true;
  }
  // Migrate the legacy single key into the per-provider key map.
  if (merged.apiKey && !merged.providerKeys[merged.apiProvider]) {
    merged.providerKeys[merged.apiProvider] = merged.apiKey;
  }
  return merged;
}

export function sanitizeSettingsPatch(partial: Partial<ExtensionSettings>): Partial<ExtensionSettings> {
  const out: Partial<ExtensionSettings> = { ...partial };
  // Neither settings imports nor stale full-form saves can grant or restore site access.
  delete out.webTabsEnabled;
  delete out.reviewLegacyFiller;
  if (typeof out.autoSkipAiSegments !== 'boolean') delete out.autoSkipAiSegments;
  if (typeof out.autoSkipIgnoredChapters !== 'boolean') delete out.autoSkipIgnoredChapters;
  if (typeof out.sponsorBlockEnabled !== 'boolean') delete out.sponsorBlockEnabled;
  if ('subscriptionProvider' in out && !['gemini', 'chatgpt', 'claude'].includes(out.subscriptionProvider ?? '')) {
    delete out.subscriptionProvider;
  }
  if (!['fullscreen', 'all', 'off'].includes(out.playerToolbarMode ?? '')) delete out.playerToolbarMode;
  if (!['controls', 'movement', 'always'].includes(out.playerToolbarVisibility ?? '')) delete out.playerToolbarVisibility;
  if (typeof out.bridgePillEnabled !== 'boolean') delete out.bridgePillEnabled;
  if (typeof out.autoReturnAfterBridgeCapture !== 'boolean') delete out.autoReturnAfterBridgeCapture;
  if (out.openrouterDailyCap !== undefined) {
    const n = Math.floor(Number(out.openrouterDailyCap));
    out.openrouterDailyCap = Number.isFinite(n) ? Math.min(Math.max(n, 0), 1000) : 0;
  }
  if (out.openrouterPaidDailyCap !== undefined) {
    const n = Math.floor(Number(out.openrouterPaidDailyCap));
    out.openrouterPaidDailyCap = Number.isFinite(n) ? Math.min(Math.max(n, 0), 10000) : 0;
  }
  if (typeof out.watchPlanEnabled !== 'boolean') delete out.watchPlanEnabled;
  if (typeof out.showAnalysisCost !== 'boolean') delete out.showAnalysisCost;
  if (out.targetWpm !== undefined) {
    const n = Math.round(Number(out.targetWpm));
    out.targetWpm = Number.isFinite(n) ? Math.min(Math.max(n, 120), 280) : 185;
  }
  if (out.dynamicWindowSec !== undefined) {
    const n = Math.round(Number(out.dynamicWindowSec));
    out.dynamicWindowSec = Number.isFinite(n) ? Math.min(Math.max(n, 15), 180) : 60;
  }
  if (out.silenceBoostRate !== undefined) {
    const n = Number(out.silenceBoostRate);
    out.silenceBoostRate = Number.isFinite(n) ? Math.min(Math.max(Math.round(n * 20) / 20, 1.5), 3.0) : 2.5;
  }
  if (out.silenceThresholdDb !== undefined) {
    const n = Math.round(Number(out.silenceThresholdDb));
    out.silenceThresholdDb = Number.isFinite(n) ? Math.min(Math.max(n, -55), -20) : -38;
  }
  if (out.paceMode && !['off', 'auto', 'window', 'chapter', 'silence'].includes(out.paceMode)) {
    delete out.paceMode;
  }
  if (out.apiProvider && !['openrouter', 'deepseek', 'gemini', 'openai', 'anthropic', 'custom'].includes(out.apiProvider)) {
    delete out.apiProvider;
  }
  for (const k of ['apiKey', 'apiModel', 'customBaseUrl', 'githubToken', 'githubRepo', 'ragEndpointUrl', 'ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret'] as const) {
    if (typeof out[k] === 'string') out[k] = (out[k] as string).trim().slice(0, k === 'apiKey' ? 1024 : 500);
  }
  return out;
}

type SaveOptions = {
  webTabsEnabled?: boolean;
  secretsConfirmedForNewOrigin?: boolean;
  clearedSecrets?: string[];
  expectedConnections?: string;
  expectedTopics?: { owner: string; version: string };
  topicEdit?: boolean;
};

// All settings writes go through the service worker. Serialize the read/modify/write step so a
// delayed account download cannot revert a key or model just edited by another extension page.
let settingsWrites = Promise.resolve();
export function saveSettings(rawPartial: Partial<ExtensionSettings>, options: SaveOptions = {}) {
  const write = settingsWrites.then(() => writeSettings(rawPartial, options));
  settingsWrites = write.then(() => {}, () => {});
  return write;
}

async function writeSettings(rawPartial: Partial<ExtensionSettings>, options: SaveOptions): Promise<ExtensionSettings> {
  const current = await loadSettings();
  if (options.expectedTopics && (!options.expectedTopics.owner ||
      await topicsVersion(current) !== options.expectedTopics.version ||
      await currentOwner() !== options.expectedTopics.owner)) throw new Error('conflict');
  if (options.expectedConnections !== undefined && await connectionVersion(current) !== options.expectedConnections) {
    throw new Error('conflict');
  }
  // S-3: secrets bound to an endpoint origin never follow it to a new origin silently.
  const policy = applyOriginSecretPolicy(current, sanitizeSettingsPatch(rawPartial), options);
  const partial = policy.patch;
  if (options.webTabsEnabled !== undefined) {
    if (options.webTabsEnabled && !(await hasWebTabAccess())) throw new Error('Site access was not granted.');
    partial.webTabsEnabled = options.webTabsEnabled;
  }
  if (policy.clearedSecrets.length > 0) {
    options.clearedSecrets?.push(...policy.clearedSecrets);
    addActivityLog(
      'system',
      'warn',
      `Endpoint changed: cleared ${policy.clearedSecrets.join(', ')} (enter them again for the new server)`
    );
  }
  const next: ExtensionSettings = {
    ...current,
    ...partial,
    providerKeys: { ...current.providerKeys, ...(partial.providerKeys ?? {}) },
    kbCategoryMeta: {
      ...current.kbCategoryMeta,
      ...(partial.kbCategoryMeta ?? {}),
    },
    categoryRules: {
      ...current.categoryRules,
      ...(partial.categoryRules ?? {}),
    },
  };
  if (typeof partial.autoSkipAiSegments === 'boolean' ||
      (partial.categoryRules?.filler !== undefined && partial.categoryRules.filler !== current.categoryRules.filler)) {
    delete next.reviewLegacyFiller;
  }
  if (partial.apiKey !== undefined) {
    next.providerKeys[next.apiProvider] = next.apiKey;
  } else if (partial.apiProvider !== undefined) {
    next.apiKey = next.providerKeys[next.apiProvider] ?? '';
  }
  if (partial.apiKey !== undefined || partial.apiProvider !== undefined) {
    setKeyInfoCache(null);
  }
  const changes: Record<string, unknown> = { [SETTINGS_STORAGE_KEY]: next };
  if (['topicsCare', 'topicsIgnore', 'topicsAllow', 'hideIgnoredChapters'].some(k => Object.hasOwn(partial, k))) {
    // Imports and automatic updates aren't edits by the current account.
    try {
      const before = await topicsVersion(current), after = await topicsVersion(next);
      if (before !== after) Object.assign(changes, await markSignedEdit({
        area: 'topics', id: 'topics', before, after: options.topicEdit ? after : '',
        empty: before === await topicsVersion(DEFAULT_SETTINGS),
      }));
    } catch { /* Invalid legacy settings stay local. */ }
  }
  await chrome.storage.local.set(changes);
  if (current.webTabsEnabled !== next.webTabsEnabled ||
      (current.webTabsEnabled && current.bridgePillEnabled !== next.bridgePillEnabled)) {
    await resetWebTabs(!next.webTabsEnabled);
  }
  if (current.frameArtifactsEnabled !== next.frameArtifactsEnabled) {
    // The Snap frame right-click item exists only while the preview is on.
    syncSnapFrameMenu(next.frameArtifactsEnabled === true);
  }
  if (current.watchPlanEnabled && !next.watchPlanEnabled) cancelPlanJobs();

  // Notify Side Panel (full) and open YouTube tabs (secrets redacted).
  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', settings: next }).catch(() => {});
  const safe = redactSecrets(next);
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  for (const tab of tabs) {
    if (tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safe }).catch(() => {});
    }
  }
  return next;
}
