import { expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';
import { buildSettingsExport, planSettingsImport } from '../src/shared/settings-security';
import { connections, restorePatch, recoveryCode, sealConnections, unlockConnections } from '../src/sidepanel/connection-backup';

const settings: ExtensionSettings = {
  ...DEFAULT_SETTINGS,
  apiProvider: 'openrouter', apiKey: 'fake-openrouter', providerKeys: { custom: 'fake-custom' },
  customBaseUrl: 'https://custom.example', githubRepo: 'org/kb', githubToken: 'fake-github',
  githubAutoPush: true, ragEndpointUrl: 'https://rag.example', ragApiKey: 'fake-rag',
  ragCfAccessClientId: 'access-id', ragCfAccessClientSecret: 'fake-access',
  aiRouting: { customNodes: [{ id: 'my-node', name: 'Test', baseUrl: 'https://node.example', model: 'test', apiKey: 'fake-node' }] },
};

it('only backs up the selected connection and never includes session or unrelated settings', async () => {
  const available = connections(settings);
  expect(available).toHaveLength(5);
  const items = available.filter(x => x.kind === 'provider' && x.provider === 'openrouter');
  const code = recoveryCode();
  const box = await sealConnections('owner', items, code);
  const decoded = await unlockConnections('owner', box, code);
  expect(restorePatch(settings, decoded)).toEqual({
    providerKeys: { openrouter: 'fake-openrouter' }, apiKey: 'fake-openrouter',
  });
  const tampered = { ...box, ciphertext: (box.ciphertext[0] === 'A' ? 'B' : 'A') + box.ciphertext.slice(1) };
  await expect(unlockConnections('owner', tampered, code)).rejects.toThrow();
  await expect(sealConnections('owner', [], code)).rejects.toThrow();
});

it('treats GitHub configuration and its token as one unit and blocks server substitution', () => {
  const items = connections(settings);
  const restored = restorePatch(settings, items);
  expect(restored).toMatchObject({
    githubRepo: 'org/kb', githubToken: 'fake-github', githubAutoPush: false,
    ragApiKey: 'fake-rag', ragAutoIndex: false, ragCfAccessClientSecret: 'fake-access',
  });
  expect(restored.aiRouting?.customNodes?.[0]?.apiKey).toBe('fake-node');
  for (const patch of [{ ragEndpointUrl: 'https://other.example' }, { customBaseUrl: '' }, { aiRouting: {} }]) {
    expect(() => restorePatch({ ...settings, ...patch }, items)).toThrow('Endpoint mismatch');
  }
});

it('redacts nested node keys in ordinary settings transfers', () => {
  expect(JSON.stringify(buildSettingsExport(settings))).not.toContain('fake-');
  expect(JSON.stringify(buildSettingsExport(settings, { includeSecrets: true }))).toContain('fake-node');
  expect(JSON.stringify(planSettingsImport(settings, settings).patch)).not.toContain('fake-node');
  expect(settings.aiRouting?.customNodes?.[0]?.apiKey).toBe('fake-node');
});
