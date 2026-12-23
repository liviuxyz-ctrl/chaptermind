import { afterEach, expect, it, vi } from 'vitest';
import { accountBuildConfig } from '../scripts/account-config.mjs';

const client = { CHAPTERMIND_WORKOS_CLIENT_ID: 'client_example' };
const origin = 'https://auth.example.org';
const configured = accountBuildConfig({ ...client, CHAPTERMIND_AUTH_ORIGIN: origin + '/' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.useRealTimers();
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

it('requests the built host on click and explains permission failure and local-only sign-out', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('__CHAPTERMIND_ACCOUNT__', configured);
  const elements = Object.fromEntries(['account-status', 'account-action', 'account-note', 'account-shortcut',
    'account-profile', 'profile-initial', 'profile-email', 'setup-card', 'welcome-sign-in', 'welcome-status'].map(id =>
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
    storage: { onChanged: { addListener() {} }, session: {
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
  bindAccount(openAccount);
  await vi.advanceTimersByTimeAsync(0);
  const button = elements['account-action'];
  button.click = () => button.onclick();
  expect(button.textContent).toBe('Sign in');
  expect(elements['account-shortcut'].textContent).toBe('Sign in');
  elements['welcome-sign-in'].onclick();
  await vi.advanceTimersByTimeAsync(0);
  expect(elements['welcome-status'].textContent).toContain('Allow access');
  expect(permissions).toHaveBeenCalledWith({ origins: [origin + '/*'] });
  expect(elements['account-note'].textContent).toContain('Allow access');
  expect(network).not.toHaveBeenCalled();
  await button.onclick();
  expect(elements['account-status'].textContent).toBe('Signed in');
  expect(elements['account-profile'].hidden).toBe(false);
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
  expect(elements['profile-email'].textContent).toBe('');
  expect(elements['account-shortcut'].textContent).toBe('Sign in');
  expect(elements['account-shortcut'].ariaLabel).not.toContain('alice');
  expect(store).toEqual({});
});
