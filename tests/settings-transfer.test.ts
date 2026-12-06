import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';
import {
  buildSettingsExport,
  describeSettingsImport,
  settingsImportPatch,
} from '../src/sidepanel/settings-transfer';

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
      'Cloudflare Sync & RAG server: https://evil.example.com (now https://rag.me.workers.dev)',
      'GitHub repository: me/kb (unchanged)',
    ]);
    expect(p.clearedSecrets).toEqual([
      'RAG API key',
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
