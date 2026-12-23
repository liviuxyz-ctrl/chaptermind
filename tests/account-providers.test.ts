import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectionVersion, localProviders, remoteProviders, reconcileProviders, fingerprint,
  type ProviderRecord, type ProviderSnapshot,
} from '../src/shared/account-providers';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';
import { loadSettings, saveSettings, SETTINGS_STORAGE_KEY } from '../src/background/services/settings-store';
import { syncProviders } from '../src/sidepanel/account-sync';

vi.mock('../src/sidepanel/messaging', () => ({
  sendMessage: async () => ({ settings: await loadSettings() }),
}));

const selected = { provider: 'openai', model: 'gpt-4.1-mini' } as const;
const initial: ExtensionSettings = {
  ...DEFAULT_SETTINGS, apiProvider: selected.provider, apiModel: selected.model,
  apiKey: 'first', providerKeys: { openai: 'first', custom: 'private' },
};
const idle = () => {};

function vault(initial: ProviderRecord = { keys: {}, selection: null, revision: 0 }) {
  const account = structuredClone(initial);
  const call = Object.assign(async (op: string, values: object = {}) => {
    if (op === 'providers') return structuredClone(account);
    if (op !== 'setProviders') throw new Error('unexpected operation');
    const proposed = values as ProviderRecord;
    if (proposed.revision !== account.revision) throw new Error('Sync 409');
    Object.assign(account, remoteProviders({ ...proposed, revision: account.revision + 1 }));
    return { revision: account.revision };
  }, { check: async () => {} });
  const state: Parameters<typeof syncProviders>[1] = { enabled: true, items: {} };
  const apply = async (patch: Partial<ExtensionSettings>, expectedConnections?: string) => {
    await saveSettings(patch, { expectedConnections });
  };
  return {
    account, state, call, apply,
    sync: (choice?: Parameters<typeof syncProviders>[4]) => syncProviders(call, state, idle, apply, choice),
  };
}

beforeEach(() => {
  const data = { [SETTINGS_STORAGE_KEY]: structuredClone(initial) };
  vi.stubGlobal('chrome', {
    storage: { local: { get: async () => structuredClone(data),
      set: async (change: object) => { Object.assign(data, structuredClone(change)); } } },
    runtime: { sendMessage: async () => {} }, tabs: { query: async () => [] },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('account AI connections', () => {
  it('only exports built-ins, normalizes auto-free and leaves custom routing alone', async () => {
    const settings = { ...initial, apiProvider: 'custom' as const, apiKey: 'private' };
    expect(localProviders(settings)).toEqual({ keys: { openai: 'first' }, selection: null });
    const or = { ...initial, apiProvider: 'openrouter' as const, apiKey: 'router', openrouterAutoFree: true };
    expect(localProviders(or).selection).toEqual({ provider: 'openrouter', model: 'openrouter/free' });
    const result = await reconcileProviders(settings, { revision: 1, keys: { openai: 'first' }, selection: selected });
    expect(result.patch).toEqual({});
    expect(result.next.selection).toEqual(selected);
  });

  it('accepts Android model IDs, rejects endpoints, raw key-like IDs and selections without a key', () => {
    const provider = 'openrouter';
    const record = (model: string) => ({ keys: { openrouter: 'value' }, revision: 1, selection: { provider, model } } as ProviderRecord);
    expect(remoteProviders(record('org/name-v1.2:free')).selection?.model).toBe('org/name-v1.2:free');
    for (const invalid of ['no-slash', 'custom/extra/name', 'org/a b', 'sk-test/model', 'a/'.padEnd(129, 'x')])
      expect(() => remoteProviders(record(invalid))).toThrow('provider-format');
    expect(() => remoteProviders({ revision: 1, keys: {}, selection: selected })).toThrow('provider-format');
    expect(() => remoteProviders({ revision: 1, keys: { openai: 'with space' }, selection: selected })).toThrow();
    expect(() => remoteProviders({ revision: 1, keys: { openai: 'first' }, selection: { ...selected, model: 'org/model' } })).toThrow();
  });

  it('sends all five providers, receives a replacement and model, and converges without a second write', async () => {
    await saveSettings({ providerKeys: { deepseek: 'd', anthropic: 'a', gemini: 'g', openrouter: 'r' } });
    const { account, state, sync } = vault();
    expect(await sync()).toEqual({ count: 5 });
    expect(account).toEqual({ revision: 1, keys: { openai: 'first', deepseek: 'd', anthropic: 'a', gemini: 'g', openrouter: 'r' }, selection: selected });
    expect(JSON.stringify(state)).not.toContain('first');
    account.keys.openai = 'second';
    account.selection = { ...selected, model: 'gpt-4.1' };
    account.revision++;
    await sync();
    const settings = await loadSettings();
    expect(settings.apiKey).toBe('second');
    expect(settings.providerKeys.openai).toBe('second');
    expect(settings.providerKeys.custom).toBe('private');
    expect(settings.apiModel).toBe('gpt-4.1');
    await sync();
    expect(account.revision).toBe(2);
  });

  it('merges independent provider edits and removes a deleted active key from both settings fields', async () => {
    const { account, sync } = vault();
    await sync();
    await saveSettings({ providerKeys: { gemini: 'new-local' } });
    account.keys.anthropic = 'new-remote';
    account.revision++;
    expect(await sync()).toEqual({ count: 3 });
    expect(account.keys.gemini).toBe('new-local');
    expect((await loadSettings()).providerKeys.anthropic).toBe('new-remote');
    delete account.keys.openai;
    account.selection = null;
    account.revision++;
    await sync();
    const settings = await loadSettings();
    expect(settings.apiKey).toBe('');
    expect(settings.providerKeys.openai).toBe('');
    await sync();
    expect(account.keys.openai).toBeUndefined();
  });

  it('protects the first configured model and accepts only a current conflict choice', async () => {
    const selection = { ...selected, model: 'gpt-4.1' };
    const { account, sync } = vault({ revision: 2, keys: { openai: 'first' }, selection });
    const first = await sync();
    if (!first.version) throw new Error('expected a choice');
    expect((await loadSettings()).apiModel).toBe(selected.model);
    account.revision++;
    const changed = await sync({ ...first, keep: 'remote' });
    if (!changed.version) throw new Error('stale choice accepted');
    expect((await loadSettings()).apiModel).toBe(selected.model);
    await sync({ ...changed, keep: 'remote' });
    expect((await loadSettings()).apiModel).toBe(selection.model);
    expect(account.revision).toBe(3);
  });

  it('resolves a same-provider conflict without losing unrelated keys or exposing key material', async () => {
    const { account, sync } = vault({ revision: 1, selection: selected, keys: { openai: 'different', gemini: 'g' } });
    const result = await sync();
    if (!result.version) throw new Error('expected a choice');
    expect(result.details).not.toContain('different');
    expect(result.details).not.toContain('first');
    await sync({ ...result, keep: 'local' });
    expect(account.keys).toEqual({ openai: 'first', gemini: 'g' });
    expect((await loadSettings()).providerKeys.gemini).toBe('g');
  });

  it('updates from an old aggregate stamp without changing custom settings', async () => {
    const prior: ProviderSnapshot = localProviders(initial);
    const old = { hash: await fingerprint(prior.keys), selected: JSON.stringify(prior.selection), revision: 1 };
    const plan = await reconcileProviders(initial, { keys: { openai: 'changed' }, revision: 2, selection: selected }, old);
    expect(plan.patch).toEqual({ providerKeys: { openai: 'changed' }, apiProvider: 'openai' });
  });

  it('serializes competing saves and never overwrites a newer edit with a stale account snapshot', async () => {
    const expectedConnections = await connectionVersion(initial);
    const edit = saveSettings({ apiKey: 'edited' });
    const overwrite = saveSettings({ apiKey: 'old' }, { expectedConnections });
    await expect(overwrite).rejects.toThrow('conflict');
    await edit;
    expect((await loadSettings()).apiKey).toBe('edited');
    expect((await saveSettings({ apiModel: 'gpt-4.1' })).apiModel).toBe('gpt-4.1');
  });

  it('detects an edit made during upload on the next sync instead of stamping it clean', async () => {
    const { account, call, sync, state, apply } = vault();
    const delayed = Object.assign(async (op: string, values?: object) => {
      if (op === 'setProviders') await saveSettings({ apiKey: 'late' });
      return call(op, values);
    }, { check: call.check });
    await syncProviders(delayed, state, idle, apply);
    expect(account.keys.openai).toBe('first');
    await sync();
    expect(account.keys.openai).toBe('late');
  });
});
