import type { LibrarySyncState } from './account-sync';

const states: Record<LibrarySyncState, [string, string, string]> = {
  guest: ['This browser', 'Account sync is off', 'Sign in to sync your account Library across devices.'],
  checking: ['Checking…', 'Checking account sync…', 'Your account and local Library are being checked.'],
  paused: ['Paused', 'Library sync is paused', 'Resume in Account to get updates from your other devices.'],
  switched: ['Check account', 'Separate browser profile needed', 'Another account used this profile. Open Account to review your settings.'],
  syncing: ['Syncing…', 'Syncing your Library…', 'Checking for changes across devices.'],
  synced: ['Library synced', 'Synced across devices', 'Your videos, notes and AI analyses follow your ChapterMind account.'],
  account: ['Library synced', 'Account Library synced', 'Your account videos and notes follow you. Local-only videos stay here.'],
  partial: ['Partial sync', 'Some changes are pending', 'Open Account to review pending changes and conflicts.'],
  offline: ['Incomplete', 'Sync incomplete', 'Check your connection. ChapterMind will try again.'],
};

// A backup receipt cannot stand in for the account sync result.
export function showLibrarySync(state: LibrarySyncState) {
  const title = document.getElementById('library-sync-title');
  const copy = document.getElementById('library-sync-copy');
  const summary = document.getElementById('sum-library');
  if (!title || !copy || !summary) return;
  [summary.textContent, title.textContent, copy.textContent] = states[state];
  summary.dataset.sync = state;
  const panel = title.closest<HTMLElement>('.library-sync-state');
  if (panel) panel.dataset.sync = state;
}

export function showManualSettings(repo: string, autoPush: boolean) {
  const summary = document.getElementById('manual-gh-summary');
  if (summary) summary.textContent = repo ? autoPush ? 'Manual auto-push on' : 'Manual repository configured' : '';
  for (const id of ['git-push-btn', 'git-fetch-btn', 'git-open-btn', 'manual-gh-import']) {
    const button = document.getElementById(id);
    if (button) button.hidden = !repo;
  }
}

export function bindManualSetup() {
  const advanced = document.getElementById('managed-gh-advanced');
  const manual = document.getElementById('manual-github');
  const card = document.querySelector<HTMLDetailsElement>('#library-sync-card');
  if (!advanced || !manual || !card) return;
  const fold = (hidden: boolean) => {
    manual.hidden = hidden;
    advanced.setAttribute('aria-expanded', String(!hidden));
    if (hidden) {
      const field = manual.querySelector<HTMLInputElement>('#set-gh-token');
      if (field) field.type = 'password';
      const toggle = manual.querySelector('#toggle-gh-token-btn');
      if (toggle) {
        toggle.textContent = 'Show';
        toggle.setAttribute('aria-pressed', 'false');
      }
    }
  };
  advanced.onclick = () => fold(!manual.hidden);
  card.addEventListener('toggle', () => { if (!card.open) fold(true); });
  document.querySelectorAll('.tab').forEach(tab => tab.addEventListener('click', () => {
    if (tab.getAttribute('data-tab') !== 'settings') fold(true);
  }));
}
