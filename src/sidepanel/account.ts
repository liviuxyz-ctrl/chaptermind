// Local development only. Never read an auth destination from imported settings.
const origin = 'http://127.0.0.1:8791';
const clientId = ''; // Dedicated ChapterMind public WorkOS client ID
const key = 'chaptermind.account.v1';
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

export async function signIn(publicId: string) {
  if (!await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] })) throw new Error('Permission denied');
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
  });
  if (!result) throw new Error('Canceled');
  const code = callbackCode(result, redirect, state);
  const response = await post('/exchange', undefined, { code, verifier });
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
  return response.json();
}

export async function signOut() {
  const saved = await token();
  await chrome.storage.session.remove(key);
  if (saved && !(await post('/logout', saved)).ok) throw new Error('Revocation failed');
}

export function bindAccount() {
  const status = document.getElementById('account-status')!;
  const button = document.getElementById('account-action') as HTMLButtonElement;
  if (!clientId) return;
  let revision = 0;
  let busy = false;
  let signedIn = false;
  async function refresh() {
    const run = ++revision;
    status.textContent = 'Checking account…';
    button.disabled = true;
    const account = await currentAccount().catch(() => null);
    const saved = await token();
    if (run !== revision || busy) return;
    signedIn = Boolean(saved);
    status.textContent = account ? account.email : saved ? 'Offline or unavailable · using guest mode' : 'Guest';
    button.textContent = saved ? 'Sign out' : 'Sign in';
    button.disabled = false;
    if (account) setTimeout(() => {
      if (run === revision) void refresh();
    }, Math.max(0, account.expires - Date.now()));
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[key] && !busy) void refresh();
  });
  window.addEventListener('online', refresh);
  window.addEventListener('offline', refresh);
  button.onclick = async () => {
    busy = button.disabled = true;
    const leaving = signedIn;
    const note = document.getElementById('account-note')!;
    note.textContent = '';
    note.classList.remove('is-visible', 'is-error');
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Account change in progress');
        if (leaving) await signOut();
        else if (!await token()) await signIn(clientId);
      });
    } catch {
      note.textContent = leaving ? 'Could not confirm sign-out.' : 'Sign-in canceled or unavailable.';
      note.classList.add('is-visible', 'is-error');
    } finally {
      busy = false;
      await refresh();
    }
  };
  void refresh();
}
