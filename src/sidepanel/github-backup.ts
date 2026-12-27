import { callbackCode, managedBackup, type Account, type AccountCheck } from './account';
import { connectByDevice } from './github-device';

export function checkConsent(raw: unknown, state: unknown, redirect: string) {
  if (typeof raw !== 'string' || typeof state !== 'string' || !/^[\w-]{43}$/.test(state)) {
    throw new Error('Invalid authorization');
  }
  const url = new URL(raw);
  const fields = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method'];
  if (url.origin !== 'https://github.com' || url.username || url.password || url.hash ||
      url.pathname !== '/login/oauth/authorize' || url.searchParams.size !== fields.length ||
      fields.some(key => url.searchParams.getAll(key).length !== 1) ||
      !/^[\w.-]{3,100}$/.test(url.searchParams.get('client_id') || '') ||
      url.searchParams.get('state') !== state || url.searchParams.get('redirect_uri') !== redirect ||
      url.searchParams.get('code_challenge_method') !== 'S256' ||
      !/^[\w-]{43}$/.test(url.searchParams.get('code_challenge') || '')) throw new Error('Invalid authorization');
  return url.href;
}

export async function connectGitHub(owner: string, current: () => boolean, alternate = false) {
  const redirect = chrome.identity.getRedirectURL('github');
  const open = async (url: string) => {
    if (!current()) throw new Error('changed');
    const result = await chrome.identity.launchWebAuthFlow({url, interactive: true}).catch(() => undefined);
    if (!current() || !result) throw new Error('cancelled');
    const callback = new URL(result);
    if (callback.username || callback.password || callback.hash || callback.origin + callback.pathname !== redirect) {
      throw new Error('Invalid callback');
    }
    if (callback.searchParams.has('error')) throw new Error('cancelled');
    return callback;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!current()) throw new Error('changed');
    const {url, state, includeTopics} = await managedBackup(owner, {
      op:'start', includeTopics:true, ...(alternate ? {alternate:true} : {}),
    });
    if (includeTopics !== true) throw new Error('scope');
    if (typeof state !== 'string') throw new Error('Invalid authorization');
    const response = await open(checkConsent(url, state, redirect));
    const code = callbackCode(response.href, redirect, state);
    if (!current() || !/^[\w.-]{1,512}$/.test(code)) throw new Error('Invalid callback');
    const data = await managedBackup(owner, {op:'finish',code,state});
    if (!current()) throw new Error('changed');
    if (!data.install) return data;
    if (attempt || typeof data.install !== 'string' ||
        !/^https:\/\/github\.com\/apps\/[a-z0-9-]+\/installations\/new$/.test(data.install)) throw new Error('install');
    // Installation callback values are untrusted. Re-authorize and let GitHub identify the owner.
    await open(data.install);
  }
  throw new Error('install');
}

type Receipt = {
  status: 'available' | 'pending' | 'saved' | 'paused' | 'error';
  repository?: string;
  count?: number;
  savedAt?: number;
  includeTopics?: boolean;
  error?: string;
};

export function parseBackupReceipt(data: Record<string, unknown>): Receipt {
  const {status, repository, count, savedAt, error, includeTopics} = data;
  const linked = typeof repository === 'string' &&
    /^[a-zA-Z0-9-]+\/chaptermind-library(?:-[a-f0-9]{10})?$/.test(repository);
  const verified = linked && typeof count === 'number' && Number.isSafeInteger(count) &&
    count >= 0 && count <= 5500 && typeof savedAt === 'number' && Number.isSafeInteger(savedAt) &&
    savedAt > 0 && savedAt <= 8640000000000000;
  if (typeof status !== 'string' || !['available','pending','saved','paused','error'].includes(status) ||
      (includeTopics !== undefined && (!linked || typeof includeTopics !== 'boolean')) ||
      (repository !== undefined && !linked) || (status === 'available' && linked) ||
      (['saved','paused','error'].includes(status) && !linked) ||
      ((status === 'saved' || savedAt !== undefined || count !== undefined) && !verified) ||
      (status === 'error' ? typeof error !== 'string' || !error : error !== undefined)) {
    throw new Error('Invalid receipt');
  }
  return {status, repository, count, savedAt, error, includeTopics} as Receipt;
}

const problems: Record<string, string> = {
  denied: 'GitHub approval was declined. You can request a new code.',
  account: 'Use the GitHub account that owns this backup. A GitHub account can back up one ChapterMind account.',
  access: 'Check the GitHub App’s access to your private repository, then reconnect.',
  approval: 'Account access has changed. Reconnect to approve automatic backup again.',
  busy: 'Another operation is in progress. Check again in a moment.',
  cancelled: 'Connection canceled. Your account Library is unchanged.',
  collision: 'That name is taken. Create a separate private copy with a new name? The existing repository stays untouched.',
  conflict: 'The repository changed outside ChapterMind. Review its history before retrying.',
  content: 'Backup stopped. Check saved items for private credentials, unsupported data or size limits.',
  changed: 'The Library changed during backup. Try again with the latest version.',
  disabled: 'GitHub backup is unavailable here. Check the ChapterMind account above or use manual setup below.',
  expired: 'Approval expired. Start the connection again.',
  install: 'Install the GitHub App on your personal account, then retry.',
  limited: 'Too many requests. Wait a little before trying again.',
  session: 'Check your ChapterMind sign-in and try again.',
  scope: 'This service could not confirm what would be backed up. No GitHub approval was requested.',
  unsafe: 'Check repository privacy, collaborators and ownership before retrying.',
  unavailable: 'Couldn’t verify GitHub backup. Check your connection and try again.',
};

const problem = (code: string) => Object.hasOwn(problems, code) ? problems[code]! : problems.unavailable!;

type Operation = 'status' | 'connect' | 'alternate' | 'device' | 'retry' | 'disconnect';

export function bindGitHubBackup(signIn: () => void, linked?: (available: boolean) => void) {
  const card = document.querySelector<HTMLDetailsElement>('#library-sync-card');
  const box = document.getElementById('managed-github');
  if (!card || !box) return () => {};
  const action = box.querySelector<HTMLButtonElement>('#managed-gh-connect')!;
  const label = box.querySelector('#managed-gh-label')!;
  const disconnect = box.querySelector<HTMLButtonElement>('#managed-gh-disconnect')!;
  const cancel = box.querySelector<HTMLButtonElement>('#managed-gh-cancel')!;
  const link = box.querySelector<HTMLAnchorElement>('#managed-gh-open')!;
  const notice = box.querySelector('#managed-gh-status')!;
  const badge = box.querySelector('#managed-gh-badge')!;
  const identity = box.querySelector<HTMLElement>('#managed-gh-owner')!;
  const email = box.querySelector('#managed-gh-email')!;
  const description = box.querySelector('#managed-gh-description')!;
  const consent = description.textContent;
  const receipt = box.querySelector<HTMLElement>('#managed-gh-receipt')!;
  const count = box.querySelector('#managed-gh-count')!;
  const last = box.querySelector('#managed-gh-last')!;
  const other = box.querySelector<HTMLElement>('#managed-gh-other');
  const device = box.querySelector<HTMLButtonElement>('#managed-gh-device');
  const pair = box.querySelector<HTMLElement>('#managed-gh-pair');
  const display = box.querySelector<HTMLElement>('#managed-gh-code');
  const expiresAt = box.querySelector<HTMLElement>('#managed-gh-expires');
  const stop = box.querySelector<HTMLButtonElement>('#managed-gh-stop');
  let deviceFlow = false;
  let pairing: AbortController | undefined;
  const waitingNotice = 'Keep this panel open. Never share your code.';
  let expiresTimer: ReturnType<typeof setTimeout> | undefined;
  const clearCode = () => {
    clearTimeout(expiresTimer);
    if (pair) pair.hidden = true;
    if (display) display.textContent = '';
    if (expiresAt) expiresAt.textContent = '';
  };
  let owner = '', sequence = 0, polls = 0;
  let recover = signIn;
  let next: Operation = 'status';
  let timer: ReturnType<typeof setTimeout> | undefined;

  const offer = (operation: Operation, text: string) => {
    next = operation;
    if (other) other.hidden = !owner || !deviceFlow || operation !== 'connect';
    if (operation === 'connect' || operation === 'alternate') description.textContent = consent;
    label.textContent = text;
    action.hidden = false;
    action.classList.toggle('btn-primary', operation !== 'status');
    action.classList.toggle('btn-secondary', operation === 'status');
    cancel.hidden = operation !== 'alternate';
  };

  // A verified ChapterMind session is separate from the GitHub App installation.
  // Don't leave a prior receipt or its actions on screen after a failed check.
  const clearReceipt = () => {
    link.hidden = disconnect.hidden = receipt.hidden = true;
    link.removeAttribute('href');
    count.textContent = last.textContent = '';
    description.textContent = consent;
  };

  const paint = (data: Receipt) => {
    box.dataset.state = data.status;
    linked?.(!!data.repository && (data.status === 'saved' || data.status === 'pending'));
    description.textContent = data.repository
      ? data.includeTopics
        ? 'Includes account videos, notes and topic rules. Photos and API keys stay out.'
        : 'Includes account videos and notes. This connection excludes topic rules, photos and API keys.'
      : consent;
    badge.textContent = {
      available:'Not linked', saved:'Backed up', pending:data.repository ? 'Queued' : 'Connecting…',
      paused:'Paused', error:'Check backup',
    }[data.status];
    link.hidden = !data.repository;
    if (data.repository) link.href = 'https://github.com/' + data.repository;
    else link.removeAttribute('href');
    disconnect.hidden = !data.repository || data.status === 'paused';
    const saved = data.savedAt !== undefined;
    receipt.hidden = !data.repository;
    const total = saved ? data.count + (data.count === 1 ? ' video' : ' videos') : '';
    count.textContent = !saved ? '' : data.status === 'saved' ? total + ' backed up' : 'Last successful backup · ' + total;
    last.textContent = [data.repository, saved ? 'Saved ' + new Date(data.savedAt!).toLocaleString() : '']
      .filter(Boolean).join(' · ');
    switch (data.status) {
      case 'available':
        notice.textContent = 'Connect once here. Your phone uses this account without another GitHub sign-in. Each GitHub login can back up one ChapterMind account.';
        offer('connect', 'Connect GitHub');
        break;
      case 'pending':
        notice.textContent = data.repository
          ? 'GitHub is linked to this account. Waiting for the latest backup to finish.'
          : 'Checking the GitHub connection. A repository hasn’t been confirmed yet.';
        offer('status', 'Refresh');
        break;
      case 'saved':
        notice.textContent = 'This account backs up changes from all synced devices. GitHub keeps earlier versions, including deleted items.';
        offer('status', 'Refresh');
        break;
      case 'paused':
        notice.textContent = 'Automatic backup stopped. Your repository stays on GitHub.';
        offer('connect', 'Reconnect GitHub');
        break;
      case 'error':
        notice.textContent = problem(data.error!);
        if (['access','approval','account'].includes(data.error!)) offer('connect', 'Reconnect GitHub');
        else offer('retry', 'Retry backup');
        break;
    }
  };

  const run = async (op: Operation) => {
    if (!owner) return recover();
    if (pairing) return;
    const byDevice = op === 'device';
    if (byDevice && (!deviceFlow || !pair || !display || !expiresAt || !stop || other?.hidden !== false)) return;
    const id = ++sequence;
    const current = () => id === sequence;
    const connecting = op === 'connect' || op === 'alternate' || byDevice;
    const wasLinked = !link.hidden;
    clearTimeout(timer);
    action.disabled = disconnect.disabled = true;
    if (other) other.hidden = true;
    cancel.hidden = true;
    box.dataset.state = 'checking';
    badge.textContent = connecting ? 'Connecting…' : 'Checking…';
    if (op === 'status' || op === 'retry') notice.textContent = 'Checking this account’s GitHub backup…';
    if (connecting) notice.textContent = 'Approve access on GitHub. One GitHub login can back up one ChapterMind account.';
    if (op === 'disconnect') {
      linked?.(false);
      notice.textContent = 'Stopping automatic backup…';
    }
    if (byDevice) {
      pairing = new AbortController();
      action.hidden = true;
      notice.textContent = 'Requesting a one-time code from GitHub…';
    }
    try {
      const result = op === 'device' ? await connectByDevice(owner, pairing!.signal, value => {
        if (!current()) return;
        badge.textContent = 'Waiting for GitHub';
        notice.textContent = waitingNotice;
        display!.textContent = value.userCode;
        expiresAt!.textContent = 'Expires at ' + new Date(value.expires).toLocaleTimeString();
        pair!.hidden = false;
        expiresTimer = setTimeout(clearCode, Math.max(0, value.expires - Date.now()));
        stop!.focus();
      }, retry => {
        if (!current() || pair?.hidden || pairing?.signal.aborted) return;
        notice.textContent = retry ? 'Reconnecting to ChapterMind. Keep this panel open and use the same code.' : waitingNotice;
      }) : connecting ? await connectGitHub(owner, current, op === 'alternate') :
        await managedBackup(owner, {op});
      if (!current()) return;
      const data = parseBackupReceipt(result);
      if (op === 'status') deviceFlow = result.deviceFlow === true;
      paint(data);
      if (data.status === 'pending' && card.open && polls++ < 10) {
        timer = setTimeout(() => void run('status'), 4000);
      }
    } catch (e) {
      if (!current()) return;
      linked?.(false);
      const reason = e instanceof Error ? e.message : '';
      clearReceipt();
      notice.textContent = problem(reason);
      const neutral = ['disabled', 'cancelled'].includes(reason);
      box.dataset.state = neutral ? 'available' : 'error';
      badge.textContent = reason === 'disabled' ? 'Unavailable' : reason === 'cancelled' ? 'Canceled' : 'Check backup';
      if (byDevice && reason === 'cancelled') {
        // A poll could already have completed on GitHub when the user stopped waiting.
        badge.textContent = 'Waiting stopped';
        notice.textContent = 'Stopped waiting. Check this account for the latest backup status.';
        offer('status', 'Check backup');
      } else if (byDevice && ['expired','denied'].includes(reason)) offer('connect', 'Connect GitHub');
      else if (reason === 'collision' && connecting) offer('alternate', 'Use a new name');
      else if (connecting && !wasLinked && ['cancelled','expired','install'].includes(reason)) {
        offer('connect', 'Connect GitHub');
      } else offer('status', 'Check again');
    } finally {
      if (current()) {
        pairing = undefined;
        clearCode();
        action.disabled = disconnect.disabled = false;
        if (byDevice && card.open) action.focus();
      }
    }
  };
  if (device) device.onclick = () => { polls = 0; void run('device'); };
  if (stop) stop.onclick = () => {
    clearCode();
    pairing?.abort();
  };
  action.onclick = () => { polls = 0; void run(next); };
  cancel.onclick = () => void run('status');
  disconnect.onclick = () => {
    if (confirm('Stop GitHub backup for this ChapterMind account on all devices? Your Library sync settings will stay the same. The repository and its history stay on GitHub.')) {
      void run('disconnect');
    }
  };
  card.addEventListener('toggle', () => {
    clearTimeout(timer);
    if (owner && card.open && !action.disabled) { polls = 0; void run('status'); }
  });
  return (account: Account | null, check?: AccountCheck) => {
    identity.hidden = !account;
    email.textContent = account?.email ?? '';
    if (account && owner === account.id) return;
    owner = account?.id || '';
    sequence++;
    pairing?.abort();
    pairing = undefined;
    deviceFlow = false;
    clearCode();
    polls = 0;
    clearTimeout(timer);
    paint({status:'available'});
    action.disabled = disconnect.disabled = false;
    recover = signIn;
    if (!owner && check) {
      box.dataset.state = check.state === 'checking' ? 'checking' : 'error';
      if (check.state === 'offline') {
        badge.textContent = 'Unavailable';
        notice.textContent = 'Reconnect to ChapterMind to check this account’s GitHub backup.';
        recover = check.retry;
        offer('status', 'Retry connection');
      } else if (check.state === 'checking') {
        badge.textContent = 'Checking…';
        notice.textContent = 'Checking your ChapterMind account…';
        offer('status', 'Checking account…');
        action.disabled = true;
      } else {
        badge.textContent = 'Check account';
        notice.textContent = check.state === 'switched'
          ? 'This profile belongs to a different ChapterMind account.'
          : 'Complete the access check to see your GitHub backup.';
        offer('status', 'Open account');
      }
    } else if (!owner) {
      badge.textContent = 'Optional';
      notice.textContent = 'Sign in with the ChapterMind account you use on your phone. You only need to connect GitHub once.';
      offer('connect', 'Sign in to ChapterMind');
    } else {
      offer('status', 'Check backup');
      badge.textContent = 'Not checked';
      notice.textContent = 'Check GitHub backup for this ChapterMind account.';
      if (card.open) void run('status');
    }
  };
}
