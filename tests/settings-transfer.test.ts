import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';
import {
  buildSettingsExport,
  checkSecretsBeforeSave,
  describeSettingsImport,
  secretSaveFlags,
  settingsImportPatch,
  settingsSavedMessage,
} from '../src/sidepanel/settings-transfer';
import { applyOriginSecretPolicy } from '../src/shared/settings-security';
// @ts-ignore -- node:fs exists at runtime under vitest (see sidepanel-ui-logic.test.ts)
import { readFileSync } from 'node:fs';

const current: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  apiProvider: 'openrouter',
  apiKey: 'sk-or-current',
  providerKeys: { openrouter: 'sk-or-current', custom: 'local-key' },
  customBaseUrl: 'http://localhost:11434/v1',
  githubRepo: 'me/kb',
  githubToken: 'ghp_current',
  ragEndpointUrl: 'https://rag.me.workers.dev',
  ragApiKey: 'rag-current',
  ragCfAccessClientId: 'id.access',
  ragCfAccessClientSecret: 'cf-secret',
};

describe('settings export (S-7)', () => {
  it('leaves every secret out by default', () => {
    const json = JSON.stringify(buildSettingsExport(current, { includeSecrets: false }));
    for (const secret of ['sk-or-current', 'local-key', 'ghp_current', 'rag-current', 'cf-secret', 'id.access']) {
      expect(json).not.toContain(secret);
    }
    expect(json).toContain('rag.me.workers.dev');
  });

  it('includes secrets only when asked', () => {
    const out = buildSettingsExport(current, { includeSecrets: true });
    expect(out.githubToken).toBe('ghp_current');
    expect(out.ragApiKey).toBe('rag-current');
    expect((out.providerKeys as Record<string, string>).custom).toBe('local-key');
  });
});

describe('settings import preview and patch (S-3)', () => {
  it('lists endpoint keys with their new and current values', () => {
    const p = describeSettingsImport(current, {
      ragEndpointUrl: 'https://evil.example.com',
      githubRepo: 'me/kb',
      chapterFilterMode: 'ai',
    } as Partial<ExtensionSettings>);
    expect(p.endpointChanged).toBe(true);
    expect(p.endpointLines).toEqual([
      'Search index server: https://evil.example.com (now https://rag.me.workers.dev)',
      'GitHub repository: me/kb (unchanged)',
    ]);
    expect(p.clearedSecrets).toEqual([
      'Search index API key',
      'Cloudflare Access client ID',
      'Cloudflare Access secret',
    ]);
  });

  it('never applies secrets without the opt-in', () => {
    const imported = { githubToken: 'ghp_file', ragApiKey: 'rag-file', targetWpm: 200 } as Partial<ExtensionSettings>;
    const p = describeSettingsImport(current, imported);
    expect(p.secretKeys).toEqual(['githubToken', 'ragApiKey']);
    expect(p.secretsAllowed).toBe(true);
    expect(p.applyCount).toBe(1);
    const patch = settingsImportPatch(current, imported, { applySecrets: false });
    expect(patch).toEqual({ targetWpm: 200 });
  });

  it('applies secrets when the user ticks the box and no endpoint moves', () => {
    const imported = { githubToken: 'ghp_file', targetWpm: 200 } as Partial<ExtensionSettings>;
    const patch = settingsImportPatch(current, imported, { applySecrets: true });
    expect(patch.githubToken).toBe('ghp_file');
  });

  it('refuses secrets from a file that also moves an endpoint, even with the opt-in', () => {
    const imported = {
      ragEndpointUrl: 'https://evil.example.com',
      ragApiKey: 'planted',
    } as Partial<ExtensionSettings>;
    const p = describeSettingsImport(current, imported);
    expect(p.secretsAllowed).toBe(false);
    const patch = settingsImportPatch(current, imported, { applySecrets: true });
    expect(patch.ragApiKey).toBeUndefined();
    expect(patch.ragEndpointUrl).toBe('https://evil.example.com');
  });

  it('treats a same-origin URL edit as unchanged and an apiProvider switch as a listed change', () => {
    const p = describeSettingsImport(current, {
      ragEndpointUrl: 'https://rag.me.workers.dev/',
      apiProvider: 'gemini',
    } as Partial<ExtensionSettings>);
    expect(p.endpointChanged).toBe(false);
    expect(p.endpointLines).toContain('AI provider: gemini (now openrouter)');
    expect(p.clearedSecrets).toEqual([]);
  });

  it('flags the custom AI key for clearing when the custom server moves', () => {
    const p = describeSettingsImport(current, {
      customBaseUrl: 'https://llm.other.example',
    } as Partial<ExtensionSettings>);
    expect(p.clearedSecrets).toEqual(['Local / Custom AI key']);
  });

  it('counts nothing to apply for a secrets-only file without opt-in', () => {
    const p = describeSettingsImport(current, { apiKey: 'sk-x' } as Partial<ExtensionSettings>);
    expect(p.applyCount).toBe(0);
    expect(p.secretKeys).toEqual(['apiKey']);
  });
});

describe('settings save: keep or clear secrets for a new server (review fix 5)', () => {
  // The form re-sends every stored secret on save.
  const form: Partial<ExtensionSettings> = {
    apiProvider: 'openrouter',
    apiKey: 'sk-or-current',
    providerKeys: { openrouter: 'sk-or-current' },
    customBaseUrl: 'http://localhost:11434/v1',
    githubRepo: 'me/kb',
    githubToken: 'ghp_current',
    ragEndpointUrl: 'https://rag.me.workers.dev',
    ragApiKey: 'rag-current',
    ragCfAccessClientId: 'id.access',
    ragCfAccessClientSecret: 'cf-secret',
  };

  it('does not ask when no server changes', () => {
    expect(checkSecretsBeforeSave(current, form)).toEqual({ wouldClear: [], ask: false });
    expect(checkSecretsBeforeSave(current, { ...form, ragEndpointUrl: 'https://rag.me.workers.dev/v2' }).ask).toBe(false);
  });

  it('asks, naming what would be cleared, when the RAG URL, custom AI URL or GitHub repo changes', () => {
    expect(checkSecretsBeforeSave(current, { ...form, ragEndpointUrl: 'https://rag.other.dev' })).toEqual({
      wouldClear: ['Search index API key', 'Cloudflare Access client ID', 'Cloudflare Access secret'],
      ask: true,
    });
    expect(checkSecretsBeforeSave(current, { ...form, customBaseUrl: 'https://llm.other.dev/v1' })).toEqual({
      wouldClear: ['Local / Custom AI key'],
      ask: true,
    });
    expect(checkSecretsBeforeSave(current, { ...form, githubRepo: 'me/other' })).toEqual({
      wouldClear: ['GitHub token'],
      ask: true,
    });
  });

  it('does not ask when the save brings a new key for the new server', () => {
    expect(checkSecretsBeforeSave(current, { ...form, githubRepo: 'me/other', githubToken: 'ghp_new' }).ask).toBe(false);
  });

  it('"keep" resends with secretsConfirmedForNewOrigin, which keeps them; "clear" does not', () => {
    const patch = { ...form, githubRepo: 'me/other' };
    expect(secretSaveFlags(true)).toEqual({ secretsConfirmedForNewOrigin: true });
    expect(secretSaveFlags(false)).toEqual({});
    expect(applyOriginSecretPolicy(current, patch, secretSaveFlags(true)).clearedSecrets).toEqual([]);
    expect(applyOriginSecretPolicy(current, patch, secretSaveFlags(false)).clearedSecrets).toEqual(['githubToken']);
  });

  it('says which secrets the save cleared', () => {
    expect(settingsSavedMessage('Settings saved!', [])).toBe('Settings saved!');
    expect(settingsSavedMessage('Settings saved!', undefined)).toBe('Settings saved!');
    expect(settingsSavedMessage('Saved!', ['githubToken'])).toBe(
      'Saved! Cleared GitHub token for the new server; enter it again to use it.'
    );
    expect(settingsSavedMessage('Saved!', ['ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret'])).toBe(
      'Saved! Cleared Search index API key, Cloudflare Access client ID and Cloudflare Access secret for the new server; enter them again to use it.'
    );
  });

  it('every settings-form save in the panel asks first and reports clearedSecrets', () => {
    const src = readFileSync(new URL('../src/sidepanel/tabs/settings.ts', import.meta.url), 'utf8') as string;
    for (const id of ['save-rag-settings-btn', 'save-settings-btn', 'save-gh-settings-btn', 'test-gh-btn']) {
      const start = src.indexOf(`getElementById('${id}')?.addEventListener('click'`);
      expect(start, id).toBeGreaterThan(0);
      const handler = src.slice(start, src.indexOf('\n  });\n', start));
      expect(handler, id).toContain('askKeepSecretsForNewServer(partial)');
      expect(handler, id).toContain('saveSettingsForm(partial, keepSecrets)');
      expect(handler, id).toContain('settingsSavedMessage(');
      expect(handler, id).not.toContain("type: 'SETTINGS_SAVE'");
    }
    expect(src).not.toContain('settings: collectSettingsFromForm()');
  });
});
