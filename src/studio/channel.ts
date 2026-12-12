import { ChannelPolicyError, policyNotice } from '../shared/channel-policy';
import { coverageNotice, loadChannel, saveDecision, importChannel } from '../shared/channel';
import { pickChannelFile, supportsChannelLink, unlinkChannelFile, type OpenChannelFile } from '../shared/channel-link';
import { CHANNEL_MESSAGES, checkChannelFile, type LinkStatus } from '../shared/channel-follow';

const fileState: Record<LinkStatus, string> = {
  unlinked: 'Follow a trusted file for automatic updates while Discovery is open. Read access only.',
  updated: 'File updated. Keep Discovery open for checks about once a minute.',
  unchanged: 'Following this file. Keep Discovery open for checks about once a minute.',
  permission: 'Updates paused. Choose Follow file to allow read access again.',
  unavailable: 'Updates paused. Check the file is available, then choose Check now.',
  invalid: 'Update rejected. Checks paused. Restore a valid file with the same history, then choose Check now. Your last good snapshot is still here.',
  policy: 'Updates paused. ' + policyNotice,
  manual: 'Background checks are unavailable. Use Check now to read the file.',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

function button(label: string, click: () => void) {
  const b = el('button', label, 'btn btn-sm');
  b.type = 'button';
  b.onclick = click;
  return b;
}

function date(value: string) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toLocaleString() : 'Unknown';
}

export function mountChannel(root: HTMLElement, spaceId: string) {
  let disposed = false;
  let busy = false;
  let refreshNeeded = false;
  const changes = new BroadcastChannel(CHANNEL_MESSAGES);
  const supported = supportsChannelLink();
  const openFile: OpenChannelFile = {};
  const input = el('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.hidden = true;
  const pick = button('Import snapshot', () => input.click());
  const follow = button('Follow file', () => void update(() => pickChannelFile(openFile),
    'Could not follow that file. Choose a readable snapshot of the same channel.', true));
  const check = button('Check now', () => void update(undefined, undefined, true));
  const disconnect = button('Disconnect', () => void update(unlinkChannelFile,
    'Could not disconnect the file. Try again.', true));
  const linkStatus = el('p', '', 'channel-link-status');
  linkStatus.setAttribute('role', 'status');
  function showFileState(value: LinkStatus) {
    if (value !== 'updated' && value !== 'unchanged' && value !== 'manual') openFile.current = undefined;
    linkStatus.textContent = fileState[value];
    check.hidden = disconnect.hidden = value === 'unlinked';
    follow.classList.toggle('btn-primary', value === 'unlinked' || value === 'permission');
  }
  showFileState('unlinked');
  let undo = button('Undo last decision', () => {});
  undo.disabled = true;
  const undoHint = el('p', '', 'channel-undo-hint');
  undoHint.id = 'discovery-undo-hint';
  const status = el('p', '', 'channel-status');
  status.setAttribute('role', 'status');
  const body = el('div', '', 'channel-list');
  const controls = el('div', '', 'channel-actions');
  if (supported) controls.append(follow, check, disconnect);
  controls.append(input, pick, undo);
  const hero = el('div', '', 'channel-hero');
  const source = el('p', 'Reading local channel data…');
  hero.append(el('h2', 'Channel inbox'), source,
    el('p', 'Already known hides a listing in this Space. Useful marks it for reference. Neither adds it to your Library.'),
    controls, undoHint);
  if (!supported) {
    linkStatus.id = 'channel-manual-updates';
    linkStatus.textContent = 'Manual updates only. This browser can’t follow a file. When Runtime updates the snapshot, choose Import snapshot again and select the updated JSON file.';
    pick.setAttribute('aria-describedby', linkStatus.id);
  }
  hero.append(linkStatus);
  root.replaceChildren(hero, status, body);

  async function update(write?: () => Promise<unknown>,
    failure = 'Could not save this decision. Check the latest listing and try again.', readFile = false) {
    if (disposed || busy) return;
    // Inert controls lose focus, and the next snapshot replaces the cards
    // and Undo button. Only restore focus that belonged to this view.
    const active = document.activeElement;
    const previous = active instanceof HTMLElement && root.contains(active) ? active : null;
    const priorUndo = undo;
    busy = controls.inert = body.inert = true;
    undo.disabled = true;
    undoHint.textContent = '';
    status.textContent = 'Reading snapshot…';
    let error = '';
    try {
      let notify = false;
      if (write) {
        try {
          notify = await write() !== 'cancelled';
        } catch (cause) {
          error = (cause instanceof ChannelPolicyError ? policyNotice : failure) + ' ';
        }
      }
      if (supported && readFile) {
        const state = await checkChannelFile(openFile).catch(() => 'unavailable' as const);
        if (!disposed) {
          showFileState(state);
          // The alarm is shared across tabs. Peers need to see a stopped or
          // restarted check even when the last verified listings did not change.
          changes.postMessage({ type: 'channel-file', status: state });
        }
      } else if (notify && !disposed) changes.postMessage('refresh');
      const snapshot = await loadChannel(spaceId);
      if (disposed) return;
      body.replaceChildren();
      if (!snapshot) {
        source.textContent = 'Import a local JSON snapshot from Runtime to review up to two YouTube listings.';
        status.textContent = error + 'No snapshot imported yet.';
        return;
      }
      source.textContent = 'You’re reviewing a local snapshot. Opening Discovery makes no request to YouTube.';
      const token = snapshot.undoToken;
      const nextUndo = button('Undo last decision', () => {
        if (token) void update(() => saveDecision(spaceId, '', '', 'undo', token),
          'The review changed. Check the latest decisions before undoing.');
      });
      nextUndo.disabled = !snapshot.canUndo;
      undoHint.textContent = snapshot.undoDescription;
      if (token) nextUndo.setAttribute('aria-describedby', undoHint.id);
      undo.replaceWith(nextUndo);
      undo = nextUndo;
      const visible = snapshot.items.filter(item => !item.known)
        .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      const coverage = coverageNotice(snapshot.missedSlots);
      status.textContent = error + (coverage ? coverage + ' · ' : '') + 'Recorded ' + date(snapshot.observedAt) + ' · ' + snapshot.channelId +
        ' · Showing ' + visible.length + ' of ' + snapshot.items.length;
      if (!visible.length) body.append(el('p', snapshot.items.length ?
        'All listings are already known in this Space.' : 'This snapshot contains no listings.'));
      for (const item of visible) {
        const card = el('article');
        const title = el('h3', item.title);
        title.dir = 'auto';
        const actions = el('div', '', 'channel-actions');
        const decide = (action: 'known' | 'useful') =>
          void update(() => saveDecision(spaceId, item.itemId, item.revision, action, item.seq));
        const useful = button('Useful', () => decide('useful'));
        useful.setAttribute('aria-pressed', String(item.useful));
        useful.disabled = item.useful;
        const known = button('Already known', () => decide('known'));
        useful.dataset.channelFocus = item.itemId + '-useful';
        known.dataset.channelFocus = item.itemId + '-known';
        actions.append(useful, known);
        if (/^[\w-]{11}$/.test(item.itemId) &&
            item.canonicalUrl === 'https://www.youtube.com/watch?v=' + item.itemId) {
          const link = el('a', 'Watch on YouTube ↗');
          link.dataset.channelFocus = item.itemId + '-watch';
          link.href = item.canonicalUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          actions.append(link);
        }
        card.append(el('p', 'Published ' + date(item.publishedAt)), title, actions);
        body.append(card);
      }
    } catch {
      body.replaceChildren();
      source.textContent = 'Your Library and review decisions are unchanged.';
      status.textContent = 'Could not verify the saved snapshot. Keep a backup before repairing local data.';
    } finally {
      if (!disposed) {
        busy = controls.inert = body.inert = false;
        if (previous && document.hasFocus() && document.activeElement === document.body) {
          const key = previous.dataset.channelFocus;
          const same = key ? body.querySelector<HTMLElement>(`[data-channel-focus="${CSS.escape(key)}"]`)
            : previous === priorUndo ? undo : previous;
          // A vote can disable or remove its own button. Offer Undo before
          // moving to another listing. A disconnect hides both file controls.
          const target = (previous === check || previous === disconnect) && previous.hidden ? follow
            : same?.isConnected && !same.hidden && !same.matches(':disabled') ? same
            : !undo.disabled ? undo : body.querySelector<HTMLButtonElement>('button:enabled') ?? pick;
          target.focus();
        }
        if (refreshNeeded) {
          refreshNeeded = false;
          void update();
        }
      }
    }
  }

  input.onchange = () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) void update(() => importChannel(file),
      'Import rejected. This snapshot is invalid, older or from another channel.');
  };
  changes.onmessage = ({ data }) => {
    // Capture focus synchronously in update before a peer disconnect hides
    // Check now or Disconnect. An in-flight update already holds that target.
    if (busy) refreshNeeded = true;
    else void update();
    if (supported && data?.type === 'channel-file' && Object.hasOwn(fileState, data.status)) {
      showFileState(data.status as LinkStatus);
    }
  };
  void update(undefined, undefined, true);
  return () => {
    disposed = true;
    openFile.current = undefined;
    changes.close();
    root.replaceChildren();
  };
}
