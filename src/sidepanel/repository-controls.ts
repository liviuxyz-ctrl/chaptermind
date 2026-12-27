import { accountRepository, type Account } from './account';

type Operation = 'review' | 'push' | 'restore';
type Status = 'current' | 'changes' | 'missing' | 'saved' | 'restored';
type Receipt = {
  status: Status;
  videos: number;
  bookmarks: number;
  trashed: number;
  missingVideos: number;
  missingBookmarks: number;
  head: string;
  review?: string;
};

const count = (n: number, kind: string) => n + ' ' + kind + (n === 1 ? '' : 's');

export function parseReceipt(data: unknown, op: Operation) {
  const x = data as Partial<Receipt>;
  const expected: Record<Operation, Status[]> = {
    review: ['current', 'changes', 'missing'], push: ['current', 'saved'], restore: ['restored'],
  };
  if (!x || !expected[op].includes(x.status!) || typeof x.head !== 'string' || !/^[a-f0-9]{7}$/.test(x.head) ||
    ![x.videos, x.bookmarks, x.trashed, x.missingVideos, x.missingBookmarks]
      .every(n => Number.isSafeInteger(n) && n! >= 0 && n! <= 10000) ||
    (['missing', 'restored'].includes(x.status!) !== Boolean(x.missingVideos || x.missingBookmarks)) ||
    (op === 'review' && (typeof x.review !== 'string' || !/^[a-f0-9]{64}$/.test(x.review)))) {
    throw new Error('Invalid receipt');
  }
  return x as Receipt;
}

export function describeBackup(x: Receipt) {
  if (x.status === 'missing' || x.status === 'restored') {
    const missing = [x.missingVideos && count(x.missingVideos, 'video'), x.missingBookmarks && count(x.missingBookmarks, 'bookmark')]
      .filter(Boolean).join(' and ');
    return x.status === 'restored' ? 'Restored ' + missing + '. Refresh your Library to see the changes.'
      : 'Only in the backup · ' + missing + '. Restore adds missing items and leaves existing videos and Trash alone.';
  }
  if (!x.videos && !x.bookmarks && !x.trashed) return 'No account saves to back up yet.';
  const summary = [count(x.videos, 'video'), count(x.bookmarks, 'bookmark'), x.trashed && (x.trashed + ' in Trash')]
    .filter(Boolean).join(' · ');
  if (x.status === 'changes') return 'Ready to back up · ' + summary;
  return (x.status === 'current' ? 'Up to date' : 'Backed up') + ' · ' + summary;
}

export function backupProblem(code: number) {
  switch (code) {
    case 401: return 'Your session ended. Sign in and check the backup again.';
    case 403: return 'Private access could not be verified. Check your account and repository access.';
    case 404: return 'Private backup is unavailable for this account.';
    case 409: return 'The Library or backup changed. Check again before continuing.';
    case 413: return 'This Library is too large for one backup. Your existing backup is unchanged.';
    case 422: return 'Backup paused. Check for unsupported data, private images or credentials in saved items.';
    case 429: return 'Another check may be running. Wait a minute and try again.';
    default: return 'Couldn’t confirm the backup. Check your connection, then check the backup again.';
  }
}

export function bindRepository(afterRestore: () => Promise<unknown>) {
  const section = document.getElementById('account-repository');
  const check = document.querySelector<HTMLButtonElement>('#repository-check');
  const apply = document.querySelector<HTMLButtonElement>('#repository-apply');
  const notice = document.getElementById('repository-notice');
  let revision = 0;
  return (account: Account | null) => {
    const current = ++revision;
    if (!section || !check || !apply || !notice) return;
    section.hidden = account?.libraryBackup !== true;
    check.onclick = apply.onclick = null;
    apply.hidden = true;
    check.disabled = false;
    notice.textContent = '';
    notice.classList.remove('is-error');
    section.removeAttribute('aria-busy');
    if (!account || section.hidden) return;
    const owner = account.id;
    let busy = false;
    const run = async (op: Operation, review?: string) => {
      if (current !== revision || busy) return;
      busy = true;
      check.disabled = true;
      apply.hidden = true;
      apply.onclick = null;
      section.setAttribute('aria-busy', 'true');
      notice.classList.remove('is-error');
      notice.textContent = op === 'review' ? 'Comparing with your account…'
        : op === 'push' ? 'Backing up your Library…' : 'Restoring missing items…';
      try {
        const response = await accountRepository(owner, op, review);
        if (current !== revision) return;
        if (response.status !== 200) {
          notice.classList.add('is-error');
          notice.textContent = backupProblem(response.status);
          return;
        }
        const receipt = parseReceipt(response.data, op);
        notice.textContent = describeBackup(receipt);
        if (receipt.status === 'changes' || receipt.status === 'missing') {
          const restore = receipt.status === 'missing';
          apply.hidden = false;
          apply.textContent = restore ? 'Restore missing items' : 'Back up now';
          apply.onclick = () => void run(restore ? 'restore' : 'push', receipt.review);
        } else if (receipt.status === 'restored') {
          await afterRestore().catch(() => undefined);
        }
      } catch {
        if (current === revision) {
          notice.classList.add('is-error');
          notice.textContent = backupProblem(0);
        }
      } finally {
        if (current === revision) {
          section.removeAttribute('aria-busy');
          check.disabled = false;
          busy = false;
        }
      }
    };
    check.onclick = () => void run('review');
  };
}
