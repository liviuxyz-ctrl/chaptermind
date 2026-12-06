/** Settings get/save/import/export (S-3, S-7). */

import { redactSecrets, type ExtensionSettings } from '../../shared/types';
import { buildSettingsExport, planSettingsImport } from '../../shared/settings-security';
import { loadSettings, saveSettings } from '../services/settings-store';
import type { PartialHandlerRegistry } from '../router';

export const settingsHandlers = {
  SETTINGS_GET: async (_msg, { fromExtensionPage }) => {
    const settings = await loadSettings();
    return { settings: fromExtensionPage ? settings : redactSecrets(settings) };
  },

  SETTINGS_SAVE: async (msg, { fromExtensionPage }) => {
    let patch = msg.settings;
    if (!fromExtensionPage) {
      const safeKeys = new Set<keyof ExtensionSettings>([
        'topicsIgnore',
        'topicsCare',
        'autoSkipIgnoredChapters',
        'hideIgnoredChapters',
        'chapterFilterMode',
        'dynamicPaceEnabled',
        'paceMode',
        'dynamicWindowSec',
        'silenceBoostRate',
        'silenceThresholdDb',
        'crispVoiceEnabled',
      ]);
      patch = Object.fromEntries(
        Object.entries(msg.settings ?? {}).filter(([k]) => safeKeys.has(k as keyof ExtensionSettings))
      ) as Partial<ExtensionSettings>;
    }
    const clearedSecrets: string[] = [];
    const settings = await saveSettings(patch, {
      secretsConfirmedForNewOrigin: fromExtensionPage && msg.secretsConfirmedForNewOrigin === true,
      clearedSecrets,
    });
    return { settings: fromExtensionPage ? settings : redactSecrets(settings), clearedSecrets };
  },

  SETTINGS_IMPORT: async (msg) => {
    // S-3: secrets only with allowSecrets and unchanged endpoints; endpoint changes only when confirmed.
    const current = await loadSettings();
    const plan = planSettingsImport(current, msg.settings, {
      allowSecrets: msg.allowSecrets === true,
      confirmEndpointChanges: msg.confirmEndpointChanges === true,
    });
    const clearedSecrets: string[] = [];
    const settings = plan.applied.length > 0 ? await saveSettings(plan.patch, { clearedSecrets }) : current;
    return {
      ok: true,
      settings,
      applied: plan.applied,
      droppedSecrets: plan.droppedSecrets,
      endpointChanges: plan.endpointChanges,
      droppedEndpoints: plan.droppedEndpoints,
      needsEndpointConfirmation: plan.needsEndpointConfirmation,
      clearedSecrets,
    };
  },

  SETTINGS_EXPORT: async (msg) => {
    // S-7: secrets only with an explicit opt-in.
    const includeSecrets = msg.includeSecrets === true;
    return { ok: true, includesSecrets: includeSecrets, payload: buildSettingsExport(await loadSettings(), { includeSecrets }) };
  },
} satisfies PartialHandlerRegistry;
