import { afterEach, expect, it, vi } from 'vitest';
import { accountBuildConfig } from '../scripts/account-config.mjs';

const previous = 'https://test-host.former.ts.net';
const origin = 'https://test-host.current.ts.net';
const clientId = 'client_example';
const stage = {
  CHAPTERMIND_AUTH_ORIGIN: origin,
  CHAPTERMIND_STAGING_MOVE_FROM: previous,
  CHAPTERMIND_PIN_ACCOUNT_HOST: '1',
  CHAPTERMIND_WORKOS_CLIENT_ID: clientId,
};
const name = (host, client) => 'chaptermind.account.v1:' + host + ':' + client;
const key = name(previous, clientId), renewal = key + ':renewal';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('keeps new installs scoped to their configured service unless the operator pins a move', () => {
  const { CHAPTERMIND_STAGING_MOVE_FROM, ...fresh } = stage;
  expect(accountBuildConfig(fresh)).toEqual({ origin, clientId });
  expect(accountBuildConfig(stage)).toEqual({ origin, clientId, storageOrigin: previous });
});

it.each([
  { CHAPTERMIND_PIN_ACCOUNT_HOST: undefined },
  { CHAPTERMIND_PIN_ACCOUNT_HOST: '0' },
  { CHAPTERMIND_AUTH_ACCESS: '1' },
  { CHAPTERMIND_WORKOS_CLIENT_ID: '' },
  { CHAPTERMIND_STAGING_MOVE_FROM: '' },
  { CHAPTERMIND_STAGING_MOVE_FROM: origin },
  { CHAPTERMIND_STAGING_MOVE_FROM: 'https://other.former.ts.net' },
  { CHAPTERMIND_STAGING_MOVE_FROM: 'https://test-host.former.ts.net.evil.example' },
  { CHAPTERMIND_STAGING_MOVE_FROM: 'https://test-host.former.ts.net/path' },
  { CHAPTERMIND_STAGING_MOVE_FROM: 'https://test-host.former.ts.net:443' },
  { CHAPTERMIND_STAGING_MOVE_FROM: 'https://test-host.former.ts.net@evil.example' },
  { CHAPTERMIND_AUTH_ORIGIN: 'https://test-host.current.ts.net/?next=old' },
  { CHAPTERMIND_AUTH_ORIGIN: 'https://test-host.current.ts.net#other' },
  { CHAPTERMIND_AUTH_ORIGIN: 'https://test-host.current.ts.net.' },
  { CHAPTERMIND_AUTH_ORIGIN: 'https://test-host.current.example' },
  { CHAPTERMIND_AUTH_ORIGIN: 'http://127.0.0.1:8791' },
])('rejects a move with incompatible configuration %j', invalid => {
  expect(() => accountBuildConfig({ ...stage, ...invalid })).toThrow(/pinned HTTPS/);
});

const config = (values = {}, extra = {}) => ({
  status: 200, url: origin + '/android/config', redirected: false,
  headers: new Headers({ 'Content-Type': 'application/json; charset=utf-8' }),
  json: async () => ({ protocol: 1, clientId, ...values }),
  ...extra,
});

async function setup(firstReply, build = stage) {
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', accountBuildConfig(build));
  const until = Date.now() + 300000;
  const local = { [renewal]: { refreshToken: 'a'.repeat(43), refreshExpires: until } };
  const session = {};
  const area = data => ({
    get: async k => ({ [k]: data[k] }), set: async items => Object.assign(data, items),
    remove: async k => delete data[k], setAccessLevel: async () => {},
  });
  vi.stubGlobal('chrome', { storage: { local: area(local), session: area(session) } });
  let tail = Promise.resolve();
  vi.stubGlobal('navigator', { locks: { request: (k, fn) => {
    expect(k).toBe(name(previous, build.CHAPTERMIND_WORKOS_CLIENT_ID));
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  } } });
  const net = vi.fn(async (url, opts) => {
    expect(new URL(url).origin).toBe(origin);
    expect(opts.credentials).toBe('omit');
    expect(opts.redirect).toBe('error');
    if (url === origin + '/android/config') {
      expect(opts.method).toBe('GET');
      expect(opts.cache).toBe('no-store');
      expect(opts.headers).toBeUndefined();
      expect(opts.body).toBeUndefined();
      return firstReply();
    }
    if (url === origin + '/renew') {
      expect(opts.headers.Authorization).toBe('Bearer ' + 'a'.repeat(43));
      return Response.json({ token: 'access', refreshToken: 'b'.repeat(43), refreshExpires: until });
    }
    if (url === origin + '/logout') {
      expect(opts.headers.Authorization).toBe('Bearer ' + 'b'.repeat(43));
      return Response.json({});
    }
    expect(url).toBe(origin + '/session');
    expect(opts.headers.Authorization).toBe('Bearer access');
    return Response.json({ id: 'alice', email: 'alice@example.org', expires: until });
  });
  vi.stubGlobal('fetch', net);
  return { local, session, net, ...await import('../src/sidepanel/account') };
}

it('verifies once before a racing renewal, keeps the one lock and revokes on the new host', async () => {
  const f = await setup(config);
  const accounts = await Promise.all([f.currentAccount(), f.currentAccount()]);
  expect(accounts.map(a => a.id)).toEqual(['alice', 'alice']);
  expect(f.net.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/android/config', '/renew', '/session', '/session',
  ]);
  expect(Object.keys(f.local)).toEqual([renewal]);
  expect(f.local[renewal].refreshToken).toBe('b'.repeat(43));
  expect(f.session).toEqual({ [key]: 'access' });
  await f.signOut();
  expect(f.local).toEqual({});
  expect(f.session).toEqual({});
  expect(f.net.mock.calls.at(-1)[0]).toBe(origin + '/logout');
});

it.each([
  ['different client', () => config({ clientId: 'client_other' })],
  ['different protocol', () => config({ protocol: 2 })],
  ['redirect', () => config({}, { redirected: true })],
  ['foreign reply', () => config({}, { url: previous + '/android/config' })],
  ['wrong content', () => config({}, { headers: new Headers({ 'Content-Type': 'text/html' }) })],
  ['access screen', () => config({}, { status: 302 })],
  ['malformed JSON', () => config({}, { json: async () => { throw Error('invalid'); } })],
  ['offline', () => { throw Error('network'); }],
])('sends no credential on %s and permits an explicit retry', async (_, fail) => {
  const f = await setup(vi.fn().mockImplementationOnce(fail).mockImplementation(config));
  const original = structuredClone(f.local);
  await expect(f.currentAccount()).rejects.toThrow('Could not verify the private ChapterMind service');
  expect(f.net).toHaveBeenCalledOnce();
  expect(f.net.mock.calls[0][0]).toBe(origin + '/android/config');
  expect(f.net.mock.calls[0][1].headers).toBeUndefined();
  expect(f.local).toEqual(original);
  expect(f.session).toEqual({});
  expect((await f.currentAccount()).id).toBe('alice');
  expect(f.net.mock.calls[1][0]).toBe(origin + '/android/config');
});

it('checks the move before sending even a valid in-memory bearer', async () => {
  const f = await setup(() => config({ clientId: 'client_wrong' }));
  f.session[key] = 'access';
  await expect(f.currentAccount()).rejects.toThrow('Could not verify');
  expect(f.net).toHaveBeenCalledOnce();
  expect(f.session[key]).toBe('access');
});

it('never selects a grant belonging to a different WorkOS client', async () => {
  const f = await setup(config, { ...stage, CHAPTERMIND_WORKOS_CLIENT_ID: 'client_other' });
  expect(await f.currentAccount()).toBeNull();
  expect(f.net).not.toHaveBeenCalled();
  expect(f.local[renewal]).toBeDefined();
});

it('explains how to reconnect and preserves the account until the private service returns', async () => {
  vi.useFakeTimers();
  const f = await setup(vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(config));
  f.session[key] = 'access';
  const hint = { textContent: '' };
  const elements = Object.fromEntries(['account-status', 'account-action', 'account-note',
    'account-profile', 'profile-initial', 'profile-email', 'account-signin-info',
    'account-reconnect', 'account-unavailable'].map(id =>
    [id, { dataset: {}, classList: { add() {}, remove() {} } }]));
  elements['account-unavailable'].querySelector = () => hint;
  vi.stubGlobal('document', { getElementById: id => elements[id] });
  vi.stubGlobal('window', { addEventListener() {} });
  chrome.storage.onChanged = { addListener() {} };
  const display = vi.fn();
  f.bindAccount(undefined, display);
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.textContent).toContain('Tailscale');
  expect(elements['account-unavailable'].hidden).toBe(false);
  expect(f.net).toHaveBeenCalledOnce();
  expect(f.session[key]).toBe('access');
  elements['account-reconnect'].onclick();
  await vi.advanceTimersByTimeAsync(0);
  expect(elements['account-status'].textContent).toBe('Signed in');
  expect(elements['account-unavailable'].hidden).toBe(true);
  expect(f.net.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/android/config', '/android/config', '/session',
  ]);
});

it('checks the pinned client before launching an interactive sign-in', async () => {
  const f = await setup(() => config({ protocol: 0 }));
  chrome.permissions = { request: vi.fn().mockResolvedValue(true) };
  chrome.identity = { launchWebAuthFlow: vi.fn() };
  await expect(f.signIn('client_other')).rejects.toThrow('configuration');
  expect(f.net).not.toHaveBeenCalled();
  await expect(f.signIn(clientId)).rejects.toThrow('Could not verify');
  expect(chrome.permissions.request).toHaveBeenLastCalledWith({ origins: [origin + '/*'] });
  expect(f.net).toHaveBeenCalledOnce();
  expect(chrome.identity.launchWebAuthFlow).not.toHaveBeenCalled();
});
