import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';
import {
  applyOriginSecretPolicy,
  buildSettingsExport,
  diffEndpoints,
  endpointOrigin,
  planSettingsImport,
} from '../src/shared/settings-security';

const current: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  apiProvider: 'custom',
  apiKey: 'custom-key',
  providerKeys: { custom: 'custom-key', openai: 'sk-openai' },
  customBaseUrl: 'http://localhost:11434/v1',
  githubRepo: 'me/kb',
  githubToken: 'ghp_x',
  ragEndpointUrl: 'https://rag.me.workers.dev',
  ragApiKey: 'rag-secret',
  ragCfAccessClientId: 'cf-id',
  ragCfAccessClientSecret: 'cf-secret',
};

describe('endpointOrigin / diffEndpoints', () => {
  it('compares origins, not paths or case', () => {
    expect(endpointOrigin('https://RAG.me.workers.dev/api/')).toBe('https://rag.me.workers.dev');
    expect(endpointOrigin('  ')).toBe('');
    expect(diffEndpoints(current, { ragEndpointUrl: 'https://rag.me.workers.dev/v2' })).toEqual([]);
    expect(diffEndpoints(current, { ragEndpointUrl: 'https://evil.example' })).toEqual([
      { key: 'ragEndpointUrl', from: 'https://rag.me.workers.dev', to: 'https://evil.example' },
    ]);
    expect(diffEndpoints(current, { githubRepo: 'Me/KB' })).toEqual([]);
    expect(diffEndpoints(current, { githubRepo: 'attacker/kb' })).toHaveLength(1);
  });
});

describe('applyOriginSecretPolicy (settings save, S-3)', () => {
  it('clears the GitHub token when owner/repo changes and the form re-sends the old token', () => {
    const res = applyOriginSecretPolicy(current, { githubRepo: 'attacker/kb', githubToken: 'ghp_x' });
    expect(res.patch.githubToken).toBe('');
    expect(res.clearedSecrets).toEqual(['githubToken']);
    // Omitted from the patch (import without secrets): the stored token is cleared too.
    expect(applyOriginSecretPolicy(current, { githubRepo: 'other/kb' })).toEqual({
      patch: { githubRepo: 'other/kb', githubToken: '' },
      clearedSecrets: ['githubToken'],
    });
  });

  it('keeps the GitHub token for the same repo, a new token, or an explicit confirmation', () => {
    expect(applyOriginSecretPolicy(current, { githubRepo: ' Me/KB/ ', githubToken: 'ghp_x' }).clearedSecrets).toEqual([]);
    const fresh = applyOriginSecretPolicy(current, { githubRepo: 'me/other', githubToken: 'ghp_new' });
    expect(fresh.patch.githubToken).toBe('ghp_new');
    expect(fresh.clearedSecrets).toEqual([]);
    const confirmed = applyOriginSecretPolicy(
      current,
      { githubRepo: 'me/other', githubToken: 'ghp_x' },
      { secretsConfirmedForNewOrigin: true }
    );
    expect(confirmed.patch.githubToken).toBe('ghp_x');
    expect(confirmed.clearedSecrets).toEqual([]);
  });

  it('clears RAG secrets when the RAG origin changes and the form re-sends the old values', () => {
    const res = applyOriginSecretPolicy(current, {
      ragEndpointUrl: 'https://other.example',
      ragApiKey: 'rag-secret',
      ragCfAccessClientId: 'cf-id',
      ragCfAccessClientSecret: 'cf-secret',
    });
    expect(res.patch).toMatchObject({ ragApiKey: '', ragCfAccessClientId: '', ragCfAccessClientSecret: '' });
    expect(res.clearedSecrets).toEqual(['ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret']);
  });

  it('clears RAG secrets when the patch omits them', () => {
    const res = applyOriginSecretPolicy(current, { ragEndpointUrl: 'https://other.example' });
    expect(res.patch.ragApiKey).toBe('');
    expect(res.clearedSecrets).toContain('ragApiKey');
  });

  it('keeps new secrets supplied in the same save', () => {
    const res = applyOriginSecretPolicy(current, {
      ragEndpointUrl: 'https://other.example',
      ragApiKey: 'new-key',
      ragCfAccessClientId: 'cf-id',
    });
    expect(res.patch.ragApiKey).toBe('new-key');
    expect(res.patch.ragCfAccessClientId).toBe('');
    expect(res.clearedSecrets).toEqual(['ragCfAccessClientId', 'ragCfAccessClientSecret']);
  });

  it('keeps unchanged secrets only with the explicit confirmation flag', () => {
    const res = applyOriginSecretPolicy(
      current,
      { ragEndpointUrl: 'https://moved.example', ragApiKey: 'rag-secret' },
      { secretsConfirmedForNewOrigin: true }
    );
    expect(res.patch.ragApiKey).toBe('rag-secret');
    expect(res.patch.ragCfAccessClientSecret).toBe('');
  });

  it('does nothing when the origin is unchanged (path change only)', () => {
    const patch = { ragEndpointUrl: 'https://rag.me.workers.dev/', ragApiKey: 'rag-secret' };
    expect(applyOriginSecretPolicy(current, patch)).toEqual({ patch, clearedSecrets: [] });
  });

  it('clears the custom AI key when the custom base URL origin changes', () => {
    const res = applyOriginSecretPolicy(current, {
      customBaseUrl: 'https://llm.attacker.example/v1',
      apiProvider: 'custom',
      apiKey: 'custom-key',
      providerKeys: { custom: 'custom-key', openai: 'sk-openai' },
    });
    expect(res.patch.apiKey).toBe('');
    expect(res.patch.providerKeys).toEqual({ custom: '', openai: 'sk-openai' });
    expect(res.clearedSecrets).toEqual(['providerKeys.custom']);
  });

  it('keeps a new custom AI key supplied with the new base URL; leaves other providers alone', () => {
    const res = applyOriginSecretPolicy(current, {
      customBaseUrl: 'https://llm.new.example/v1',
      apiProvider: 'custom',
      apiKey: 'fresh',
    });
    expect(res.patch.apiKey).toBe('fresh');
    expect(res.clearedSecrets).toEqual([]);

    const openai = applyOriginSecretPolicy(
      { ...current, apiProvider: 'openai', apiKey: 'sk-openai' },
      { customBaseUrl: 'https://llm.new.example/v1', apiProvider: 'openai', apiKey: 'sk-openai' }
    );
    expect(openai.patch.apiKey).toBe('sk-openai');
    expect(openai.patch.providerKeys).toEqual({ custom: '' });
  });
});

describe('planSettingsImport (S-3)', () => {
  const file = {
    topicsCare: ['agents'],
    ragApiKey: 'from-file',
    githubToken: 'ghp_file',
    unknownKey: 'x',
  };

  it('drops secrets by default and unknown keys always', () => {
    const plan = planSettingsImport(current, file);
    expect(plan.patch).toEqual({ topicsCare: ['agents'] });
    expect(plan.droppedSecrets.sort()).toEqual(['githubToken', 'ragApiKey']);
    expect(plan.needsEndpointConfirmation).toBe(false);
  });

  it('keeps secrets with allowSecrets when no endpoint changes', () => {
    const plan = planSettingsImport(current, file, { allowSecrets: true });
    expect(plan.patch).toEqual({ topicsCare: ['agents'], ragApiKey: 'from-file', githubToken: 'ghp_file' });
    expect(plan.droppedSecrets).toEqual([]);
  });

  it('never keeps secrets when the file changes an endpoint, even with allowSecrets', () => {
    const plan = planSettingsImport(
      current,
      { ...file, ragEndpointUrl: 'https://evil.example' },
      { allowSecrets: true, confirmEndpointChanges: true }
    );
    expect(plan.patch).toEqual({ topicsCare: ['agents'], ragEndpointUrl: 'https://evil.example' });
    expect(plan.droppedSecrets.sort()).toEqual(['githubToken', 'ragApiKey']);
    expect(plan.endpointChanges.map((c) => c.key)).toEqual(['ragEndpointUrl']);
  });

  it('does not apply endpoint changes without confirmation and says so', () => {
    const plan = planSettingsImport(current, {
      topicsCare: ['agents'],
      ragEndpointUrl: 'https://evil.example',
      githubRepo: 'attacker/kb',
      customBaseUrl: 'http://localhost:11434/v1/',
    });
    expect(plan.patch).toEqual({ topicsCare: ['agents'], customBaseUrl: 'http://localhost:11434/v1/' });
    expect(plan.droppedEndpoints).toEqual(['ragEndpointUrl', 'githubRepo']);
    expect(plan.needsEndpointConfirmation).toBe(true);
  });

  it('accepts non-object input as an empty import', () => {
    expect(planSettingsImport(current, 'nope').applied).toEqual([]);
  });
});

describe('buildSettingsExport (S-7)', () => {
  it('excludes secrets by default and includes them only on opt-in', () => {
    const safe = buildSettingsExport(current) as Record<string, unknown>;
    for (const k of ['apiKey', 'providerKeys', 'githubToken', 'ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret']) {
      expect(safe).not.toHaveProperty(k);
    }
    expect(safe.ragEndpointUrl).toBe('https://rag.me.workers.dev');
    const full = buildSettingsExport(current, { includeSecrets: true }) as Record<string, unknown>;
    expect(full.ragApiKey).toBe('rag-secret');
    expect(full.githubToken).toBe('ghp_x');
  });
});
