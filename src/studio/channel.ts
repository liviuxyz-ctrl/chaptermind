import { loadChannel, saveDecision, importChannel } from '../shared/channel';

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
  const changes = new BroadcastChannel('chaptermind:discovery');
  const input = el('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.hidden = true;
  const pick = button('Import snapshot', () => input.click());
  pick.classList.add('btn-primary');
  const undo = button('Undo last decision', () => void update(() => saveDecision(spaceId, '', '', 'undo')));
  undo.disabled = true;
  const status = el('p', '', 'channel-status');
  status.setAttribute('role', 'status');
  const body = el('div', '', 'channel-list');
  const controls = el('div', '', 'channel-actions');
  controls.append(input, pick, undo);
  const hero = el('div', '', 'channel-hero');
  const source = el('p', 'Reading local channel data…');
  hero.append(el('h2', 'Channel inbox'), source,
    el('p', 'Already known hides a listing in this Space. Useful marks it for reference. Neither adds it to your Library.'),
    controls);
  root.replaceChildren(hero, status, body);

  async function update(write?: () => Promise<void>) {
    if (disposed || busy) return;
    busy = pick.disabled = body.inert = true;
    undo.disabled = true;
    status.textContent = 'Reading snapshot…';
    let error = '';
    try {
      if (write) {
        try {
          await write();
          if (!disposed) changes.postMessage('refresh');
        } catch {
          error = 'Could not save this change. Check the snapshot and try again. ';
        }
      }
      const snapshot = await loadChannel(spaceId);
      if (disposed) return;
      body.replaceChildren();
      if (!snapshot) {
        source.textContent = 'Import a local JSON snapshot from Runtime to review up to two YouTube listings.';
        status.textContent = error + 'No snapshot imported yet.';
        return;
      }
      source.textContent = 'These listings came from a recorded channel snapshot. Opening Discovery makes no request to YouTube.';
      undo.disabled = !snapshot.canUndo;
      const visible = snapshot.items.filter(item => !item.known)
        .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      status.textContent = error + 'Recorded ' + date(snapshot.observedAt) + ' · ' + snapshot.channelId +
        ' · Showing ' + visible.length + ' of ' + snapshot.items.length;
      if (!visible.length) body.append(el('p', snapshot.items.length ?
        'All listings are already known in this Space.' : 'This snapshot contains no listings.'));
      for (const item of visible) {
        const card = el('article');
        const title = el('h3', item.title);
        title.dir = 'auto';
        const actions = el('div', '', 'channel-actions');
        const decide = (action: 'known' | 'useful') =>
          void update(() => saveDecision(spaceId, item.itemId, item.revision, action));
        const useful = button('Useful', () => decide('useful'));
        useful.setAttribute('aria-pressed', String(item.useful));
        useful.disabled = item.useful;
        actions.append(useful, button('Already known', () => decide('known')));
        if (/^[\w-]{11}$/.test(item.itemId) &&
            item.canonicalUrl === 'https://www.youtube.com/watch?v=' + item.itemId) {
          const link = el('a', 'Watch on YouTube ↗');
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
        busy = pick.disabled = body.inert = false;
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
    if (file) void update(() => importChannel(file));
  };
  changes.onmessage = () => {
    if (busy) refreshNeeded = true;
    else void update();
  };
  void update();
  return () => {
    disposed = true;
    changes.close();
    root.replaceChildren();
  };
}
