import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectionVersion, localProviders, remoteProviders, reconcileProviders, fingerprint,
  type ProviderRecord, type ProviderSnapshot,
} from '../src/shared/account-providers';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../src/shared/types';
import { loadSettings, saveSettings, SETTINGS_STORAGE_KEY } from '../src/background/services/settings-store';
import { syncProviders } from '../src/sidepanel/account-sync';
import { resolveTaskSettings } from '../src/shared/ai-routing';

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
    for (const invalid of ['custom/extra/name', 'org/a b', 'sk-test/model', 'a/'.padEnd(129, 'x')])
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

  it('restores a cleared device on an explicit reconnect without deleting the encrypted account copy', async () => {
    const { state, sync, account } = vault();
    await sync();
    const saved = structuredClone(account);
    await saveSettings({ apiKey: '', providerKeys: { openai: '' } });
    expect((await loadSettings()).apiKey).toBe('');
    state.enrollingAI = true;
    expect(await sync()).toEqual({ count: 1 });
    expect(await loadSettings()).toMatchObject({ apiKey: 'first', providerKeys: { openai: 'first', custom: 'private' } });
    expect(account).toEqual(saved);
    expect(state.enrollingAI).toBeUndefined();
  });

  it('restores missing slots on reconnect while keeping unrelated local and account choices', async () => {
    const { state, sync, account } = vault();
    await sync();
    state.enrollingAI = true;
    await saveSettings({ apiKey: '', providerKeys: { openai: '', gemini: 'another' } });
    account.keys.anthropic = 'remote';
    account.revision++;
    await sync();
    expect(account.keys).toEqual({ openai: 'first', anthropic: 'remote', gemini: 'another' });
    expect((await loadSettings()).providerKeys).toMatchObject({ openai: 'first', anthropic: 'remote', gemini: 'another' });
  });

  it('does not silently accept an older account revision on reconnect', async () => {
    const { state, sync, account } = vault();
    await sync();
    state.enrollingAI = true;
    account.revision = 0;
    account.keys = {};
    account.selection = null;
    const review = await sync();
    expect(review.version).toBeTruthy();
    expect(state.enrollingAI).toBe(true);
    expect((await loadSettings()).apiKey).toBe('first');
    expect(account.keys).toEqual({});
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

  it('keeps new keys in the vault until confirmation without disrupting existing keys', async () => {
    const legacy = { provider: 'openrouter', model: 'gpt-4.1-mini' } as const;
    const { account, state, sync } = vault({ keys: { openrouter: 'router', gemini: 'different' }, selection: legacy, revision: 3 });
    const first = await sync();
    expect(first.repair).toBe(true);
    expect((await loadSettings()).apiProvider).toBe('openai');
    const current = await loadSettings();
    expect(current.providerKeys).toEqual(initial.providerKeys);
    expect(current.apiKey).toBe('first');
    expect((await resolveTaskSettings(current, 'chapters')).settings.apiKey).toBe('first');
    expect(JSON.stringify(first)).not.toContain('different');
    expect(account.keys.openai).toBeUndefined();
    expect(account.selection).toEqual(legacy);
    expect(state.ai).toBeUndefined();
    account.revision++;
    if (!first.repair) throw new Error('expected a choice');
    const changed = await sync({ ...first, repair: true });
    expect(changed.repair).toBe(true);
    expect(account.revision).toBe(4);
    if (!changed.repair) throw new Error('stale choice accepted');
    await sync({ ...changed, repair: true });
    expect(account.selection).toEqual(selected);
    expect(account.keys).toEqual({ openrouter: 'router', gemini: 'different', openai: 'first' });
    expect((await loadSettings()).providerKeys).toEqual({ ...account.keys, custom: 'private' });
    expect(await sync()).toEqual({ count: 3 });
    expect(account.revision).toBe(5);
  });

  it('cannot use a pending restore via task overrides or fallback until the model is confirmed', async () => {
    const { account, sync } = vault({ keys: { openrouter: 'router' },
      selection: { provider: 'openrouter', model: 'gpt-4.1-mini' }, revision: 1 });
    await saveSettings({ apiProvider: 'openrouter', apiModel: 'openrouter/free', apiKey: '', aiRouting: { routes: {
      chapters: { provider: 'openrouter', model: 'org/model:free' }, deepScan: { nodeId: 'offline' },
    } } });
    const result = await sync();
    expect(result.repair).toBe(true);
    const pending = await loadSettings();
    expect(pending.apiKey).toBe('');
    expect(pending.providerKeys.openrouter).toBeFalsy();
    const routed = await resolveTaskSettings(pending, 'chapters');
    expect(routed.settings.apiModel).toBe('org/model:free');
    expect(routed.settings.apiKey).toBe('');
    const fallback = await resolveTaskSettings(pending, 'deepScan');
    expect(fallback.fellBack).toBe(true);
    expect(fallback.settings.apiKey).toBe('');
    expect(await sync()).toEqual(result);
    expect(account.revision).toBe(1);
    if (!result.repair) throw new Error('expected repair');
    await sync({ ...result, repair: true });
    expect(account.selection).toEqual({ provider: 'openrouter', model: 'openrouter/free' });
    const saved = await loadSettings();
    expect(saved.apiKey).toBe('router');
    expect((await resolveTaskSettings(saved, 'chapters')).settings.apiKey).toBe('router');
    expect(await sync()).toEqual({ count: 2 });
    expect(account.keys).toEqual({ openai: 'first', openrouter: 'router' });
    expect(account.revision).toBe(2);
  });

  it('offers a model when both saved preferences are invalid and waits for explicit confirmation', async () => {
    const { account, sync } = vault({ keys: { openrouter: 'router' },
      selection: { provider: 'openrouter', model: 'gpt-4.1-mini' }, revision: 1 });
    await saveSettings({ apiProvider: 'openrouter', apiModel: 'gpt-4.1-mini', openrouterAutoFree: false, apiKey: 'router' });
    const review = await sync();
    if (!review.repair) throw new Error('expected repair');
    expect(review.selected).toEqual({ provider: 'openrouter', model: 'openrouter/free' });
    expect((await loadSettings()).apiModel).toBe('gpt-4.1-mini');
    expect(account.revision).toBe(1);
    await sync({ ...review, repair: true });
    expect((await loadSettings()).openrouterAutoFree).toBe(true);
    expect(account.selection).toEqual(review.selected);
    expect(account.keys).toEqual({ openai: 'first', openrouter: 'router' });
  });

  it('never replaces an active route during repair or bypasses a same-provider conflict', async () => {
    const { account, sync } = vault({ keys: { openrouter: 'incoming', gemini: 'another' },
      selection: { provider: 'openrouter', model: 'old-model' }, revision: 1 });
    await saveSettings({ providerKeys: { openrouter: 'already-set' }, aiRouting: { routes: {
      chapters: { provider: 'openrouter', model: 'org/model:free' },
    } } });
    const review = await sync();
    if (!review.repair) throw new Error('expected repair');
    const conflict = await sync({ ...review, repair: true });
    if (!conflict.confirmedRepair) throw new Error('expected key conflict');
    const current = await loadSettings();
    expect((await resolveTaskSettings(current, 'chapters')).settings.apiKey).toBe('already-set');
    expect(current.providerKeys.gemini).toBeUndefined();
    expect(account.revision).toBe(1);
    await sync({ ...conflict, repair: true, keep: 'local' });
    expect(account.keys).toEqual({ openrouter: 'already-set', gemini: 'another', openai: 'first' });
    expect(account.selection).toEqual(selected);
    expect(await sync()).toEqual({ count: 3 });
    expect(account.revision).toBe(2);
  });

  it('leaves custom settings untouched while the account model needs review', async () => {
    const { account, sync } = vault({ keys: { openrouter: 'router' },
      selection: { provider: 'openrouter', model: 'old-model' }, revision: 1 });
    await saveSettings({ apiProvider: 'custom', apiKey: 'private' });
    const before = await loadSettings();
    const review = await sync();
    expect(review).toMatchObject({ repair: true, selected: null });
    expect(await loadSettings()).toEqual(before);
    expect(account.revision).toBe(1);
  });

  it('only activates a previously pending key after Android confirms a valid model', async () => {
    const { account, sync } = vault({ keys: { openrouter: 'router' },
      selection: { provider: 'openrouter', model: 'old-model' }, revision: 1 });
    await saveSettings({ apiProvider: 'openrouter', apiModel: 'openrouter/free', apiKey: '' });
    expect((await sync()).repair).toBe(true);
    expect((await loadSettings()).providerKeys.openrouter).toBeFalsy();
    account.selection = { provider: 'openrouter', model: 'org/name:free' };
    account.revision++;
    await sync();
    expect((await loadSettings()).apiModel).toBe('org/name:free');
    expect((await loadSettings()).apiKey).toBe('router');
    expect(account.keys).toEqual({ openai: 'first', openrouter: 'router' });
    await sync();
    expect(account.revision).toBe(3);
  });

  it('allows explicit repair from a valid account selection when the browser has a slashless router ID', async () => {
    await saveSettings({ apiProvider: 'openrouter', apiModel: 'gpt-4.1-mini', openrouterAutoFree: false, apiKey: 'router' });
    const { sync, account } = vault({ keys: { openai: 'first' }, selection: selected, revision: 1 });
    const result = await sync();
    if (!result.repair) throw new Error('expected repair');
    expect(result.selected).toEqual(selected);
    expect((await loadSettings()).apiProvider).toBe('openrouter');
    expect(account.revision).toBe(1);
    await sync({ ...result, repair: true });
    expect((await loadSettings()).apiProvider).toBe('openai');
    expect((await loadSettings()).apiKey).toBe('first');
    expect(account.keys.openrouter).toBe('router');
  });

  it('keeps the legacy preference untouched if the selected key disappeared from the vault', async () => {
    const { sync, account } = vault();
    await sync();
    account.keys = { openrouter: 'router' };
    account.selection = { provider: 'openrouter', model: 'old-model' };
    account.revision++;
    const review = await sync();
    if (!review.repair) throw new Error('expected repair');
    const unresolved = await sync({ ...review, repair: true });
    expect(unresolved).toMatchObject({ repair: true, selected: null });
    expect(account.selection.model).toBe('old-model');
    expect(account.revision).toBe(2);
  });

  it('rejects a stale repair choice after a local key or model edit', async () => {
    const { sync, account } = vault({ keys: { openrouter: 'router' },
      selection: { provider: 'openrouter', model: 'old-model' }, revision: 1 });
    const result = await sync();
    if (!result.repair) throw new Error('expected repair');
    await saveSettings({ apiModel: 'new-model' });
    expect((await sync({ ...result, repair: true })).repair).toBe(true);
    expect(account.revision).toBe(1);
  });

  it('uses a router model after an explicit OAuth connection and preserves a valid router selection on reconnect', async () => {
    const { openrouterHandlers } = await import('../src/background/handlers/openrouter');
    Object.assign(chrome, { identity: { getRedirectURL: () => 'https://unit.chromiumapp.org/openrouter',
      launchWebAuthFlow: async () => 'https://unit.chromiumapp.org/openrouter?code=unit' } });
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      return Response.json(url.endsWith('/auth/keys') ? { key: 'router' } : { data: {} });
    });
    const first = (await openrouterHandlers.OPENROUTER_OAUTH_CONNECT()).settings;
    expect(first).toMatchObject({ apiProvider: 'openrouter', apiModel: 'openrouter/free', openrouterAutoFree: true, apiKey: 'router' });
    expect(first.providerKeys.openai).toBe('first');
    await saveSettings({ apiModel: 'org/specific-model', openrouterAutoFree: false });
    const again = (await openrouterHandlers.OPENROUTER_OAUTH_CONNECT()).settings;
    expect(again).toMatchObject({ apiModel: 'org/specific-model', openrouterAutoFree: false });
    expect(calls.some(url => url.includes('/completions'))).toBe(false);
  });

  it('rejects an invalid local router model before any provider or catalog call', async () => {
    const { runAi } = await import('../src/background/services/ai');
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    const settings = { ...initial, apiProvider: 'openrouter' as const, openrouterAutoFree: false };
    await expect(runAi(settings, 'test', false)).rejects.toThrow('valid OpenRouter model');
    expect(network).not.toHaveBeenCalled();
  });
});
