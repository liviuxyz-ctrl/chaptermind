import { policyNotice } from './channel-policy';
import type { LinkStatus } from './channel-follow';

export const FILE_ISSUE_KEY = 'cm.channel.file-issue.v1';

const notices = {
  policy: 'Updates paused. ' + policyNotice,
  permission: 'Updates paused. In Discovery, choose Follow file to restore read access.',
  unavailable: 'Updates paused. Make the file available, then choose Check now in Discovery.',
  invalid: 'Updates paused. Restore a valid file with the same history, then choose Check now in Discovery.',
  manual: 'Automatic checks unavailable. Choose Check now in Discovery to refresh the file.',
};

// Called under the file check lock. A healthy or unlinked profile needs no marker.
export async function recordFileIssue(status: LinkStatus) {
  const prior = (await chrome.storage.local.get(FILE_ISSUE_KEY))[FILE_ISSUE_KEY];
  if (Object.hasOwn(notices, status)) {
    if (prior !== status) await chrome.storage.local.set({ [FILE_ISSUE_KEY]: status });
  } else if (prior !== undefined) {
    await chrome.storage.local.remove(FILE_ISSUE_KEY);
  }
}

// Display the last check without opening the handle or waking the scheduler.
export function watchFileIssue(node: HTMLElement) {
  let changed = false;
  function show(value: unknown) {
    node.textContent = typeof value === 'string' && Object.hasOwn(notices, value)
      ? notices[value as keyof typeof notices] : '';
    node.hidden = !node.textContent;
  }
  function update(data: Record<string, chrome.storage.StorageChange>, area: string) {
    if (area !== 'local' || !data[FILE_ISSUE_KEY]) return;
    changed = true;
    show(data[FILE_ISSUE_KEY].newValue);
  }
  node.hidden = true;
  node.setAttribute('role', 'status');
  chrome.storage.onChanged.addListener(update);
  void chrome.storage.local.get(FILE_ISSUE_KEY).then(data => {
    if (!changed) show(data[FILE_ISSUE_KEY]);
  }).catch(() => { /* Keep listening for the next successful check. */ });
  return () => {
    changed = true;
    chrome.storage.onChanged.removeListener(update);
  };
}
