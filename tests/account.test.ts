import { afterEach, expect, it, vi } from 'vitest';
import worker from '../cloudflare-auth/worker';
import { callbackCode, currentAccount, signIn, signOut } from '../src/sidepanel/account';

const env = {
  EXTENSION_ID: 'a'.repeat(32), SESSION_KEY: btoa('x'.repeat(32)),
  WORKOS_CLIENT_ID: 'client_test', WORKOS_API_KEY: 'test-only',
};
const redirect = 'https://' + env.EXTENSION_ID + '.chromiumapp.org/chaptermind';
const origin = 'chrome-extension://' + env.EXTENSION_ID;
const revoked = new Set<string>();
let verified = true;

function setup() {
  const store: Record<string, string> = {};
  let user = 'alice';
  let challenge = '';
  vi.stubGlobal('chrome', {
    storage: { session: {
      get: async () => ({ ...store }),
      set: async (data: object) => Object.assign(store, data),
      remove: async (key: string) => { delete store[key]; },
    } },
    permissions: { request: async () => true },
    identity: {
      getRedirectURL: () => redirect,
      launchWebAuthFlow: async ({ url }: { url: string }) => {
        const params = new URL(url).searchParams;
        expect(params.get('redirect_uri')).toBe(redirect);
        challenge = params.get('code_challenge')!;
        return redirect + '?code=' + user + '&state=' + params.get('state');
      },
    },
  });
  const network = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (url.startsWith('http://127.0.0.1:8791/')) {
      const request = new Request(url, init);
      request.headers.set('Origin', origin);
      return worker.fetch(request, env);
    }
    const body = JSON.parse(String(init.body || '{}'));
    if (path === '/user_management/authenticate') {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.code_verifier));
      const actual = btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (challenge !== actual || body.client_secret !== env.WORKOS_API_KEY) return Response.json({}, { status: 400 });
      const id = 'user_' + body.code;
      const payload = { sub: id, client_id: env.WORKOS_CLIENT_ID, sid: 'sid_' + id, exp: Date.now()/1000 + 300 };
      return Response.json({
        user: { id, email: body.code + '@example.org', email_verified: verified },
        access_token: 'header.' + btoa(JSON.stringify(payload)) + '.signature',
      });
    }
    if (path === '/user_management/sessions/revoke') {
      revoked.add(body.session_id);
      return Response.json({});
    }
    const id = path.split('/')[3];
    return Response.json({ data: [{
      user_id: id, id: 'sid_' + id, status: revoked.has('sid_' + id) ? 'revoked' : 'active',
      expires_at: new Date(Date.now() + 86400000).toISOString(),
    }] });
  });
  vi.stubGlobal('fetch', network);
  return { store, network, switchUser: () => { user = 'bob'; } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  revoked.clear();
  verified = true;
});

it('keeps sessions independent and rejects replay after sign-out', async () => {
  const { store, switchUser } = setup();
  await signIn('client_test');
  const alice = { ...store };
  expect((await currentAccount())?.id).toBe('user_alice');
  switchUser();
  await signIn('client_test');
  const bob = { ...store };
  expect((await currentAccount())?.id).toBe('user_bob');
  await signOut();
  expect(store).toEqual({});
  Object.assign(store, bob);
  expect(await currentAccount()).toBeNull();
  Object.assign(store, alice);
  expect((await currentAccount())?.id).toBe('user_alice');
});

it('rejects altered and expired sessions', async () => {
  vi.useFakeTimers();
  const { store } = setup();
  await signIn('client_test');
  const saved = { ...store };
  const key = Object.keys(store)[0]!;
  store[key] = 'AAAA' + store[key]!.slice(4);
  expect(await currentAccount()).toBeNull();
  Object.assign(store, saved);
  vi.advanceTimersByTime(3600001);
  expect(await currentAccount()).toBeNull();
});

it('makes no guest requests and forgets the session even offline', async () => {
  const { network, store } = setup();
  expect(await currentAccount()).toBeNull();
  expect(network).not.toHaveBeenCalled();
  await signIn('client_test');
  network.mockRejectedValue(new Error('offline'));
  await expect(signOut()).rejects.toThrow();
  expect(store).toEqual({});
  expect(await currentAccount()).toBeNull();
});

it('rejects unverified and canceled login', async () => {
  const { store } = setup();
  verified = false;
  await expect(signIn('client_test')).rejects.toThrow();
  vi.spyOn(chrome.identity, 'launchWebAuthFlow').mockImplementation(async () => { throw new Error('cancel'); });
  await expect(signIn('client_test')).rejects.toThrow();
  expect(store).toEqual({});
});

it('rejects wrong state, ambiguous callbacks and foreign origins', async () => {
  for (const suffix of ['?code=a&state=x', '?code=a&state=s&state=x', '/other?state=s&code=a']) {
    expect(() => callbackCode(redirect + suffix, redirect, 's')).toThrow();
  }
  const request = (path: string) => new Request('https://example.org/' + path, { method: 'POST' });
  expect((await worker.fetch(request('session'), env)).status).toBe(403);
  expect((await worker.fetch(request('rag'), env)).status).toBe(404);
});

const moment = { id: 'save-1', videoId: 'abcdefghijk', timestampSeconds: 42 };
type SavesDb = Parameters<typeof worker.fetch>[1]['SAVES_DB'];

function accountRequest(path: string, token: string, db?: SavesDb, body?: unknown, source = origin) {
  return worker.fetch(new Request('https://example.org' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: source, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), { ...env, SAVES_DB: db });
}

const savesRequest = accountRequest.bind(null, '/saves');
const preferencesRequest = accountRequest.bind(null, '/preferences');

it('requires an active session before accessing the optional saves binding', async () => {
  const { store } = setup();
  await signIn('client_test');
  const token = Object.values(store)[0]!;
  const db = { prepare: vi.fn() };
  expect((await savesRequest(token)).status).toBe(503);
  expect((await savesRequest(token, db, moment, 'https://example.org')).status).toBe(403);
  expect((await savesRequest('', db)).status).toBe(401);
  for (const patch of [{ ownerId: 'user_bob' }, { timestampSeconds: -1 }, { timestampSeconds: 0.1 },
    { videoId: 'bad' }, { note: 'x'.repeat(2001) }, { spaceId: {} }, { id: '' }]) {
    expect((await savesRequest(token, db, { ...moment, ...patch })).status).toBe(400);
  }
  await signOut();
  expect((await savesRequest(token, db, moment)).status).toBe(401);
  expect((await savesRequest(token, db)).status).toBe(401);
  expect((await preferencesRequest(token, db)).status).toBe(401);
  expect((await preferencesRequest(token, db, { theme: 'dark', targetWpm: 185 })).status).toBe(401);
  expect(db.prepare).not.toHaveBeenCalled();
});

async function withAccounts(run: (db: SavesDb, alice: string, bob: string) => Promise<void>) {
  const { DatabaseSync } = await import('node:sqlite' as string);
  const { readFileSync } = await import('node:fs' as string);
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(readFileSync(new URL('../cloudflare-auth/migrations/0001_saves.sql', import.meta.url), 'utf8'));
    sqlite.exec(readFileSync(new URL('../cloudflare-auth/migrations/0002_preferences.sql', import.meta.url), 'utf8'));
    const db: SavesDb = {
      prepare: sql => ({ bind: (...args) => ({
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
      }) }),
    };
    const { store, switchUser } = setup();
    await signIn('client_test');
    const alice = Object.values(store)[0]!;
    switchUser();
    await signIn('client_test');
    const bob = Object.values(store)[0]!;
    await run(db, alice, bob);
  } finally { sqlite.close(); }
}

it('isolates identical save IDs by owner and preserves the first payload on retries', async () => {
  await withAccounts(async (db, alice, bob) => {
    const payload = { ...moment, note: 'Private', spaceId: 'research' };
    const first = await savesRequest(alice, db, payload);
    expect(first.status).toBe(200);
    const saved = await first.json() as { save: unknown };
    expect(saved.save).toEqual({ ...payload, createdAt: expect.any(Number) });
    expect(await (await savesRequest(alice, db, payload)).json()).toEqual(saved);
    expect((await savesRequest(alice, db, moment)).status).toBe(409);

    expect(await (await savesRequest(bob, db)).json()).toEqual({ saves: [] });
    expect((await savesRequest(bob, db, moment)).status).toBe(200);
    expect((await savesRequest(bob, db, moment)).status).toBe(200);
    expect(await (await savesRequest(bob, db)).json()).toEqual({
      saves: [{ ...moment, note: null, spaceId: null, createdAt: expect.any(Number) }],
    });
    expect(await (await savesRequest(alice, db)).json()).toEqual({ saves: [saved.save] });
  });
});

it('isolates account preferences and rejects owner selectors, secrets and unknown fields', async () => {
  await withAccounts(async (db, alice, bob) => {
    const dark = { theme: 'dark', targetWpm: 185 };
    const light = { theme: 'light', targetWpm: 240 };
    const prefs = async (token: string, body?: unknown) => (await preferencesRequest(token, db, body)).json();
    expect(await prefs(alice, dark)).toEqual({ preferences: dark });
    expect(await prefs(bob)).toEqual({ preferences: null });
    expect(await prefs(bob, light)).toEqual({ preferences: light });
    for (const extra of [{ owner_id: 'user_bob' }, { ownerId: 'user_bob' }, { apiKey: 'secret' },
      { token: 'token' }, { theme: 'purple' }, { targetWpm: 119 }, { targetWpm: 280.1 }, { targetWpm: '185' }]) {
      expect((await preferencesRequest(alice, db, { ...dark, ...extra })).status).toBe(400);
    }
    for (const route of ['/preferences', '/saves']) {
      expect((await accountRequest(route + '?owner_id=user_bob', alice, db)).status).toBe(400);
    }
    expect(await prefs(alice)).toEqual({ preferences: dark });
    const updated = { theme: 'system', targetWpm: 120 };
    expect(await prefs(alice, updated)).toEqual({ preferences: updated });
    expect(await prefs(alice)).toEqual({ preferences: updated });
    expect(await prefs(bob)).toEqual({ preferences: light });
  });
});
