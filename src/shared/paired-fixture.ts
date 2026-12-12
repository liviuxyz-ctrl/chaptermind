/** CM-178 experiment only. No transport, setup UI or production caller.
 * A trusted fixture owns provisioning. Each new grant has a fresh installation
 * id, never reused after disconnect. Only this module removes a grant. */
import { importChannel } from './channel';

type Post = (url: string, init: RequestInit) => Promise<Response>;

export interface FixtureGrant {
  readonly granted: true;
  readonly id: string;
  readonly origin: string;
  readonly channelId: string;
  readonly runId: string;
  readonly port: number;
  readonly serverPublicKey: string;
  readonly signingKey: CryptoKey;
}

export interface FixtureStore {
  read(id: string): Promise<FixtureGrant | undefined>;
  remove(id: string): Promise<void>;
}

const scheme = { name: 'ECDSA', hash: 'SHA-256' };
const encoder = new TextEncoder();
const encode = (fields: unknown[]) => encoder.encode(JSON.stringify(fields));
const hex = /^[0-9a-f]{32}$/;
const limit = 64 * 1024;
const check: (ok: unknown) => asserts ok = ok => {
  if (!ok) throw new Error('Paired fixture unavailable');
};

function base64url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decode(value: unknown, length: number) {
  check(typeof value === 'string' && value.length === Math.ceil(length * 4 / 3) && /^[\w-]+$/.test(value));
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  check(bytes.length === length && base64url(bytes.buffer) === value);
  return bytes;
}

// Do not allocate an unbounded response even if Content-Length is absent or false.
async function envelope(response: Response, endpoint: string) {
  check(response.status === 200 && !response.redirected && (!response.url || response.url === endpoint));
  check(/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? ''));
  const length = response.headers.get('content-length');
  check(length === null || (/^\d+$/.test(length) && Number(length) < limit));
  check(response.body);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(size + value.length < limit);
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
  check(data && Object.keys(data).length === 2 && Object.hasOwn(data, 'snapshot') && Object.hasOwn(data, 'signature'));
  return data;
}

function binding(grant: FixtureGrant | undefined, id: string) {
  check(grant?.granted === true && grant.id === id && grant.origin === location.origin &&
    /^chrome-extension:\/\/[a-p]{32}$/.test(grant.origin) &&
    typeof grant.channelId === 'string' && /^UC[\w-]{22}$/.test(grant.channelId) &&
    typeof grant.runId === 'string' && /^[A-Za-z0-9]{6}$/.test(grant.runId) &&
    Number.isInteger(grant.port) && grant.port > 1023 && grant.port <= 65535);
  const key = grant.signingKey;
  check(key.type === 'private' && !key.extractable && key.algorithm.name === 'ECDSA' &&
    (key.algorithm as EcKeyAlgorithm).namedCurve === 'P-256' && key.usages.includes('sign'));
  return JSON.stringify([grant.origin, grant.id, grant.channelId, grant.runId, grant.port, grant.serverPublicKey]);
}

async function exchange(grant: FixtureGrant, post: Post, signal: AbortSignal) {
  const { origin, id, runId, channelId, signingKey, port } = grant;
  const server = await crypto.subtle.importKey('spki', decode(grant.serverPublicKey, 91),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const issuedAt = Date.now();
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  check(nonce !== id && Number.isSafeInteger(issuedAt) && Number.isSafeInteger(issuedAt + 5_000) && issuedAt > 0);
  const fields = [origin, id, issuedAt, nonce];
  const signature = base64url(await crypto.subtle.sign(scheme, signingKey, encode(['cm.local.request.v1', ...fields])));
  const endpoint = 'http://127.0.0.1:' + port + '/v1/paired/snapshot';
  signal.throwIfAborted();
  const response = await post(endpoint, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ id, issuedAt, nonce, signature }), signal,
  });
  const reply = await envelope(response, endpoint);
  check(reply.snapshot?.channelId === channelId);
  check(await crypto.subtle.verify(scheme, server, decode(reply.signature, 64),
    encode(['cm.local.response.v1', ...fields, runId, reply.snapshot])));
  const elapsed = Date.now() - issuedAt;
  check(elapsed >= 0 && elapsed <= 5_000);
  return new File([JSON.stringify(reply.snapshot)], 'fixture.json');
}

export function pairedFixture(id: string, store: FixtureStore, post: Post, timeout = 5_000) {
  check(typeof id === 'string' && hex.test(id) && Number.isInteger(timeout) && timeout > 0 && timeout <= 5_000);
  const lock = 'cm.fixture.' + id;
  let active: AbortController | undefined;
  let pending: Promise<boolean> | undefined;

  async function pull() {
    // Separate tabs skip overlapping wakes. Disconnect can always take the
    // grant lock during network I/O. Import and revocation serialize at commit.
    return navigator.locks.request(lock + '.wake', { ifAvailable: true }, async held => {
      if (!held) return false;
      const grant = await store.read(id);
      check(grant);
      const pin = binding(grant, id);
      const controller = new AbortController();
      active = controller;
      const deadline = performance.now() + timeout;
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const dispatch: Post = async (url, init) => {
          // A peer may have disconnected during key import or signing.
          const { response } = await navigator.locks.request(lock, async () => {
            check(binding(await store.read(id), id) === pin);
            controller.signal.throwIfAborted();
            return { response: post(url, init) };
          });
          return response;
        };
        // Only the winner can reach importChannel, even with a transport that ignores abort.
        const file = await Promise.race([
          exchange(grant, dispatch, controller.signal),
          new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('Read cancelled')))),
        ]);
        check(binding(await store.read(id), id) === pin);
        const signal = controller.signal;
        return await importChannel(file, {
          signal,
          commit: async write => navigator.locks.request(lock, { signal }, async () => {
            check(binding(await store.read(id), id) === pin);
            check(performance.now() < deadline);
            return write();
          }),
        });
      } finally {
        clearTimeout(timer);
        active = undefined;
        controller.abort();
      }
    });
  }

  return {
    wake() {
      return pending ??= pull().finally(() => { pending = undefined; });
    },
    async disconnect() {
      active?.abort();
      return navigator.locks.request(lock, () => store.remove(id));
    },
  };
}
