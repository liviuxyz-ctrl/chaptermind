import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import {
  exportNonSensitiveSettings,
  exportSensitiveSettings,
  parseImportedSettingsJson,
} from '../src/shared/settings-export';

describe('settings-export', () => {
  const sampleSettings = {
    ...DEFAULT_SETTINGS,
    apiKey: 'AIzaSecretKey123',
    providerKeys: { openrouter: 'sk-or-v1-secret789' },
    githubToken: 'ghp_SecretToken456',
    ragApiKey: 'rag_secret_999',
    ragCfAccessClientId: 'cid.access',
    ragCfAccessClientSecret: 'cfast_secret',
    githubRepo: 'liviuxyz-ctrl/chaptermind-kb',
    topicsIgnore: ['crypto', 'image models'],
  };

  it('excludes sensitive keys from non-sensitive export', () => {
    const safe = exportNonSensitiveSettings(sampleSettings);
    expect(safe).not.toHaveProperty('apiKey');
    expect(safe).not.toHaveProperty('providerKeys');
    expect(safe).not.toHaveProperty('githubToken');
    expect(safe).not.toHaveProperty('ragApiKey');
    expect(safe).not.toHaveProperty('ragCfAccessClientId');
    expect(safe).not.toHaveProperty('ragCfAccessClientSecret');
    expect(safe.githubRepo).toBe('liviuxyz-ctrl/chaptermind-kb');
    expect(safe.topicsIgnore).toEqual(['crypto', 'image models']);
  });

  it('keeps web tab consent on this browser even when preferences travel', () => {
    const prefs = { webTabsEnabled: true, subscriptionProvider: 'claude' as const };
    expect(exportNonSensitiveSettings({ ...sampleSettings, ...prefs })).not.toHaveProperty('webTabsEnabled');
    expect(parseImportedSettingsJson(JSON.stringify(prefs))).toEqual({ subscriptionProvider: 'claude' });
  });

  it('includes only sensitive keys in sensitive export', () => {
    const secrets = exportSensitiveSettings(sampleSettings);
    expect(secrets).toEqual({
      apiKey: 'AIzaSecretKey123',
      providerKeys: { openrouter: 'sk-or-v1-secret789' },
      githubToken: 'ghp_SecretToken456',
      ragApiKey: 'rag_secret_999',
      ragCfAccessClientId: 'cid.access',
      ragCfAccessClientSecret: 'cfast_secret',
    });
  });

  it('parses valid settings JSON and drops unknown keys', () => {
    const parsed = parseImportedSettingsJson(
      JSON.stringify({
        githubRepo: 'owner/repo',
        apiKey: 'secret',
        unknownExtraField: 'ignored',
      })
    );
    expect(parsed).toEqual({
      githubRepo: 'owner/repo',
      apiKey: 'secret',
    });
  });

  it('rejects arrays or objects with no recognized settings', () => {
    expect(() => parseImportedSettingsJson('[]')).toThrow();
    expect(() => parseImportedSettingsJson('{"foo":"bar"}')).toThrow();
  });
});
