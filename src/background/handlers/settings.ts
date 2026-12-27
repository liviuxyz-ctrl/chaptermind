/** Settings get/save/import/export (S-3, S-7). */

import { redactSecrets, type ExtensionSettings } from '../../shared/types';
import { nodeOriginPatternForUrl, pingCustomNode } from '../../shared/ai-routing';
import { buildSettingsExport, planSettingsImport } from '../../shared/settings-security';
import { loadSettings, saveSettings } from '../services/settings-store';
import { localTopics } from '../../shared/account-watch';
import type { PartialHandlerRegistry } from '../router';

export const settingsHandlers = {
  NODE_PING: async (msg) => {
    const current = await loadSettings();
    const savedNode = msg.nodeId
      ? (current.aiRouting?.customNodes ?? []).find((n) => n.id === msg.nodeId)
      : undefined;
    const baseUrl = (msg.baseUrl || savedNode?.baseUrl || '').trim();
    const apiKey = (msg.apiKey ?? savedNode?.apiKey ?? '').trim();
    const pattern = nodeOriginPatternForUrl(baseUrl);
    if (!pattern) {
      return {
        ok: false,
        latencyMs: 0,
        models: [] as string[],
        error: 'Invalid URL (use https://, http://localhost, Tailscale 100.x / *.ts.net, or private LAN).',
      };
    }
    if (typeof chrome !== 'undefined' && chrome.permissions?.contains) {
      try {
        const hasPerm = await chrome.permissions.contains({ origins: [pattern] });
        if (!hasPerm) {
          return {
            ok: false,
            latencyMs: 0,
            models: [] as string[],
            needsPermission: true,
            error: `Host permission needed for ${pattern.replace(/\/\*$/, '')}. Click Ping again to grant access.`,
          };
        }
      } catch {
        // Proceed in test environments where permissions.contains may throw
      }
    }
    return pingCustomNode(baseUrl, { apiKey, timeoutMs: 1500 });
  },

  SETTINGS_GET: async (_msg, { fromExtensionPage }) => {
    const settings = await loadSettings();
    return { settings: fromExtensionPage ? settings : redactSecrets(settings) };
  },

  SET_WEB_TABS_ENABLED: async (msg, { fromExtensionPage }) => {
    if (!fromExtensionPage || typeof msg.enabled !== 'boolean') throw new Error('Invalid web tab setting.');
    return { settings: await saveSettings({}, { webTabsEnabled: msg.enabled }) };
  },

  SETTINGS_APPLY_TOPICS: async (msg, { fromExtensionPage }) => {
    if (!fromExtensionPage) throw new Error('Extension page only');
    const settings = await saveSettings(localTopics(msg.topics), {
      expectedTopics: { owner: msg.owner, version: msg.previous },
    });
    return { topics: localTopics(settings) };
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
      expectedConnections: fromExtensionPage ? msg.expectedConnections : undefined,
      topicEdit: true,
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
