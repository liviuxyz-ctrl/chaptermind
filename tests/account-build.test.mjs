import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const emptyProfile = { get: async () => ({}), remove: async () => {} };
import { accountBuildConfig } from '../scripts/account-config.mjs';

const client = { CHAPTERMIND_WORKOS_CLIENT_ID: 'client_example' };
const origin = 'https://auth.example.org';
const configured = accountBuildConfig({ ...client, CHAPTERMIND_AUTH_ORIGIN: origin + '/' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.useRealTimers();
});

it('renews after a restart, serializes racing panels and removes the rotating grant on logout', async () => {
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const local = {}, session = {};
  const area = data => ({
    get: async () => ({ ...data }), set: async items => Object.assign(data, items), remove: async k => delete data[k],
  });
  const protect = vi.fn();
  const locks = new Map();
  vi.stubGlobal('navigator', { locks: { request: (k, fn) => {
    const next = (locks.get(k) ?? Promise.resolve()).then(fn);
    locks.set(k, next.catch(() => {}));
    return next;
  } } });
  vi.stubGlobal('chrome', { storage: { local: { ...area(local), setAccessLevel: protect }, session: area(session) } });
  const name = 'chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID;
  const grant = name + ':renewal';
  const deadline = Date.now() + 600000;
  local[grant] = { refreshToken: 'a'.repeat(43), refreshExpires: deadline };
  let renewed = 0;
  let offline = false;
  const net = vi.fn(async (url, opts) => {
    if (offline) throw new Error('offline');
    expect(opts.credentials).toBe('omit');
    if (url.endsWith('/renew')) {
      expect(opts.headers.Authorization).toBe('Bearer ' + 'a'.repeat(43));
      renewed++;
      return Response.json({ token: 'new', refreshToken: 'b'.repeat(43), refreshExpires: deadline });
    }
    if (url.endsWith('/logout')) {
      expect(opts.headers.Authorization).toBe('Bearer ' + 'b'.repeat(43));
      return Response.json({});
    }
    return Response.json({ id: 'alice', email: 'alice@example.org', expires: Date.now() + 300000 });
  });
  vi.stubGlobal('fetch', net);
  const { currentAccount, signOut } = await import('../src/sidepanel/account');
  offline = true;
  await expect(currentAccount()).rejects.toThrow('offline');
  expect(local[grant].refreshToken).toBe('a'.repeat(43));
  offline = false;
  const results = await Promise.all([currentAccount(), currentAccount()]);
  expect(results.map(a => a.id)).toEqual(['alice','alice']);
  expect(renewed).toBe(1);
  expect(protect).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  expect(local[grant]).toEqual({ refreshToken: 'b'.repeat(43), refreshExpires: deadline });
  expect(session[name]).toBe('new');
  await signOut();
  expect(local).toEqual({});
  expect(session).toEqual({});
});

it('forgets a rejected renewal, preserves a grant on Access redirects and never follows redirects', async () => {
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', accountBuildConfig({ ...client, CHAPTERMIND_AUTH_ORIGIN: origin, CHAPTERMIND_AUTH_ACCESS: '1' }));
  const key = 'chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID;
  const values = { [key + ':renewal']: { refreshToken: 'x'.repeat(43), refreshExpires: Date.now() + 50000 } };
  const old = { [key]: 'old' };
  const area = obj => ({ get: async () => ({ ...obj }), remove: async k => delete obj[k] });
  vi.stubGlobal('chrome', { storage: { local: area(values), session: area(old) } });
  vi.stubGlobal('navigator', { locks: { request: async (_, fn) => fn() } });
  const net = vi.fn().mockResolvedValueOnce({ type: 'opaqueredirect' })
    .mockResolvedValue(Response.json({}, { status: 401 }));
  vi.stubGlobal('fetch', net);
  const { currentAccount } = await import('../src/sidepanel/account');
  await expect(currentAccount()).rejects.toThrow('Cloudflare Access');
  expect(net.mock.calls[0][1]).toMatchObject({ credentials: 'include', redirect: 'manual' });
  expect(old[key]).toBe('old');
  expect(values[key + ':renewal']).toBeTruthy();
  expect(await currentAccount()).toBeNull();
  expect(values).toEqual({});
  expect(old).toEqual({});
});

it('offers the pinned Access link when Chrome hides a redirect and clears it on a server error', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', { ...configured, access: true });
  const elements = Object.fromEntries(['account-status', 'account-action', 'account-note', 'account-access']
    .map(id => [id, { dataset: {}, classList: { add() {}, remove() {} } }]));
  vi.stubGlobal('document', { getElementById: id => elements[id] });
  vi.stubGlobal('window', { addEventListener() {} });
  vi.stubGlobal('navigator', { onLine: true, locks: { request: async (_, opts, fn) => fn({}) } });
  const launch = vi.fn();
  vi.stubGlobal('chrome', {
    permissions: { request: async () => true },
    storage: { local: emptyProfile, onChanged: { addListener() {} }, session: { get: async () => ({}) } },
    identity: { launchWebAuthFlow: launch },
  });
  const net = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', net);
  const { bindAccount } = await import('../src/sidepanel/account');
  const open = vi.fn();
  bindAccount(open);
  await vi.advanceTimersByTimeAsync(0);
  const link = elements['account-access'];
  expect(link.hidden).toBe(true);
  await elements['account-action'].onclick();
  expect(open).toHaveBeenCalledOnce();
  expect(net).toHaveBeenCalledWith(origin + '/health', expect.objectContaining({
    credentials: 'include', redirect: 'manual', cache: 'no-store',
  }));
  expect(link.href).toBe(origin + '/health');
  expect(link.hidden).toBe(false);
  expect(elements['account-note'].textContent).toContain('Cloudflare Access');
  await elements['account-action'].onclick();
  expect(link.hidden).toBe(true);
  expect(elements['account-note'].textContent).toContain('unavailable');
  expect(launch).not.toHaveBeenCalled();
});

it('reads account moments only for the current session, preserving zero and rejecting stale results', async () => {
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const key = 'chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID;
  const store = { [key]: 'fixture' };
  vi.stubGlobal('chrome', { storage: { local: emptyProfile, session: { get: async () => store } } });
  const rows = [0, 35].map(timestampSeconds => ({ videoId: 'lsEJcimkcTo', timestampSeconds }));
  const net = vi.fn(async (url, opts) => {
    expect(opts.headers.Authorization).toBe('Bearer fixture');
    if (url.endsWith('/session')) {
      return Response.json({ id: 'alice', email: 'alice@example.org', expires: Date.now() + 60000 });
    }
    expect(url).toBe(origin + '/saves/list');
    expect(opts.method).toBe('POST');
    expect(opts.body).toBeUndefined();
    return Response.json({ saves: rows });
  });
  vi.stubGlobal('fetch', net);
  const { accountMoments } = await import('../src/sidepanel/account');
  await expect(accountMoments('bob')).rejects.toThrow('Session changed');
  expect(net).toHaveBeenCalledOnce();
  const items = await accountMoments('alice');
  expect(items.map(x => x.time)).toEqual(['0:00', '0:35']);
  expect(items[1].url).toBe('https://www.youtube.com/watch?v=lsEJcimkcTo&t=35s');
  rows[0].videoId = 'unsafe&redirect';
  await expect(accountMoments('alice')).rejects.toThrow('Invalid bookmark');
  rows[0].videoId = 'lsEJcimkcTo';
  net.mockResolvedValueOnce(Response.json({ id: 'alice', email: 'alice@example.org', expires: Date.now()+60000 }))
    .mockImplementationOnce(async () => {
      store[key] = 'new session';
      return Response.json({ saves: rows });
    });
  await expect(accountMoments('alice')).rejects.toThrow('Invalid library or session');
});

it('defaults to guest, allows local development and embeds only public config', () => {
  expect(accountBuildConfig({}).clientId).toBe('');
  expect(accountBuildConfig(client).origin).toBe('http://127.0.0.1:8791');
  expect(accountBuildConfig({ ...client, CHAPTERMIND_AUTH_ORIGIN: origin, WORKOS_API_KEY: 'hidden' }))
    .toEqual({ origin, clientId: 'client_example' });
  expect(() => accountBuildConfig({ CHAPTERMIND_AUTH_ORIGIN: origin })).toThrow();
  expect(() => accountBuildConfig({ CHAPTERMIND_WORKOS_CLIENT_ID: 'sk_example' })).toThrow();
  for (const bad of ['http://auth.example.org', 'https://user@host', origin + '/api', origin + '?q', origin + '#x']) {
    expect(() => accountBuildConfig({ ...client, CHAPTERMIND_AUTH_ORIGIN: bad })).toThrow();
  }
});

it('retries an unavailable account without authorizing again or discarding a saved session', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const elements = Object.fromEntries(['account-status', 'account-action', 'account-note',
    'account-profile', 'profile-initial', 'profile-email', 'welcome-status', 'account-signin-info',
    'account-reconnect', 'account-unavailable'].map(id =>
    [id, { dataset: {}, classList: { add() {}, remove() {} } }]));
  vi.stubGlobal('document', { getElementById: id => elements[id] });
  vi.stubGlobal('window', { addEventListener() {} });
  vi.stubGlobal('navigator', { onLine: false });
  const name = 'chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID;
  const session = { [name]: 'current' };
  const user = { id: 'alice', email: 'work@example.org', expires: Date.now() + 120000 };
  const network = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(user));
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('chrome', { storage: { local: emptyProfile, onChanged: { addListener() {} },
    session: { get: async () => session, remove: async k => delete session[k] } } });
  const { bindAccount } = await import('../src/sidepanel/account');
  const update = vi.fn();
  bindAccount(undefined, update);
  await vi.advanceTimersByTimeAsync(0);
  expect(elements['account-status'].textContent).toBe('Offline');
  expect(elements['account-unavailable'].hidden).toBe(false);
  expect(elements['profile-email'].textContent).toBe('');
  const problem = update.mock.lastCall[1];
  expect(problem.state).toBe('offline');
  expect(elements['account-action'].textContent).toBe('Sign out');
  elements['account-reconnect'].onclick();
  problem.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(update).toHaveBeenLastCalledWith(user);
  expect(elements['account-unavailable'].hidden).toBe(true);
  expect(elements['account-status'].textContent).toBe('Signed in');
  expect(session[name]).toBe('current');
  await vi.advanceTimersByTimeAsync(60001);
  expect(network.mock.calls.map(([url]) => url)).toEqual([origin + '/session', origin + '/session']);
});

it('switches cleanly to a newly signed-in account and lets the user sign out', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const elements = Object.fromEntries(['account-status', 'account-action', 'account-note',
    'account-profile', 'profile-initial', 'profile-email', 'welcome-status', 'account-signin-info'].map(id =>
    [id, { dataset: {}, classList: { add() {}, remove() {} } }]));
  vi.stubGlobal('document', { getElementById: id => elements[id] });
  vi.stubGlobal('window', { addEventListener() {} });
  vi.stubGlobal('navigator', { locks: { request: async (_, a, b) => (typeof a === 'function' ? a({}) : b({})) } });
  const session = { ['chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID]: 'test' };
  const local = { 'cm.sync.active-owner': 'work' };
  const network = vi.fn().mockResolvedValueOnce(Response.json({
    id: 'personal', email: 'personal@example.org', expires: Date.now() + 60000,
  })).mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('chrome', { storage: {
    local: { get: async () => local, set: async d => Object.assign(local, d), remove: async k => delete local[k] },
    onChanged: { addListener() {} },
    session: { get: async () => session, remove: async k => delete session[k] },
  } });
  const { bindAccount } = await import('../src/sidepanel/account');
  const onAccount = vi.fn();
  bindAccount(undefined, onAccount);
  await vi.advanceTimersByTimeAsync(0);
  expect(elements['account-status'].textContent).toBe('Signed in');
  expect(elements['account-signin-info'].hidden).toBe(true);
  expect(elements['account-profile'].hidden).toBe(false);
  expect(elements['account-action'].textContent).toBe('Sign out');
  expect(local['cm.sync.active-owner']).toBe('personal');
  expect(onAccount).toHaveBeenCalledWith(expect.objectContaining({ id: 'personal', email: 'personal@example.org' }));
  await elements['account-action'].onclick();
  expect(elements['account-status'].textContent).toBe('Guest');
  expect(elements['account-signin-info'].hidden).toBe(false);
  expect(elements['account-note'].textContent).toBe('');
  expect(network.mock.calls.map(([url]) => url)).toEqual([origin + '/session', origin + '/logout']);
});

it('requests the built host on click and explains permission failure and local-only sign-out', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const elements = Object.fromEntries(['account-status', 'account-action', 'account-note', 'account-shortcut',
    'account-profile', 'profile-initial', 'profile-email', 'setup-card', 'welcome-sign-in', 'welcome-status', 'account-signin-info'].map(id =>
    [id, { dataset: {}, classList: { add() {}, remove() {} } }]));
  vi.stubGlobal('document', { getElementById: id => elements[id] });
  vi.stubGlobal('window', { addEventListener() {} });
  vi.stubGlobal('navigator', { locks: { request: async (_, opts, fn) => fn({}) } });
  const permissions = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const store = {};
  vi.stubGlobal('chrome', {
    permissions: { request: permissions },
    identity: {
      getRedirectURL: () => 'https://test.chromiumapp.org/chaptermind',
      launchWebAuthFlow: async ({ url }) => {
        const params = new URL(url).searchParams;
        return params.get('redirect_uri') + '?code=c&state=' + params.get('state');
      },
    },
    storage: { local: emptyProfile, onChanged: { addListener() {} }, session: {
      get: async () => store, set: async data => Object.assign(store, data), remove: async k => delete store[k],
    } },
  });
  const network = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: 'test' }))
    .mockResolvedValueOnce(Response.json({ id: 'alice', email: 'alice@example.org', expires: Date.now() + 60000 }))
    .mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', network);
  const { bindAccount } = await import('../src/sidepanel/account');
  const openAccount = vi.fn();
  const onAccount = vi.fn();
  bindAccount(openAccount, onAccount);
  await vi.advanceTimersByTimeAsync(0);
  const button = elements['account-action'];
  button.click = () => button.onclick();
  expect(button.textContent).toBe('Sign in');
  expect(elements['account-shortcut'].textContent).toBe('Sign in');
  expect(onAccount).toHaveBeenLastCalledWith(null);
  const html = readFileSync(new URL('../src/sidepanel/sidepanel.html', import.meta.url), 'utf8');
  expect(html).not.toMatch(/(?:account|welcome)-enable-sync|id="guest-sync"/);
  elements['welcome-sign-in'].onclick();
  await vi.advanceTimersByTimeAsync(0);
  expect(elements['welcome-status'].textContent).toContain('Allow access');
  expect(permissions).toHaveBeenCalledWith({ origins: [origin + '/*'] });
  expect(elements['account-note'].textContent).toContain('Allow access');
  expect(network).not.toHaveBeenCalled();
  expect(onAccount).toHaveBeenLastCalledWith(null);
  await button.onclick();
  expect(onAccount).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'alice' }));
  expect(elements['account-status'].textContent).toBe('Signed in');
  expect(elements['account-profile'].hidden).toBe(false);
  expect(elements['account-signin-info'].hidden).toBe(true);
  expect(elements['profile-email'].textContent).toBe('alice@example.org');
  expect(elements['profile-initial'].textContent).toBe('A');
  expect(button.textContent).toBe('Sign out');
  expect(elements['setup-card'].dataset.account).toBe('session');
  expect(elements['account-shortcut'].textContent).toBe('A');
  expect(elements['account-shortcut'].ariaLabel).toContain('alice@example.org');
  expect(elements['account-shortcut'].dataset.state).toBe('verified');
  elements['account-shortcut'].onclick();
  expect(openAccount).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(false);
  await button.onclick();
  expect(network.mock.calls.map(([url]) => url)).toEqual(['/exchange', '/session', '/logout'].map(p => origin + p));
  expect(elements['account-note'].textContent).toContain('Signed out on this device');
  expect(elements['account-status'].textContent).toBe('Guest');
  expect(elements['account-profile'].hidden).toBe(true);
  expect(onAccount).toHaveBeenLastCalledWith(null);
  expect(elements['profile-email'].textContent).toBe('');
  expect(elements['account-shortcut'].textContent).toBe('Sign in');
  expect(elements['account-shortcut'].ariaLabel).not.toContain('alice');
  expect(store).toEqual({});
});

it('only sends an explicit video ID and time, pinning the account and retaining one ID on retry', async () => {
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const key = 'chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID;
  const store = { [key]: 'fixture' };
  vi.stubGlobal('chrome', { storage: { local: emptyProfile, session: { get: async () => store } } });
  const sent = [];
  vi.stubGlobal('fetch', async (url, opts) => {
    if (url.endsWith('/session')) return Response.json({ id: 'alice', email: 'alice@example.org', expires: Date.now()+60000 });
    expect(url).toBe(origin + '/saves');
    expect(opts.headers.Authorization).toBe('Bearer fixture');
    expect(opts.headers['Content-Type']).toBe('application/json');
    const save = JSON.parse(opts.body);
    sent.push(save);
    return Response.json({ save });
  });
  const { sendBookmark } = await import('../src/sidepanel/account');
  await expect(sendBookmark('bob','aqz-KE-bpKQ',0)).rejects.toThrow('Session changed');
  await expect(sendBookmark('alice','aqz-KE-bpKQ',-1)).rejects.toThrow('Invalid bookmark');
  await expect(sendBookmark('alice','invalid',1)).rejects.toThrow('Invalid bookmark');
  for (let n=0; n<2; n++) await sendBookmark('alice','aqz-KE-bpKQ',0);
  const expected = { id: 'bookmark-aqz-KE-bpKQ-0', videoId: 'aqz-KE-bpKQ', timestampSeconds: 0 };
  expect(sent).toEqual([expected, expected]);
});

it('pins a Library response to its original account even if the session changed during JSON parsing', async () => {
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const key = 'chaptermind.account.v1:' + origin + ':' + client.CHAPTERMIND_WORKOS_CLIENT_ID;
  const store = { [key]: 'first-session' };
  vi.stubGlobal('chrome', { storage: { local: emptyProfile, session: {
    get: async () => store, set: async items => Object.assign(store, items),
  } } });
  vi.stubGlobal('fetch', async (url, opts) => {
    if (url.endsWith('/session')) return Response.json({ id: 'alice', email: 'alice@example.org', expires: Date.now() + 60000 });
    expect(opts.headers.Authorization).toBe('Bearer first-session');
    expect(JSON.parse(opts.body)).toEqual({ op: 'index', owner: 'alice' });
    return { ok: true, json: async () => { store[key] = 'next-session'; return { items: [] }; } };
  });
  const { librarySession } = await import('../src/sidepanel/account');
  await expect(librarySession('someone-else')).rejects.toThrow('Session changed');
  const read = await librarySession('alice');
  await expect(read('index')).rejects.toThrow('Account changed');
  await expect(read.check()).rejects.toThrow('Account changed');
});
