import type { Account } from './account';
import { commitBackup, linkedBackup, reviewBackup, zipBackup, type BackupReview, type ImportResult } from './backup-import';
import { confirmAction } from './components/confirm-dialog';

const issues: Record<string, string> = {
  archive: 'Choose an intact GitHub ZIP. Encrypted archives and links are unsupported.',
  index: 'Choose a backup with a single valid ChapterMind index.json and a videos folder.',
  size: 'The file exceeds the limits. Use a ZIP under 32 MB with up to 24 MB of Library JSON.',
  content: 'This backup includes unsupported or sensitive data. Review the original files.',
  disabled: 'Linked imports are unavailable on this service. Choose the GitHub ZIP instead.',
  unlinked: 'Connect GitHub first, or choose the GitHub ZIP.',
  approval: 'The GitHub App needs access to the old repository. You can use its ZIP instead.',
  unsafe: 'Use a private repository you own, or check the source of a ZIP before importing.',
  access: 'The linked account cannot read this repository. Check GitHub access.',
  missing: 'The old backup was not found. Check repository access or choose a ZIP.',
  changed: 'The source changed. Review it again before importing.',
  limited: 'GitHub is limiting requests. Wait before trying again, or use a ZIP.',
  session: 'Check the account and browser profile, then review the backup again.',
  stopped: 'Import stopped.',
  paused: 'Resume Library sync in Account before importing a backup.',
  verify: 'A new save could not be verified. Check your Library before retrying.',
};

export function importIssue(problem: unknown) {
  const code = problem instanceof Error ? problem.message : '';
  if (code === 'Account changed' || code === 'Session changed' || code === 'Sync 401' || code === 'Sync 403') {
    return issues.session!;
  }
  if (code === 'Sync 429') return 'The account service is busy. Wait before trying again.';
  if (Object.hasOwn(issues, code)) return issues[code]!;
  return 'Could not finish the review. Check your backup, account and connection, then try again.';
}

export function importReceipt({ created, topics, conflicts }: ImportResult) {
  const saved = created ? 'Verified ' + created + (created === 1 ? ' new video' : ' new videos') +
    (topics ? ' and topic rules' : '') + '.' : topics ? 'Verified topic rules.' : 'Nothing added.';
  const preserved = conflicts === 1 ? ' Kept one newer change.' : conflicts ? ' Kept ' + conflicts + ' newer changes.' : '';
  return saved + preserved;
}

export function bindBackupImport(openAccount: () => void, refresh: () => Promise<void>) {
  const el = (id: string) => document.getElementById('legacy-import-' + id)!;
  const btn = (id: string) => el(id) as HTMLButtonElement;
  const status = el('status'), source = el('source'), area = el('review'), items = el('items');
  const file = el('file') as HTMLInputElement;
  const all = el('all') as HTMLInputElement;
  const topics = el('topics') as HTMLInputElement;
  const cancel = btn('close'), submit = btn('confirm'), login = btn('login');
  const linked = document.getElementById('legacy-linked-source')!;
  let reviewingLinked = false;
  let saving = false;
  let stopped = false;
  let generation = 0;
  let account: Account | null = null;
  let pending: BackupReview | undefined;
  const selected = new Set<string>();

  function show(message = '', state = '') {
    status.dataset.result = state;
    status.textContent = message;
  }

  function clear() {
    generation++;
    pending = undefined;
    selected.clear();
    reviewingLinked = false;
    saving = stopped = false;
    cancel.disabled = false;
    el('help').hidden = false;
    items.replaceChildren();
    file.value = '';
    topics.checked = false;
    all.checked = all.indeterminate = false;
    el('summary').textContent = document.getElementById('legacy-topic-list')!.textContent = '';
    cancel.hidden = area.hidden = true;
    source.hidden = !account;
    login.hidden = !!account;
    el('destination').textContent = account ? 'Import into ' + account.email : 'Sign in to choose your destination account.';
    show();
  }

  function count() {
    all.indeterminate = selected.size > 0 && selected.size !== pending?.newEntries.length;
    all.checked = selected.size > 0 && !all.indeterminate;
    submit.disabled = selected.size === 0 && !topics.checked;
    submit.textContent = selected.size
      ? 'Import ' + selected.size + (selected.size === 1 ? ' video' : ' videos') + (topics.checked ? ' and topics' : '')
      : topics.checked ? 'Import topics' : 'Select videos';
  }

  function render(review: BackupReview) {
    pending = review;
    const total = review.newEntries.length;
    const stats = [total + ' missing', review.existing + ' already saved or protected'];
    if (review.trash) stats.push(review.trash + ' in backup Trash');
    if (review.orphaned) stats.push(review.orphaned + ' unlisted');
    if (review.invalid) stats.push(review.invalid + ' missing or invalid files');
    if (review.topicsSkipped) stats.push('existing topics kept');
    show(review.source + ' · ' + stats.join(' · '));
    if (!total && !review.topics) {
      cancel.textContent = 'Choose another backup';
      return;
    }
    area.hidden = false;
    el('summary').textContent = total ? 'Choose what to add. Existing videos are protected.' : 'Only topics are missing.';
    items.hidden = document.getElementById('legacy-toggle-row')!.hidden = !total;
    const fragment = document.createDocumentFragment();
    for (const entry of review.newEntries) {
      const row = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = true;
      selected.add(entry.videoId);
      box.onchange = () => {
        if (box.checked) selected.add(entry.videoId);
        else selected.delete(entry.videoId);
        count();
      };
      const title = document.createElement('bdi');
      title.textContent = entry.title;
      row.append(box, title);
      fragment.append(row);
    }
    items.replaceChildren(fragment);
    document.getElementById('legacy-topics-row')!.hidden = !review.topics;
    const topicList = document.getElementById('legacy-topic-list')!;
    topicList.hidden = !review.topics;
    if (review.topics) {
      const { topicsCare, topicsIgnore, topicsAllow } = review.topics;
      const n = topicsCare.length + topicsIgnore.length + topicsAllow.length;
      document.getElementById('legacy-topic-count')!.textContent = 'Also add ' + n + (n === 1 ? ' topic rule' : ' topic rules');
      topicList.textContent = [topicsCare.length && 'Priority · ' + topicsCare.join(', '),
        topicsIgnore.length && 'Skip topics · ' + topicsIgnore.join(', '),
        topicsAllow.length && 'Allow · ' + topicsAllow.join(', ')].filter(Boolean).join(' / ');
    }
    count();
  }

  async function review(chosen?: File) {
    if (!account || source.hidden || (!chosen && linked.hidden)) return;
    const owner = account.id;
    clear();
    const version = generation;
    const check = () => { if (version !== generation) throw new Error('changed'); };
    reviewingLinked = !chosen;
    source.hidden = true;
    el('help').hidden = true;
    cancel.hidden = false;
    cancel.textContent = 'Cancel';
    show(chosen ? 'Checking the ZIP on this device…' : 'Checking GitHub access…');
    try {
      const input = chosen ? await zipBackup(chosen) : await linkedBackup(owner);
      check();
      const plan = await reviewBackup(owner, input, check, (done, total, wait) => {
        check();
        show('Checking missing videos · ' + done + ' of ' + total + (wait ? ' · continuing in ' + wait + 's' : ''));
      });
      check();
      render(plan);
    } catch (problem) {
      if (version !== generation) return;
      clear();
      show(importIssue(problem), 'error');
    }
  }

  const toggle = btn('toggle');
  const body = el('body');
  toggle.onclick = () => {
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', String(!body.hidden));
    if (body.hidden && !cancel.hidden && !saving) clear();
  };
  login.onclick = openAccount;
  btn('zip').onclick = () => file.click();
  file.onchange = () => { if (file.files?.[0]) void review(file.files[0]); };
  btn('github').onclick = () => void review();
  cancel.onclick = () => {
    if (!saving) return clear();
    stopped = cancel.disabled = true;
    show('Stopping after the current request…');
  };
  topics.onchange = count;
  all.onchange = () => {
    selected.clear();
    if (all.checked) for (const entry of pending?.newEntries ?? []) selected.add(entry.videoId);
    for (const box of items.querySelectorAll('input')) box.checked = all.checked;
    count();
  };

  submit.onclick = async () => {
    if (!account || !pending || submit.disabled) return;
    const version = generation;
    const destination = account;
    const plan = pending;
    const chosen = new Set(selected);
    const includeTopics = topics.checked;
    const check = () => {
      if (generation !== version) throw new Error('changed');
      if (stopped) throw new Error('stopped');
    };
    const label = submit.textContent!;
    submit.disabled = true;
    const yes = await confirmAction({
      title: label + '?',
      message: 'Destination · ' + destination.email + '. Only missing items will be added to this account and synced to its devices. The original backup stays unchanged.',
      confirmLabel: 'Import to this account', danger: false,
    });
    if (version !== generation) return;
    if (!yes) { count(); return; }
    saving = true;
    area.hidden = true;
    cancel.textContent = 'Stop import';
    show('Importing selected items…');
    try {
      const result = await commitBackup(destination.id, plan, chosen, includeTopics, check, (done, total, wait) => {
        check();
        show('Importing · ' + done + ' of ' + total + (wait ? ' · continuing in ' + wait + 's' : ''));
      });
      check();
      clear();
      show(importReceipt(result), result.created || result.topics ? 'saved' : '');
    } catch (problem) {
      if (generation !== version) return;
      clear();
      show(importIssue(problem) + ' Saved items stay in your Library. Review again to continue.',
        problem instanceof Error && problem.message === 'stopped' ? '' : 'error');
    }
    // Never queue a regular sync inside its own navigator.locks callback.
    void refresh().catch(() => {});
  };
  clear();
  return {
    account(next: Account | null) {
      account = next;
      linked.hidden = true;
      clear();
    },
    linked(available: boolean) {
      linked.hidden = !account || !available;
      if (reviewingLinked && linked.hidden) {
        clear();
        show('GitHub access changed. Check the connection or choose a ZIP.', 'error');
      }
    },
  };
}
