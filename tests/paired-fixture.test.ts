import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadChannel, saveDecision } from '../src/shared/channel';
import { pairedFixture, type FixtureGrant } from '../src/shared/paired-fixture';
import { revisionOf } from '../src/shared/discovery/protocol';

const channelId = 'UC' + 'a'.repeat(22);
const origin = 'chrome-extension://' + 'b'.repeat(32);
const id = '1'.repeat(32);
const runId = 'abc123';
const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
const generate = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const encode = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const pub = async (keys: CryptoKeyPair) => base64(await crypto.subtle.exportKey('spki', keys.publicKey));

let server: CryptoKeyPair;
let client: CryptoKeyPair;
let grant: FixtureGrant | undefined;
const store = {
  async read(key: string) { return key === id ? structuredClone(grant) : undefined; },
  async remove(key: string) { expect(key).toBe(id); grant = undefined; },
};
let db: Record<string, unknown>;
const storage = {
  async get(key: string) { return { [key]: structuredClone(db[key]) }; },
  async set(data: Record<string, unknown>) { Object.assign(db, structuredClone(data)); },
};

beforeEach(async () => {
  db = {};
  server = await generate();
  client = await generate();
  grant = { id, origin, runId, channelId, granted: true, port: 45678,
    serverPublicKey: await pub(server), signingKey: client.privateKey };
  vi.stubGlobal('location', { origin });
  vi.stubGlobal('chrome', { storage: { local: storage }, runtime: { getURL: (file: string) => origin + '/' + file } });
  vi.stubGlobal('fetch', async (url: string) => {
    expect(url).toBe(origin + '/discovery-snapshot.json');
    return Response.json(null);
  });
  const held = new Map<string, Promise<void>>();
  vi.stubGlobal('navigator', { locks: {
    async request(name: string, ...args: unknown[]) {
      const callback = args.at(-1) as (lock: unknown) => Promise<unknown>;
      const prior = held.get(name);
      if (prior && args.length === 2 && (args[0] as LockOptions).ifAvailable) return callback(null);
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      held.set(name, waiting);
      await prior;
      try { return await callback({ name }); } finally {
        if (held.get(name) === waiting) held.delete(name);
        release();
      }
    },
  } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function snapshot() {
  const observedAt = '2026-12-11T00:00:00.000Z';
  const event = { itemId: 'cmPilot0001', feedId: 'youtube:' + channelId, publisherId: channelId,
    kind: 'video' as const, publishedAt: observedAt, observedAt, title: 'Paper harbor', description: null,
    canonicalUrl: 'https://www.youtube.com/watch?v=cmPilot0001', generation: 1, seq: 1 };
  return { schema: 'chaptermind.channel.v1', channelId, observedAt,
    events: [{ ...event, revision: await revisionOf(event) }] };
}

const nonces = new Set<string>();
async function reply(init: RequestInit, data: unknown, mutate?: (fields: unknown[]) => void) {
  const request = JSON.parse(String(init.body));
  expect(Object.keys(request)).toEqual(['id', 'issuedAt', 'nonce', 'signature']);
  expect(request.id).toBe(id);
  expect(request.nonce).toMatch(/^[a-f0-9]{32}$/);
  expect(nonces.has(request.nonce)).toBe(false);
  nonces.add(request.nonce);
  const fields = [origin, id, request.issuedAt, request.nonce];
  expect(await crypto.subtle.verify(algorithm, client.publicKey,
    Uint8Array.from(atob(request.signature.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)),
    encode(['cm.local.request.v1', ...fields]))).toBe(true);
  const signed = ['cm.local.response.v1', ...fields, runId, data];
  mutate?.(signed);
  const signature = base64(await crypto.subtle.sign(algorithm, server.privateKey, encode(signed)));
  return Response.json({ snapshot: data, signature });
}

it('coalesces overlapping wakes and keeps the existing import, coverage and decision guards', async () => {
  const initial = await snapshot();
  const recovered = { ...initial, schema: 'chaptermind.channel.v2', missedSlots: 2, lastMissedAfterSeq: 1 };
  let data: unknown = recovered;
  const post = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(url).toBe('http://127.0.0.1:45678/v1/paired/snapshot');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
    return reply(init!, data);
  });
  const one = pairedFixture(id, store, post);
  const two = pairedFixture(id, store, post);
  expect(await Promise.all([one.wake(), one.wake(), two.wake()])).toEqual([true, true, false]);
  expect(post).toHaveBeenCalledTimes(1);
  const item = (await loadChannel('dev'))!.items[0]!;
  await saveDecision('dev', item.itemId, item.revision, 'known', item.seq);
  expect(await one.wake()).toBe(false);
  data = initial;
  await expect(one.wake()).rejects.toThrow();
  expect(await loadChannel('dev')).toMatchObject({ missedSlots: 2, items: [{ known: true }] });
  expect((await loadChannel('finance'))!.items[0]!.known).toBe(false);
});

it.each(['id', 'origin', 'channel', 'run', 'permission', 'key', 'port', 'extractable'])(
  'refuses a bad %s before transport', async field => {
    const bad = { id: 'a'.repeat(32), origin: 'chrome-extension://' + 'a'.repeat(32), channel: 'bad',
      run: 'abc', permission: false, key: 'invalid', port: 0, extractable: null };
    const key = { channel: 'channelId', run: 'runId', permission: 'granted', key: 'serverPublicKey' } as Record<string, string>;
    if (field === 'extractable') grant = { ...grant!, signingKey: (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])).privateKey };
    else grant = { ...grant!, [key[field] ?? field]: bad[field as keyof typeof bad] };
    const post = vi.fn();
    await expect(pairedFixture(id, store, post).wake()).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

it.each(['domain', 'origin', 'installation', 'time', 'nonce', 'run', 'snapshot'])(
  'rejects a signature bound to a different %s', async label => {
    const index = ['domain', 'origin', 'installation', 'time', 'nonce', 'run', 'snapshot'].indexOf(label);
    const post: typeof fetch = async (_, init) => reply(init!, await snapshot(), fields => { fields[index] = 'other'; });
    await expect(pairedFixture(id, store, post).wake()).rejects.toThrow();
    expect(db).toEqual({});
  });

it('rejects replay, wrong server key and a valid signature over invalid contents', async () => {
  const data = await snapshot();
  let replay: Response;
  const first = pairedFixture(id, store, async (_, init) => {
    replay = await reply(init!, data);
    return replay.clone();
  });
  await first.wake();
  const saved = structuredClone(db);
  await expect(pairedFixture(id, store, async () => replay).wake()).rejects.toThrow();
  const post: typeof fetch = async (_, init) => reply(init!, data);
  data.channelId = 'UC' + 'b'.repeat(22);
  await expect(pairedFixture(id, store, post).wake()).rejects.toThrow();
  data.channelId = channelId;
  data.events[0]!.title = 'Tampered';
  await expect(pairedFixture(id, store, post).wake()).rejects.toThrow();
  data.events[0]!.title = 'Paper harbor';
  server = await generate();
  await expect(pairedFixture(id, store, post).wake()).rejects.toThrow();
  expect(db).toEqual(saved);
});

it('bounds responses including streamed bytes, invalid media and redirect targets', async () => {
  const data = await snapshot();
  const post: typeof fetch = async (_, init) => reply(init!, data);
  const json = { 'content-type': 'application/json' };
  const cancel = vi.fn();
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(65535)); c.enqueue(new Uint8Array(1)); }, cancel });
  for (const response of [
    new Response(stream, { headers: json }),
    new Response('{}', { headers: { ...json, 'content-length': '65536' } }),
    new Response(new Uint8Array([255]), { headers: json }),
    Response.redirect('http://127.0.0.1/'), Response.json({}, { status: 403 }),
  ]) await expect(pairedFixture(id, store, async () => response).wake()).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
  for (const field of ['url', 'redirected', 'media', 'extra']) {
    await expect(pairedFixture(id, store, async (...args) => {
      const res = await post(...args);
      if (field === 'extra') return Response.json({ ...await res.json(), extra: true });
      if (field === 'media') res.headers.set('content-type', 'text/plain');
      else Object.defineProperty(res, field, { value: field === 'url' ? 'http://127.0.0.1/' : true });
      return res;
    }).wake()).rejects.toThrow();
  }
  expect(db).toEqual({});
});

it.each(['timeout', 'disconnect', 'peer disconnect', 'rebind'])('drops a late signed result after %s', async mode => {
  const data = await snapshot();
  await pairedFixture(id, store, async (_, init) => reply(init!, data)).wake();
  const saved = structuredClone(db);
  const later = { ...data, observedAt: '2026-12-12T00:00:00.000Z' };
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const post: typeof fetch = async (_, init) => {
    start();
    await gate;
    return reply(init!, later);
  };
  const local = pairedFixture(id, store, post, mode === 'timeout' ? 100 : 5000);
  const rejected = expect(local.wake()).rejects.toThrow();
  await started;
  if (mode === 'timeout') await rejected;
  if (mode === 'disconnect') await local.disconnect();
  if (mode === 'peer disconnect') await pairedFixture(id, store, post).disconnect();
  if (mode === 'rebind') grant = { ...grant!, runId: 'ABC124' };
  release();
  await rejected;
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(db).toEqual(saved);
});

it('does not send if the grant disappears during request preparation', async () => {
  const post = vi.fn();
  const read = vi.fn().mockResolvedValueOnce(grant).mockResolvedValue(undefined);
  await expect(pairedFixture(id, { ...store, read }, post).wake()).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it.each([-1, 5001])('rejects a response outside the local freshness window (%i ms)', async delta => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1800000000000);
  const post: typeof fetch = async (_, init) => {
    now.mockReturnValue(1800000000000 + delta);
    return reply(init!, await snapshot());
  };
  await expect(pairedFixture(id, store, post).wake()).rejects.toThrow();
  expect(db).toEqual({});
});

it.each(['disconnect', 'peer', 'timeout'])('fences a queued Discovery commit after %s', async mode => {
  const post: typeof fetch = async (_, init) => reply(init!, await snapshot());
  const client = pairedFixture(id, store, post, mode === 'timeout' ? 100 : 5000);
  let release!: () => void;
  const held = navigator.locks.request('cm.discovery.commit.v1', () =>
    new Promise<void>(resolve => { release = resolve; }));
  const requests = vi.spyOn(navigator.locks, 'request');
  const result = client.wake().then(() => 'accepted', () => 'rejected');
  await vi.waitFor(() => expect(requests.mock.calls.some(([name]) =>
    name === 'cm.discovery.commit.v1')).toBe(true), { interval: 5 });
  const disconnect = mode === 'timeout' ? new Promise(resolve => setTimeout(resolve, 125))
    : (mode === 'peer' ? pairedFixture(id, store, post) : client).disconnect();
  if (mode === 'timeout') await disconnect;
  release();
  await Promise.all([held, disconnect]);
  expect(await result).toBe('rejected');
  expect(db).toEqual({});
});

it('rechecks the grant after a slow storage read inside the Discovery lock', async () => {
  const post: typeof fetch = async (_, init) => reply(init!, await snapshot());
  const peer = pairedFixture(id, store, post);
  let revoke!: Promise<void>;
  vi.spyOn(storage, 'get').mockImplementationOnce(async () => {
    revoke = peer.disconnect();
    return {};
  });
  const result = await pairedFixture(id, store, post).wake().then(() => 'accepted', () => 'rejected');
  await revoke;
  expect(result).toBe('rejected');
  expect(db).toEqual({});
});
