import type { ExtensionSettings } from './types';

// Keep this order for previously stored connection fingerprints.
const builtins = ['openrouter', 'gemini', 'openai', 'anthropic', 'deepseek'] as const;
type Provider = typeof builtins[number];
type Keys = Partial<Record<Provider, string>>;
type Selection = { provider: Provider; model: string };
export type ProviderSnapshot = { keys: Keys; selection: Selection | null; repair?: true };
export type ProviderStamp = { revision: number; hash: string; selected?: string; versions?: Keys };
export type ProviderRecord = ProviderSnapshot & { revision: number };
export type ProviderApply = (patch: Partial<ExtensionSettings>, expectedConnections?: string) => Promise<void>;

export async function fingerprint(value: object) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function isKey(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]{1,1024}$/.test(value);
}

// Match the Android client's accepted built-in model IDs. Custom servers are local-only.
export function isModel(provider: Provider, value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128 || /^(sk-|AIza|cm1-)/.test(value)) return false;
  return provider === 'openrouter'
    ? /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*(:[a-zA-Z0-9_-]+)?$/.test(value)
    : /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

// Earlier releases could store a direct provider model against OpenRouter. Isolate that
// one bad preference without accepting arbitrary model URLs or exposing raw model text.
function legacyOpenRouter(provider: Provider, model: unknown) {
  return provider === 'openrouter' && isModel('openai', model);
}

export function localProviders(s: ExtensionSettings): ProviderSnapshot {
  const keys: Keys = {};
  for (const p of builtins) {
    const key = s.providerKeys[p] || (p === s.apiProvider ? s.apiKey : '');
    if (key && !isKey(key)) throw new Error('provider-format');
    if (key) keys[p] = key;
  }
  const provider = s.apiProvider;
  if (provider === 'custom' || !builtins.includes(provider) || !keys[provider]) return { keys, selection: null };
  const model = provider === 'openrouter' && s.openrouterAutoFree ? 'openrouter/free' : s.apiModel;
  if (legacyOpenRouter(provider, model)) return { keys, selection: null, repair: true };
  if (!isModel(provider, model)) throw new Error('provider-format');
  return { keys, selection: { provider, model } };
}

// Guard an incoming write against changes made while the network request was pending.
// This digest is transient and never includes a custom server's key.
export function connectionVersion(s: ExtensionSettings) {
  return fingerprint([localProviders(s), s.apiProvider, s.apiModel, s.openrouterAutoFree, s.openrouterFreeOnly,
    s.aiMode, s.apiProvider === 'custom' ? null : s.apiKey]);
}

export function remoteProviders(data: ProviderRecord): ProviderRecord {
  if (!data || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
      !data.keys || typeof data.keys !== 'object' || Array.isArray(data.keys) ||
      Object.entries(data.keys).some(([p,k]) => !builtins.includes(p as Provider) || !isKey(k)))
    throw new Error('provider-format');
  const keys: Keys = {};
  for (const p of builtins) if (data.keys[p]) keys[p] = data.keys[p];
  const picked = data.selection;
  if (picked != null && (!builtins.includes(picked.provider) || !keys[picked.provider])) throw new Error('provider-format');
  if (picked && legacyOpenRouter(picked.provider, picked.model))
    return { keys, revision: data.revision, selection: null, repair: true };
  if (picked && !isModel(picked.provider, picked.model)) throw new Error('provider-format');
  return {
    keys, revision: data.revision,
    selection: picked ? { provider: picked.provider, model: picked.model } : null,
  };
}

/** Only expose the proposed model during repair. Account keys stay out of settings, exports
 * and task routing until the user confirms a still-current revision. */
export function proposeRepair(settings: ExtensionSettings, remote: ProviderRecord): Selection | null {
  const local = localProviders(settings);
  if (!local.repair && !remote.repair) return null;
  const provider = settings.apiProvider;
  if (provider === 'custom') return null;
  if (local.selection || remote.selection) return local.selection ?? remote.selection;
  const model = provider === 'openrouter' && settings.openrouterAutoFree ? 'openrouter/free' : settings.apiModel;
  if (remote.keys[provider] && isModel(provider, model)) return { provider, model };
  // Both devices can have the same legacy slashless ID. Offer a safe option, never apply it here.
  return remote.keys.openrouter || local.keys.openrouter ? { provider: 'openrouter', model: 'openrouter/free' } : null;
}

export async function keyVersions(keys: Keys) {
  const versions: Keys = {};
  for (const p of builtins) if (keys[p]) versions[p] = await fingerprint([p, keys[p]]);
  return versions;
}

export function sameProviders(a: ProviderSnapshot, b: ProviderSnapshot) {
  return builtins.every(p => a.keys[p] === b.keys[p]) && JSON.stringify(a.selection) === JSON.stringify(b.selection);
}

// Resolve keys and the selected model independently. Neither side gets silently replaced
// when both edited the same data since their last successful sync.
export async function reconcileProviders(
  settings: ExtensionSettings, remote: ProviderRecord, previous?: ProviderStamp, keep?: 'local' | 'remote',
  confirmedModel?: Selection | null, enrolling = false
) {
  const local = localProviders(settings);
  const remoteChanged = previous?.revision !== remote.revision;
  let keys: Keys = { ...local.keys };
  let selection = local.selection;
  const rollback = previous && remote.revision < previous.revision;
  // A fresh device or a cleared profile that opts back in can have a previous
  // revision but no local keys. Missing slots while disconnected are not deletions.
  if (enrolling && !rollback) {
    for (const p of builtins) if (!keys[p] && remote.keys[p]) keys[p] = remote.keys[p];
  }
  if (rollback) {
    if (!keep) throw new Error('conflict');
    if (keep === 'remote') {
      keys = { ...remote.keys };
      selection = remote.selection;
    }
  } else if (!previous || (remoteChanged && previous.versions)) {
    // Match changes per provider. Selecting one side of a conflict must not discard a
    // different provider that was edited on just one device.
    const before = previous?.versions ?? {};
    const here = await keyVersions(keys);
    const there = await keyVersions(remote.keys);
    for (const p of builtins) {
      if (here[p] === there[p] || there[p] === before[p]) continue;
      if (here[p] !== before[p]) {
        if (!keep) throw new Error('conflict');
        if (keep === 'local') continue;
      }
      if (remote.keys[p]) keys[p] = remote.keys[p];
      else delete keys[p];
    }
  } else if (remoteChanged && previous) {
    // Migrate old sync stamps that recorded one digest for all providers together.
    const localHash = await fingerprint(local.keys);
    const remoteHash = await fingerprint(remote.keys);
    if (localHash === previous.hash) keys = { ...remote.keys };
    else if (remoteHash !== previous.hash && localHash !== remoteHash) {
      if (!keep) throw new Error('conflict');
      if (keep === 'remote') keys = { ...remote.keys };
    }
  }
  if (remoteChanged && !rollback) {
    const chosen = JSON.stringify(local.selection);
    const synced = JSON.stringify(remote.selection);
    if (local.selection && remote.selection && chosen !== synced &&
        previous?.selected !== chosen && previous?.selected !== synced) {
      if (!keep) throw new Error('conflict');
      if (keep === 'remote') selection = remote.selection;
    } else if (remote.selection && (!local.selection || previous?.selected === chosen)) {
      selection = remote.selection;
    }
  }
  // An active custom server is never switched by background sync, and is never exported.
  if (!local.selection && !selection) selection = remote.selection;
  if (confirmedModel) selection = confirmedModel;
  if (selection && !keys[selection.provider]) selection = null;
  const patch: Partial<ExtensionSettings> = {};
  for (const p of builtins) if (keys[p] !== local.keys[p]) {
    (patch.providerKeys ??= {})[p] = keys[p] ?? '';
    // Re-select the current provider to refresh the legacy single-key field as well.
    if (settings.apiProvider === p) patch.apiProvider = p;
  }
  if (selection && settings.apiProvider !== 'custom' &&
      (!settings.apiKey || JSON.stringify(selection) !== JSON.stringify(local.selection))) {
    patch.apiProvider = selection.provider;
    patch.apiModel = selection.model;
    if (selection.provider === 'openrouter') patch.openrouterAutoFree = selection.model === 'openrouter/free';
  }
  return { next: { keys, selection }, patch };
}
