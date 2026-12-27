import { belongsToAccount } from '../shared/profile-boundary';
import { reserveLibraryRequests, type LibraryActivity } from './library-pace';
import { bindLibrarySession } from '../shared/account-trash';

// Only the build may select where the extension sends a bearer.
declare const __CHAPTERMIND_ACCOUNT__: { origin: string; clientId: string; access?: boolean; storageOrigin?: string };
const { origin, clientId, access = false, storageOrigin } = typeof __CHAPTERMIND_ACCOUNT__ === 'undefined'
  ? { origin: 'http://127.0.0.1:8791', clientId: '' }
  : __CHAPTERMIND_ACCOUNT__;
// Keep exactly one renewal slot and one lock. Never copy a token and never
// connect to the prior host. A different WorkOS client has a different slot.
const key = 'chaptermind.account.v1:' + (storageOrigin ?? origin) + ':' + clientId;
const renewalKey = key + ':renewal';
class AccountNotice extends Error {}
// The session check failed before the caller could send its actual request.
// Never use this for a failed renewal or a request with an unknown outcome.
export class SessionCheckUnavailable extends Error {}
class ProfileMismatch extends AccountNotice {
  constructor() {
    super('This profile contains data from another ChapterMind account. Sign out here, then use a separate browser profile.');
  }
}
class AccessRequired extends AccountNotice {
  constructor(message = 'Complete Cloudflare Access in this browser profile, then return and try again.') {
    super(message);
  }
}

// Trust comes from the explicit HTTPS build pin. The public config catches a
// wrong deployment before the first authenticated call in a reopened panel.
let verifyingMove: Promise<void> | undefined;
async function checkMovedService() {
  if (!storageOrigin) return;
  verifyingMove ??= (async () => {
    const url = origin + '/android/config';
    const response = await fetch(url, {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200 || response.redirected || response.url !== url ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      throw new Error('Invalid service response');
    }
    const data = await response.json();
    if (data?.clientId !== clientId || data?.protocol !== 1) throw new Error('Wrong service');
  })().catch(() => {
    verifyingMove = undefined;
    throw new AccountNotice('Could not verify the private ChapterMind service. Check Tailscale and try again.');
  });
  return verifyingMove;
}

// Chrome can reject a protected request before exposing the redirect.
async function accountFetch(path: string, init: RequestInit) {
  await checkMovedService();
  try {
    return await fetch(origin + path, init);
  } catch (error) {
    if (!access) throw error;
    if (navigator.onLine === false) throw new AccountNotice('You’re offline. Reconnect and try again.');
    throw new AccessRequired('Could not reach the account service. Check Cloudflare Access in this browser profile, then retry.');
  }
}
export type Account = { id: string; email: string; expires: number; libraryBackup?: boolean };
export type AccountCheck =
  | { state: 'checking' | 'switched' | 'access' }
  | { state: 'offline'; retry: () => void };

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

async function post(path: string, token?: string, body?: object) {
  const response = await accountFetch(path, {
    method: 'POST', credentials: access ? 'include' : 'omit', redirect: access ? 'manual' : 'error',
    signal: AbortSignal.timeout(path === '/repository' ? 95000 : path === '/github-backup' ? 60000 : 15000),
    headers: token ? { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) } : {
      'Content-Type': 'application/json', 'X-ChapterMind-Renewal': '1',
    },
    body: JSON.stringify(body),
  });
  // Never follow an Access redirect with a bearer or an authorization code.
  if (access && (response.type === 'opaqueredirect' || response.headers.get('content-type')?.includes('text/html'))) {
    throw new AccessRequired();
  }
  return response;
}

async function token() {
  return (await chrome.storage.session.get(key))[key] as string | undefined;
}

type Renewal = { refreshToken: string; refreshExpires: number };

// Only the installation-specific, rotating ChapterMind grant is persisted.
// The WorkOS refresh token stays sealed on the service.
async function renewal(): Promise<Renewal | null> {
  if (!clientId || !chrome.storage.local) return null;
  const item = (await chrome.storage.local.get(renewalKey))[renewalKey];
  return item && typeof item.refreshToken === 'string' && Number.isSafeInteger(item.refreshExpires) ? item : null;
}

async function clearSession() {
  await chrome.storage.local?.remove(renewalKey);
  await chrome.storage.session.remove(key);
}

async function saveSession(response: Response) {
  const data = await response.json();
  if (typeof data.token !== 'string' || !data.token) throw new Error('Missing session');
  if (data.refreshToken !== undefined) {
    if (typeof data.refreshToken !== 'string' || !/^[\w-]{43}$/.test(data.refreshToken) ||
        !Number.isSafeInteger(data.refreshExpires) || data.refreshExpires <= Date.now()) {
      throw new Error('Invalid renewal');
    }
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    await chrome.storage.local.set({
      [renewalKey]: { refreshToken: data.refreshToken, refreshExpires: data.refreshExpires },
    });
  } else {
    await chrome.storage.local?.remove(renewalKey);
  }
  await chrome.storage.session.set({ [key]: data.token });
  return data.token as string;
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
  if (storageOrigin && publicId !== clientId) throw new AccountNotice('Check the ChapterMind account configuration.');
  await checkMovedService();
  if (access) {
    const probe = await accountFetch('/health', {
      credentials: 'include', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10000),
    });
    if (probe.status >= 500) throw new AccountNotice('The account service is unavailable. Try again later.');
    if (probe.status === 429) throw new AccountNotice('Too many requests. Wait a minute and try again.');
    if (!probe.ok || !probe.headers.get('content-type')?.includes('application/json')) throw new AccessRequired();
  }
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
  let code: string;
  try {
    code = callbackCode(result, redirect, state);
  } catch {
    throw new AccountNotice('Chrome could not verify the sign-in callback. Start a new sign-in from this profile.');
  }
  const response = await post('/exchange', undefined, { code, verifier });
  if (response.status === 401) throw new AccountNotice('Sign-in was not accepted. Try again with an authorized account.');
  if (response.status === 403) throw new AccountNotice('Access denied. Check the registered extension ID and service access.');
  if (response.status === 429) throw new AccountNotice('Too many sign-in attempts. Wait a moment and try again.');
  if (!response.ok) throw new AccountNotice('The account service could not complete sign-in. Try again later.');
  return saveSession(response);
}

async function renew(stale: string | undefined) {
  if (!await renewal()) {
    if (stale && stale === await token()) await chrome.storage.session.remove(key);
    return null;
  }
  // Serialize rotation with sign-in, sign-out and other open panels.
  return navigator.locks.request(key, async () => {
    const latest = await token();
    if (latest !== stale) return latest;
    const grant = await renewal();
    if (!grant || grant.refreshExpires <= Date.now()) {
      await clearSession();
      return null;
    }
    const result = await post('/renew', grant.refreshToken);
    if (result.status === 401) {
      await clearSession();
      return null;
    }
    if (!result.ok) throw new Error('Renewal unavailable');
    return saveSession(result);
  });
}

async function verifiedSession(): Promise<{ account: Account; bearer: string } | null> {
  let saved = await token();
  let response = saved ? await post('/session', saved) : null;
  if (!response || response.status === 401) {
    saved = await renew(saved) ?? undefined;
    if (!saved) return null;
    response = await post('/session', saved);
  }
  if (saved !== await token()) return null;
  if ([502, 503, 504].includes(response.status)) throw new SessionCheckUnavailable('Unavailable');
  if (!response.ok) throw new Error('Unavailable');
  const account = await response.json();
  if (!account || typeof account.id !== 'string' || !account.id ||
      typeof account.email !== 'string' || !account.email ||
      !Number.isSafeInteger(account.expires) || account.expires <= Date.now()) throw new Error('Invalid session');
  if (!await belongsToAccount(account.id)) throw new ProfileMismatch();
  return saved === await token() ? { account, bearer: saved! } : null;
}

export async function currentAccount(): Promise<Account | null> {
  return (await verifiedSession())?.account ?? null;
}

async function ownerSession(owner: string) {
  const session = await verifiedSession();
  if (!session || session.account.id !== owner || await token() !== session.bearer) throw new Error('Session changed');
  return session;
}

async function ownerBearer(owner: string) {
  return (await ownerSession(owner)).bearer;
}

export async function signOut() {
  const saved = (await renewal())?.refreshToken ?? await token();
  await clearSession();
  if (saved && !(await post('/logout', saved)).ok) throw new Error('Revocation failed');
}

export const localAccountService = origin === 'http://127.0.0.1:8791';

export async function sendBookmark(owner: string, videoId: string, seconds: number) {
  if (!/^[\w-]{11}$/.test(videoId) || !Number.isSafeInteger(seconds) || seconds < 0 || seconds > 2147483647) {
    throw new Error('Invalid bookmark');
  }
  const saved = await ownerBearer(owner);
  // Match Android's operation ID so retries and round trips keep one bookmark.
  const id = 'bookmark-' + videoId + '-' + seconds;
  const response = await post('/saves', saved, { id, videoId, timestampSeconds: seconds });
  if (!response.ok || await token() !== saved) throw new Error('Save unavailable');
  const { save } = await response.json();
  if (save?.id !== id || save.videoId !== videoId || save.timestampSeconds !== seconds) {
    throw new Error('Unexpected save');
  }
}

export async function librarySession(owner: string, activity?: LibraryActivity) {
  const { bearer, account } = await ownerSession(owner);
  await bindLibrarySession(owner, account.expires, key, bearer);
  async function check() {
    if (!bearer || bearer !== await token() || !await belongsToAccount(owner)) throw new Error('Account changed');
  }
  const request = async (op: string, values: object = {}) => {
    await reserveLibraryRequests(1, activity);
    await check();
    activity?.check();
    const response = await post('/library', bearer, { ...values, owner, op });
    if (!response.ok) throw new Error('Sync ' + response.status);
    const data = await response.json();
    await check();
    return data;
  };
  return Object.assign(request, { check });
}

/** Only a trusted, owner-scoped service may offer this backup. No GitHub token or local data leaves the panel. */
export async function accountRepository(owner: string, op: 'review' | 'push' | 'restore', review?: string) {
  const { bearer, account } = await ownerSession(owner);
  if (account.libraryBackup !== true ||
      (op === 'review' ? review !== undefined : typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review))) {
    throw new Error('Check backup access');
  }
  const response = await post('/repository', bearer, { owner, op, review });
  const data = response.ok ? await response.json() as unknown : undefined;
  if (bearer !== await token()) throw new Error('Account changed');
  return { status: response.status, data };
}

export async function managedBackup(owner: string, operation:
  { op: 'status' | 'retry' | 'disconnect' } | { op: 'start'; alternate?: boolean; includeTopics?: true } |
  { op: 'device-start'; includeTopics: true; allowUniqueName: true } |
  { op: 'device-poll' | 'device-cancel'; state: string } |
  { op: 'finish'; state: string; code: string } |
  { op: 'legacy-index'; name: 'chaptermind-kb' } |
  { op: 'legacy-read'; name: 'chaptermind-kb'; head: string; video: string }) {
  const bearer = await ownerBearer(owner);
  const response = await post('/github-backup', bearer, {owner, ...operation});
  const data = await response.json().catch(() => null);
  if (bearer !== await token() || !await belongsToAccount(owner)) throw new Error('Account changed');
  if ((operation.op === 'legacy-index' || operation.op === 'legacy-read') && !response.ok &&
      ['unlinked', 'approval', 'changed', 'access', 'unsafe', 'missing', 'size', 'content', 'limited', 'disabled']
        .includes(data?.error)) throw new Error(data.error);
  if (response.status === 404 || (response.status === 503 && data?.error === 'disabled')) {
    throw new Error('disabled');
  }
  if ([401, 403].includes(response.status)) throw new Error('session');
  if (response.status === 429) throw new Error('limited');
  if (response.status === 409 && ['account', 'access', 'approval', 'busy', 'collision', 'expired', 'limited', 'unsafe', 'denied']
    .includes(data?.error)) throw new Error(data.error);
  if (!response.ok || !data || typeof data !== 'object' || Array.isArray(data)) throw new Error('unavailable');
  return data as Record<string, unknown>;
}

export async function accountMoments(owner: string) {
  const saved = await ownerBearer(owner);
  // A bodyless POST carries the extension Origin even when a cross-origin GET would omit it.
  const response = await post('/saves/list', saved);
  if (!response.ok) throw new Error('Library unavailable');
  const { saves } = await response.json();
  if (await token() !== saved || !Array.isArray(saves) || saves.length > 100) {
    throw new Error('Invalid library or session');
  }
  return saves.map(row => {
    if (!row || typeof row.videoId !== 'string' || !/^[\w-]{11}$/.test(row.videoId) ||
        !Number.isSafeInteger(row.timestampSeconds) || row.timestampSeconds < 0 ||
        (row.note != null && typeof row.note !== 'string')) throw new Error('Invalid bookmark');
    const seconds: number = row.timestampSeconds;
    return {
      label: String(row.note || 'Saved YouTube video'),
      videoId: String(row.videoId),
      time: Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'),
      url: 'https://www.youtube.com/watch?v=' + row.videoId + '&t=' + seconds + 's',
    };
  });
}

/** Pin one explicit backup workflow to the same verified account and session. */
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

export function bindAccount(openAccount: () => void = () => {}, onAccount?: (account: Account | null, check?: AccountCheck) => void) {
  const status = document.getElementById('account-status')!;
  const button = document.getElementById('account-action') as HTMLButtonElement;
  const shortcut = document.getElementById('account-shortcut') as HTMLButtonElement | null;
  const profile = document.getElementById('account-profile');
  const profileEmail = document.getElementById('profile-email');
  const profileInitial = document.getElementById('profile-initial');
  const unavailable = document.getElementById('account-unavailable');
  if (storageOrigin && unavailable) {
    const help = unavailable.querySelector('[role="status"]');
    if (help) help.textContent = 'Check that Tailscale is on the same network as the ChapterMind computer, then retry. Your local Library is still available.';
  }
  const reconnect = document.getElementById('account-reconnect') as HTMLButtonElement | null;
  const welcome = document.getElementById('setup-card');
  const start = document.getElementById('welcome-sign-in') as HTMLButtonElement | null;
  const notice = document.getElementById('welcome-status');
  if (shortcut) shortcut.onclick = openAccount;
  if (!clientId) return;
  const accessLink = document.getElementById('account-access') as HTMLAnchorElement | null;
  if (accessLink && access) accessLink.href = origin + '/health';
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
    if (busy) return;
    const run = ++revision;
    status.textContent = 'Checking account…';
    disableActions(true);
    if (reconnect) reconnect.disabled = true;
    renderProfile(null);
    onAccount?.(null, { state: 'checking' });
    let blocked = false;
    let profileWarning = '';
    const session = await verifiedSession().catch(error => {
      if (error instanceof ProfileMismatch) profileWarning = error.message;
      blocked = error instanceof AccessRequired;
      return null;
    });
    const account = session?.account ?? null;
    const saved = (await token()) || (await renewal());
    if (run !== revision || busy) return;
    if (account && accessLink) delete accessLink.dataset.required;
    if (accessLink) accessLink.hidden = !access || !(blocked || (!saved && accessLink.dataset.required));
    hasSession = Boolean(saved);
    const signInInfo = document.getElementById('account-signin-info');
    if (signInInfo) signInInfo.hidden = hasSession;
    renderProfile(account);
    // A failed connection leaves a saved session intact. Only a verified
    // response may re-enable account actions or display the previous identity.
    const retry = () => {
      if (run === revision && !busy) void refresh();
    };
    const check: AccountCheck | undefined = profileWarning ? { state: 'switched' }
      : saved && !account ? blocked ? { state: 'access' } : { state: 'offline', retry }
      : undefined;
    if (unavailable) unavailable.hidden = check?.state !== 'offline';
    if (reconnect) {
      reconnect.disabled = check?.state !== 'offline';
      reconnect.onclick = check?.state === 'offline' ? retry : null;
    }
    if (check) onAccount?.(null, check);
    else onAccount?.(account);
    status.textContent = profileWarning ? 'Sync blocked' : account ? 'Signed in' :
      !saved ? 'Guest' : blocked ? 'Access required' : navigator.onLine === false ? 'Offline' : 'Unavailable';
    const note = document.getElementById('account-note');
    if (note && (profileWarning || note.dataset.profileWarning)) {
      if (profileWarning) note.dataset.profileWarning = 'true';
      else delete note.dataset.profileWarning;
      note.textContent = profileWarning;
      if (profileWarning) note.classList.add('is-visible', 'is-error');
      else note.classList.remove('is-visible', 'is-error');
    }
    button.textContent = saved ? 'Sign out' : 'Sign in';
    if (welcome) welcome.dataset.account = saved ? 'session' : 'guest';
    if (start) start.textContent = 'Sign in to ChapterMind';
    if (notice && saved) notice.textContent = profileWarning || (account ? 'Signed in to ChapterMind' : 'Reconnect to check your account.');
    if (notice && !saved && !document.getElementById('account-note')?.textContent) notice.textContent = '';
    disableActions(false);
    if (account) setTimeout(() => {
      if (run === revision) void refresh();
    }, Math.max(500, account.expires - Date.now() + 250));
    else if (saved && !blocked && !profileWarning) setTimeout(() => {
      if (run === revision) void refresh();
    }, 60000);
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[key] && !busy) void refresh();
  });
  if (access) window.addEventListener('focus', () => {
    if (!busy && accessLink && !accessLink.hidden && hasSession) void refresh();
  });
  window.addEventListener('online', () => void refresh());
  window.addEventListener('offline', () => void refresh());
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
    if (reconnect) reconnect.disabled = true;
    onAccount?.(null, { state: 'checking' });
    disableActions(true);
    if (notice) notice.textContent = '';
    if (start) start.textContent = 'Signing in…';
    const leaving = hasSession;
    const note = document.getElementById('account-note')!;
    delete note.dataset.profileWarning;
    if (accessLink) delete accessLink.dataset.required;
    note.textContent = '';
    note.classList.remove('is-visible', 'is-error');
    button.textContent = leaving ? 'Signing out…' : 'Signing in…';
    try {
      // Request permission within the button gesture, before waiting for a lock.
      if (!leaving) await requestAccess();
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock) throw new AccountNotice('An account change is in progress in another panel. Try again shortly.');
        if (leaving) await signOut();
        else if (!await token()) {
          await authorize(clientId);
        }
      });
    } catch (error) {
      if (!leaving && error instanceof AccessRequired && accessLink) {
        accessLink.dataset.required = 'true';
        openAccount();
      }
      note.textContent = !leaving && error instanceof AccountNotice ? error.message
        : leaving ? ((await token().catch(() => true)) || (await renewal().catch(() => true))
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
