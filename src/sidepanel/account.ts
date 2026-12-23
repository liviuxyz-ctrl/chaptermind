// Only the build may select where the extension sends a bearer.
declare const __CHAPTERMIND_ACCOUNT__: { origin: string; clientId: string };
const { origin, clientId } = typeof __CHAPTERMIND_ACCOUNT__ === 'undefined'
  ? { origin: 'http://127.0.0.1:8791', clientId: '' }
  : __CHAPTERMIND_ACCOUNT__;
const key = 'chaptermind.account.v1:' + origin + ':' + clientId;
class AccountNotice extends Error {}
export type Account = { id: string; email: string; expires: number };

const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)),
  b => b.toString(16).padStart(2, '0')).join('');

export function callbackCode(result: string, redirect: string, state: string) {
  const url = new URL(result);
  const params = url.searchParams;
  if (url.origin + url.pathname !== redirect || url.hash || params.has('error') ||
      params.getAll('state').length !== 1 || params.get('state') !== state ||
      params.getAll('code').length !== 1 || !params.get('code')) throw new Error('Invalid callback');
  return params.get('code')!;
}

function post(path: string, token?: string, body?: object) {
  return fetch(origin + path, {
    method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: token ? { Authorization: 'Bearer ' + token } : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function token() {
  return (await chrome.storage.session.get(key))[key] as string | undefined;
}

async function requestAccess() {
  const url = new URL(origin);
  const granted = await chrome.permissions.request({ origins: [url.protocol + '//' + url.hostname + '/*'] });
  if (!granted) throw new AccountNotice('Allow access to ' + url.hostname + ' to sign in. You can continue as a guest.');
}

export async function signIn(publicId: string) {
  await requestAccess();
  await authorize(publicId);
}

async function authorize(publicId: string) {
  const redirect = chrome.identity.getRedirectURL('chaptermind');
  const state = random();
  const verifier = random();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const params = new URLSearchParams({
    client_id: publicId, provider: 'authkit', response_type: 'code', redirect_uri: redirect,
    state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'login',
  });
  const result = await chrome.identity.launchWebAuthFlow({
    interactive: true, url: 'https://api.workos.com/user_management/authorize?' + params,
  }).catch(() => undefined);
  if (!result) throw new AccountNotice('Sign-in was canceled or Chrome could not open it. Try again when ready.');
  const code = callbackCode(result, redirect, state);
  const response = await post('/exchange', undefined, { code, verifier });
  if (response.status === 401) throw new AccountNotice('Sign-in was not accepted. Try again with an authorized account.');
  if (response.status === 403) throw new AccountNotice('Access denied. Check the registered extension ID and service access.');
  if (response.status === 429) throw new AccountNotice('Too many sign-in attempts. Wait a moment and try again.');
  if (!response.ok) throw new Error('Exchange failed');
  const data = await response.json();
  if (typeof data.token !== 'string' || !data.token) throw new Error('Missing session');
  await chrome.storage.session.set({ [key]: data.token });
}

export async function currentAccount(): Promise<Account | null> {
  const saved = await token();
  if (!saved) return null;
  const response = await post('/session', saved);
  if (saved !== await token()) return null;
  if (response.status === 401) {
    await chrome.storage.session.remove(key);
    return null;
  }
  if (!response.ok) throw new Error('Unavailable');
  const account = await response.json();
  if (!account || typeof account.id !== 'string' || !account.id ||
      typeof account.email !== 'string' || !account.email ||
      !Number.isSafeInteger(account.expires) || account.expires <= Date.now()) throw new Error('Invalid session');
  return account;
}

export async function signOut() {
  const saved = await token();
  await chrome.storage.session.remove(key);
  if (saved && !(await post('/logout', saved)).ok) throw new Error('Revocation failed');
}

/** Pin one explicit backup workflow to the same verified account and session. */
export const localAccountService = origin === 'http://127.0.0.1:8791';

export async function backupSession(owner: string) {
  const saved = await token();
  async function check() {
    if (!saved || saved !== await token() || (await currentAccount())?.id !== owner || saved !== await token()) {
      throw new Error('Session changed');
    }
  }
  await check();
  return {
    check,
    async request(body: object, active: () => boolean) {
      await check();
      if (!active()) throw new Error('Canceled');
      const response = await post('/connection-backup', saved, body);
      if (!response.ok || saved !== await token()) throw new Error('Backup unavailable');
      const data = await response.json();
      if (data.version !== 1 || !Object.hasOwn(data, 'backup')) throw new Error('Invalid response');
      return data.backup as { iv: string; createdAt: number; ciphertext?: string } | null;
    },
  };
}

export function bindAccount(openAccount: () => void = () => {}, onAccount?: (account: Account | null) => void) {
  const status = document.getElementById('account-status')!;
  const button = document.getElementById('account-action') as HTMLButtonElement;
  const shortcut = document.getElementById('account-shortcut') as HTMLButtonElement | null;
  const profile = document.getElementById('account-profile');
  const profileEmail = document.getElementById('profile-email');
  const profileInitial = document.getElementById('profile-initial');
  const welcome = document.getElementById('setup-card');
  const start = document.getElementById('welcome-sign-in') as HTMLButtonElement | null;
  const notice = document.getElementById('welcome-status');
  if (shortcut) shortcut.onclick = openAccount;
  if (!clientId) return;
  let revision = 0;
  let busy = false;
  let hasSession = false;

  function renderProfile(account: Account | null) {
    // The session has no photo. Derive a local avatar only from a verified identity.
    const initial = account?.email.split('@')[0]?.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? '?';
    if (profile) profile.hidden = !account;
    if (profileEmail) profileEmail.textContent = account?.email ?? '';
    if (profileInitial) profileInitial.textContent = account ? initial : '';
    if (!shortcut) return;
    shortcut.dataset.state = account ? 'verified' : hasSession ? 'unavailable' : 'guest';
    shortcut.textContent = account ? initial : hasSession ? 'Account' : 'Sign in';
    shortcut.title = account ? 'Signed in as ' + account.email + ' · Open account'
      : hasSession ? 'Account unavailable · Open account' : 'Sign in to ChapterMind';
    shortcut.ariaLabel = shortcut.title;
  }

  function disableActions(disabled: boolean) {
    button.disabled = disabled;
    if (shortcut) shortcut.disabled = disabled;
    if (start) start.disabled = disabled;
  }

  async function refresh() {
    const run = ++revision;
    status.textContent = 'Checking account…';
    disableActions(true);
    onAccount?.(null);
    const account = await currentAccount().catch(() => null);
    const saved = await token();
    if (run !== revision || busy) return;
    hasSession = Boolean(saved);
    renderProfile(account);
    onAccount?.(account);
    status.textContent = account ? 'Signed in' : saved ? 'Offline or unavailable · using guest mode' : 'Guest';
    button.textContent = saved ? 'Sign out' : 'Sign in';
    if (welcome) welcome.dataset.account = saved ? 'session' : 'guest';
    if (start) start.textContent = 'Sign in to ChapterMind';
    if (notice && saved) notice.textContent = account ? 'Signed in to ChapterMind' : 'Account unavailable. Using guest mode.';
    if (notice && !saved && !document.getElementById('account-note')?.textContent) notice.textContent = '';
    disableActions(false);
    if (account) setTimeout(() => {
      if (run === revision) void refresh();
    }, Math.max(0, account.expires - Date.now()));
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[key] && !busy) void refresh();
  });
  window.addEventListener('online', refresh);
  window.addEventListener('offline', refresh);
  // Only the explicit action in Settings may sign out. Forward sign-in clicks
  // synchronously so the browser permission prompt retains the user gesture.
  if (shortcut) shortcut.onclick = () => {
    openAccount();
    if (!hasSession) button.click();
  };
  if (start) start.onclick = () => {
    if (!hasSession) button.click();
  };
  button.onclick = async () => {
    if (busy || button.disabled) return;
    busy = true;
    onAccount?.(null);
    disableActions(true);
    if (notice) notice.textContent = '';
    if (start) start.textContent = 'Signing in…';
    const leaving = hasSession;
    const note = document.getElementById('account-note')!;
    note.textContent = '';
    note.classList.remove('is-visible', 'is-error');
    button.textContent = leaving ? 'Signing out…' : 'Signing in…';
    try {
      // Request permission within the button gesture, before waiting for a lock.
      if (!leaving) await requestAccess();
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock) throw new AccountNotice('An account change is in progress in another panel. Try again shortly.');
        if (leaving) await signOut();
        else if (!await token()) await authorize(clientId);
      });
    } catch (error) {
      note.textContent = error instanceof AccountNotice ? error.message
        : leaving ? (await token().catch(() => true)
          ? 'Could not sign out on this device. Try again.'
          : 'Signed out on this device. Remote sign-out could not be confirmed.')
        : 'Could not reach or verify the ChapterMind account service. Check your connection and service access.';
      note.classList.add('is-visible', 'is-error');
      if (notice && !leaving) notice.textContent = note.textContent;
    } finally {
      busy = false;
      await refresh();
    }
  };
  void refresh();
}
