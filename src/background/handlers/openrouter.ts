/** AI connection test and OpenRouter models, usage status and OAuth. */

import {
  buildOpenRouterAuthUrl,
  exchangeOpenRouterAuthCode,
  extractAuthCode,
  generatePkcePair,
} from '../../shared/openrouter';
import { connectionVersion } from '../../shared/account-providers';
import { addActivityLog } from '../services/logs';
import { loadSettings, sanitizeSettingsPatch, saveSettings } from '../services/settings-store';
import { getFreeModels, buildOpenRouterStatus, runAi } from '../services/ai';
import type { PartialHandlerRegistry } from '../router';

export const openrouterHandlers = {
  TEST_API_CONNECTION: async (msg) => {
    const base = await loadSettings();
    if (msg.expectedConnections !== undefined &&
        (msg.settings || base.apiProvider === 'custom' || !base.apiKey || await connectionVersion(base) !== msg.expectedConnections))
      throw new Error('Connection changed. Test again.');
    const settings = msg.settings ? { ...base, ...sanitizeSettingsPatch(msg.settings) } : base;
    const { text, label } = await runAi(settings, 'Reply with exactly: OK', false);
    return { ok: true, reply: text.trim().slice(0, 80), model: label };
  },

  OPENROUTER_MODELS: async (msg) => {
    const res = await getFreeModels(Boolean(msg.forceRefresh));
    return { ok: true, ...res };
  },

  OPENROUTER_STATUS: async (msg) => {
    const settings = await loadSettings();
    const key = msg.apiKey ?? settings.providerKeys.openrouter ?? (settings.apiProvider === 'openrouter' ? settings.apiKey : '');
    return buildOpenRouterStatus(key ?? '', Boolean(msg.forceRefresh));
  },

  OPENROUTER_OAUTH_CONNECT: async () => {
    if (!chrome.identity?.launchWebAuthFlow || !chrome.identity?.getRedirectURL) {
      throw new Error('Browser identity API is unavailable. Reload the extension to grant identity permission.');
    }
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const callbackUrl = chrome.identity.getRedirectURL('openrouter');
    const authUrl = buildOpenRouterAuthUrl(callbackUrl, codeChallenge);
    const redirectUrl = await chrome.identity.launchWebAuthFlow({
      url: authUrl,
      interactive: true,
    });
    if (!redirectUrl) {
      throw new Error('OpenRouter sign-in was cancelled.');
    }
    const code = extractAuthCode(redirectUrl);
    const { key } = await exchangeOpenRouterAuthCode(code, codeVerifier);
    const updated = await saveSettings({
      apiProvider: 'openrouter',
      apiKey: key,
    });
    const status = await buildOpenRouterStatus(key, true);
    addActivityLog('ai', 'success', 'Connected OpenRouter via OAuth PKCE');
    return { ok: true, settings: updated, status };
  },
} satisfies PartialHandlerRegistry;
