import type { AiProvider, ExtensionSettings } from '../shared/types';
import { isEnvelope, type Envelope } from '../shared/backup-envelope';

// No generic settings object, device permissions, sessions or sync flags in this payload.
const providers: Record<AiProvider, string> = {
  openrouter: 'OpenRouter', gemini: 'Gemini', openai: 'OpenAI',
  anthropic: 'Anthropic', deepseek: 'DeepSeek', custom: 'Custom AI server',
};
export type Connection =
  | { kind: 'github'; repo: string; branch: string; folder: string; token: string }
  | { kind: 'provider'; provider: AiProvider; key: string; url: string }
  | { kind: 'worker'; url: string; key: string; accessId: string; accessSecret: string }
  | { kind: 'node'; id: string; url: string; key: string };

export function connections(s: ExtensionSettings): Connection[] {
  const result: Connection[] = [];
  if (s.githubToken || s.githubRepo) result.push({
    kind: 'github', repo: s.githubRepo, branch: s.githubBranch, folder: s.githubFolder, token: s.githubToken,
  });
  for (const provider of Object.keys(providers) as AiProvider[]) {
    const key = s.providerKeys[provider] || (provider === s.apiProvider ? s.apiKey : '');
    if (key) result.push({ kind: 'provider', provider, key, url: provider === 'custom' ? s.customBaseUrl : '' });
  }
  if (s.ragApiKey || s.ragCfAccessClientId || s.ragCfAccessClientSecret) result.push({
    kind: 'worker', url: s.ragEndpointUrl, key: s.ragApiKey,
    accessId: s.ragCfAccessClientId, accessSecret: s.ragCfAccessClientSecret,
  });
  for (const node of s.aiRouting?.customNodes ?? []) {
    if (node.apiKey) result.push({ kind: 'node', id: node.id, url: node.baseUrl, key: node.apiKey });
  }
  return result;
}

function host(url: string) {
  try { return new URL(url).host; } catch { return 'unconfigured server'; }
}

export function connectionLabel(c: Connection) {
  if (c.kind === 'github') {
    const repo = /^[\w.-]+\/[\w.-]+$/.test(c.repo) ? c.repo : 'repository';
    return 'GitHub · ' + repo + ', branch, folder' + (c.token ? ' & token' : '');
  }
  if (c.kind === 'worker') return 'Search & Cloudflare Access · ' + host(c.url);
  if (c.kind === 'node') return 'AI node · ' + host(c.url);
  return providers[c.provider] + (c.url ? ' · ' + host(c.url) : ' API key');
}

function validConnection(c: Connection): boolean {
  if (!c || typeof c !== 'object') return false;
  const fields = c.kind === 'github' ? ['repo', 'branch', 'folder', 'token']
    : c.kind === 'worker' ? ['url', 'key', 'accessId', 'accessSecret']
    : c.kind === 'node' ? ['id', 'url', 'key']
    : c.kind === 'provider' && Object.hasOwn(providers, c.provider) ? ['provider', 'url', 'key'] : [];
  return fields.length > 0 && Object.keys(c).length === fields.length + 1 &&
    fields.every(k => typeof (c as Record<string, unknown>)[k] === 'string');
}

// Never pair an imported secret with a different endpoint, or enable automatic uploads.
export function restorePatch(current: ExtensionSettings, selected: Connection[]): Partial<ExtensionSettings> {
  const patch: Partial<ExtensionSettings> = {};
  if (!selected.length || !selected.every(validConnection)) throw new Error('Invalid snapshot');
  for (const c of selected) {
    if (c.kind === 'github') {
      patch.githubRepo = c.repo;
      patch.githubBranch = c.branch;
      patch.githubFolder = c.folder;
      patch.githubToken = c.token;
      patch.githubAutoPush = false;
    } else if (c.kind === 'provider') {
      if (c.provider === 'custom' && (!c.url || c.url !== current.customBaseUrl)) throw new Error('Endpoint mismatch');
      (patch.providerKeys ??= {})[c.provider] = c.key;
      if (current.apiProvider === c.provider) patch.apiKey = c.key;
    } else if (c.kind === 'worker') {
      if (!c.url || c.url !== current.ragEndpointUrl) throw new Error('Endpoint mismatch');
      patch.ragApiKey = c.key;
      patch.ragCfAccessClientId = c.accessId;
      patch.ragCfAccessClientSecret = c.accessSecret;
      patch.ragAutoIndex = false;
    } else {
      const routing = patch.aiRouting ?? current.aiRouting;
      const matches = routing?.customNodes?.filter(n => n.baseUrl === c.url);
      if (!c.url || matches?.length !== 1) throw new Error('Endpoint mismatch');
      patch.aiRouting = { ...routing, customNodes: routing?.customNodes?.map(n =>
        n.baseUrl === c.url ? { ...n, apiKey: c.key } : n) };
    }
  }
  return patch;
}

const encode = (a: Uint8Array) => btoa(String.fromCharCode(...a))
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = (s: string) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const utf8 = new TextEncoder();
const context = (owner: string) => utf8.encode('chaptermind/connections/v1/' + owner);

export function recoveryCode() {
  return 'cm1-' + encode(crypto.getRandomValues(new Uint8Array(32)));
}

async function importKey(code: string) {
  if (!/^cm1-[\w-]{43}$/.test(code)) throw new Error('Invalid code');
  const bytes = decode(code.slice(4));
  if (encode(bytes) !== code.slice(4)) throw new Error('Invalid code');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealConnections(owner: string, selected: Connection[], code: string): Promise<Envelope> {
  if (!owner || !selected.length || !selected.every(validConnection)) throw new Error('Invalid snapshot');
  const data = utf8.encode(JSON.stringify(selected));
  if (data.length > 36848) throw new Error('Snapshot too large');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context(owner) },
    await importKey(code), data);
  return { version: 1, iv: encode(iv), ciphertext: encode(new Uint8Array(sealed)) };
}

export async function unlockConnections(owner: string, envelope: Envelope, code: string): Promise<Connection[]> {
  if (!owner || !isEnvelope(envelope)) throw new Error('Invalid backup');
  const plain = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: decode(envelope.iv), additionalData: context(owner),
  }, await importKey(code), decode(envelope.ciphertext));
  const data = JSON.parse(new TextDecoder().decode(plain));
  if (!Array.isArray(data) || !data.length || !data.every(validConnection)) throw new Error('Invalid backup');
  return data;
}
