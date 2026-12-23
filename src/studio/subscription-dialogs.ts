import type { Space } from '../shared/spaces';
import {
  type Channel,
  type ChannelList,
  type Subscription,
  type SubscriptionData,
  HISTORY_LIMIT,
  channelUrl,
  historyMatches,
  localDay,
  phrases,
  sameSubscription,
  subscriptionMatcher,
} from './subscription-model';
import type { SavedVideo } from './subscription-search';
import { btn, esc, ic, label, option, plural } from './subscription-ui';

function dialog(title: string, markup: string) {
  const previous = document.activeElement;
  const modal = document.createElement('dialog');
  modal.id = 'studio-sub-modal';
  modal.className = 'dialog-sm';
  modal.setAttribute('aria-labelledby', 'sub-modal-title');
  modal.innerHTML = `<div class="dialog-head"><strong id="sub-modal-title">${esc(title)}</strong>
    ${btn('close', '', 'close', 'btn-ghost', label('Close'))}</div>
    <form class="dialog-body">${markup}<div class="s-error" role="alert"></div></form>`;
  document.body.append(modal);
  const form = modal.querySelector('form')!;
  const fail = (message: string) => {
    form.querySelector('.s-error')!.textContent = message;
  };
  let busy = false;
  modal.addEventListener('keydown', (e) => e.stopPropagation());
  modal.oncancel = (e) => {
    if (busy) e.preventDefault();
  };
  modal.onclick = (e) => {
    if (!busy && e.target instanceof Element && e.target.closest('[data-act="close"]')) modal.close();
  };
  modal.onclose = () => {
    modal.remove();
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  };
  modal.showModal();
  async function submit(action: () => Promise<void>) {
    if (busy || !modal.open) return;
    busy = true;
    form.inert = true;
    try {
      await action();
      modal.close();
    } catch (e) {
      fail(e instanceof Error ? e.message : 'Could not save your changes. Try again.');
    } finally {
      form.inert = false;
      busy = false;
    }
  }
  return { modal, form, fail, submit };
}

type Save = (next: SubscriptionData, message: string, selected?: string) => Promise<void>;

export function editSubscription(
  space: Space,
  pool: SavedVideo[],
  data: SubscriptionData,
  sources: Channel[],
  save: Save,
  existing?: Subscription,
  channel = '',
  listId = existing?.listId
) {
  const target = existing?.url || channel;
  const items = [...sources].sort((a, b) => a.name.localeCompare(b.name));
  const other = '__other';
  const lists = data.lists.filter((l) => l.channels.length || l.id === listId);
  const { form, fail, submit } = dialog(
    existing ? 'Edit subscription' : 'New subscription',
    `
    <div class="s-tiny">In ${esc(space.name)} · Saved videos on this device</div>
    <label class="field"><span class="field-lbl">Follow</span>
      <select id="r-source" class="select-sm">
        ${option('', 'A topic across all channels', !target && !listId)}
        ${option(other, 'Enter a YouTube @handle or channel link', false)}
        ${
          lists.length
            ? `<optgroup label="Channel lists">${lists
                .map((l) =>
                  option(
                    'list-' + l.id,
                    l.name + ' · ' + plural(l.channels.length, 'channel'),
                    listId === l.id
                  )
                )
                .join('')}</optgroup>`
            : ''
        }
        <optgroup label="Channels in this space">${items.map((c) => option(c.url, c.name, c.url === target)).join('')}</optgroup>
      </select>
    </label>
    <div class="field" id="r-extra" hidden><label class="field-lbl" for="r-handle">Channel handle or link</label>
      <input id="r-handle" maxlength="200" class="select-sm" placeholder="@channel or youtube.com/@channel"></div>
    <label class="field"><span id="r-what" class="field-lbl">Topics</span>
      <input id="r-topics" class="select-sm" maxlength="120" placeholder="Agents, Claude Code" value="${esc(existing?.terms)}"></label>
    <div class="s-tiny">Match any comma-separated phrase in a saved video title.</div>
    <label class="field"><span class="field-lbl">Follow until (optional)</span>
      <input id="r-date" class="select-sm" type="date" min="${localDay()}" value="${esc(existing?.until)}"></label>
    <section class="s-preview-box" id="r-results" aria-live="polite"></section>
    <div class="s-tiny">Only videos you save to this Space appear here. Your YouTube subscriptions stay unchanged.</div>
    <div class="row-end">${existing ? btn('remove', 'Remove', null, 's-remove') : ''}${btn('close', 'Cancel')}
      <button type="submit" class="btn btn-primary">${existing ? 'Save changes' : 'Follow'}</button>
    </div>`
  );

  const id = existing?.id ?? crypto.randomUUID();
  const select = form.querySelector<HTMLSelectElement>('#r-source')!;
  const topics = form.querySelector<HTMLInputElement>('#r-topics')!;
  function read(): Subscription | string {
    const source = select.value;
    const custom = source === other;
    const list = data.lists.find((l) => source === 'list-' + l.id);
    const raw = custom ? form.querySelector<HTMLInputElement>('#r-handle')!.value : source;
    const url = list ? '' : channelUrl(raw);
    const c = sources.find((item) => item.url === url);
    const terms = phrases(topics.value).join(', ');
    const until = form.querySelector<HTMLInputElement>('#r-date')!.value;
    form.querySelector<HTMLElement>('#r-extra')!.hidden = !custom;
    form.querySelector('#r-what')!.textContent = source
      ? 'Only these topics (leave blank for all videos)'
      : 'Topic or keywords';
    if (custom && !url) return 'Enter a YouTube @handle or a channel link.';
    if (!list && !url && !terms) return 'Enter a topic or select a specific channel.';
    if (until && until < localDay()) return 'Choose today or a later date.';
    const name = list?.name || c?.name || url.split('/').pop() || terms;
    return { id, listId: list?.id, name, url, terms, until };
  }

  function predict() {
    const rule = read();
    const box = form.querySelector('#r-results')!;
    fail('');
    if (typeof rule === 'string') {
      box.textContent = rule;
      return;
    }
    const matches = pool.filter(subscriptionMatcher(rule, data.lists, localDay()));
    box.innerHTML = `${rule.listId ? '<div class="s-tiny">Updates when you add or remove channels in this list.</div>' : ''}
      <strong>${plural(matches.length, 'saved video')} match${matches.length === 1 ? 'es' : ''}</strong>
      ${matches
        .slice(0, 3)
        .map((v) => `<div class="s-example">${ic('play')}${esc(v.title)}</div>`)
        .join('')}`;
  }
  predict();
  form.oninput = form.onchange = predict;
  form.onsubmit = (e) => {
    e.preventDefault();
    const rule = read();
    if (typeof rule === 'string') return fail(rule);
    if (data.rules.some((o) => o.id !== rule.id && sameSubscription(o, rule))) {
      return fail('This subscription already exists. Edit it under Following.');
    }
    const rules = existing ? data.rules.map((r) => (r.id === id ? rule : r)) : [...data.rules, rule];
    void submit(() =>
      save({ ...data, rules }, existing ? 'Subscription updated' : 'Following ' + rule.name, rule.id)
    );
  };
  if (existing) {
    form.querySelector<HTMLButtonElement>('[data-act="remove"]')!.onclick = () => {
      const rules = data.rules.filter((r) => r.id !== id);
      void submit(() => save({ ...data, rules }, 'Subscription removed'));
    };
  }
  (target || existing || listId ? topics : select).focus();
}

export function editList(data: SubscriptionData, save: Save, current?: ChannelList) {
  const { form, fail, submit } = dialog(
    current ? 'Edit channel list' : 'New channel list',
    `
    <label class="field"><span class="field-lbl">List name</span>
      <input required class="select-sm" id="s-list-name" maxlength="40" placeholder="For my other account" value="${esc(current?.name)}">
    </label><div class="s-tiny">Bookmark channels from this Space, then export their YouTube links.</div>
    <div class="row-end">${current && data.lists.length > 1 ? btn('remove', 'Delete list', null, 's-remove') : ''}
      ${btn('close', 'Cancel')}<button type="submit" class="btn btn-primary">${current ? 'Save changes' : 'Create list'}</button>
    </div>`
  );
  const input = form.querySelector<HTMLInputElement>('#s-list-name')!;
  input.focus();
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (
      !name ||
      data.lists.some((l) => l.id !== current?.id && l.name.toLowerCase() === name.toLowerCase())
    ) {
      return fail('Choose a unique name.');
    }
    const list = { id: current?.id ?? crypto.randomUUID(), name, channels: current?.channels ?? [] };
    const lists = current ? data.lists.map((l) => (l.id === list.id ? list : l)) : [...data.lists, list];
    const rules = data.rules.map((r) => (r.listId === list.id ? { ...r, name } : r));
    void submit(() =>
      save({ ...data, lists, rules }, current ? 'List updated' : 'Bookmarks will go to ' + name, list.id)
    );
  };
  const remove = form.querySelector<HTMLButtonElement>('[data-act="remove"]');
  if (current && remove)
    remove.onclick = () => {
      if (data.rules.some((r) => r.listId === current.id))
        return fail('Remove the subscriptions to this list under Following first.');
      if (!window.confirm('Delete this list and its bookmarks? Saved videos will stay in your Library.'))
        return;
      const lists = data.lists.filter((l) => l.id !== current.id);
      void submit(() => save({ ...data, lists }, 'List deleted', lists[0]!.id));
    };
}

export function importHistory(pool: SavedVideo[], data: SubscriptionData, save: Save) {
  const { modal, form, fail, submit } = dialog(
    'Watch history',
    `
    <div>Choose your YouTube <strong>watch-history.json</strong> file to match saved videos in this Space.</div>
    <div class="s-tiny">A match marks unknown videos as Played. Saved progress and manual changes take priority.</div>
    <input class="select-sm" type="file" id="s-history" aria-label="Watch history JSON" accept=".json,application/json">
    <div class="s-tiny">Up to 60 MB. Only matching video IDs are kept on this device. Nothing is uploaded.</div>
    <div class="s-preview-box" id="s-history-result" role="status">${plural(data.history.length, 'video')} matched previously.</div>
    <div class="row-end">${data.history.length ? btn('clear-import', 'Clear matches') : ''}${btn('close', 'Cancel')}
      <button type="submit" class="btn btn-primary" disabled>Save matches</button>
    </div>`
  );
  const input = form.querySelector<HTMLInputElement>('#s-history')!;
  const result = form.querySelector('#s-history-result')!;
  const confirm = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  let matches: string[] = [];
  input.onchange = async () => {
    confirm.disabled = true;
    matches = [];
    fail('');
    result.textContent = '';
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > HISTORY_LIMIT) return fail('Choose a JSON file up to 60 MB.');
    result.textContent = 'Matching on this device…';
    try {
      const raw = await file.text();
      if (!modal.open || input.files?.[0] !== file) return;
      matches = historyMatches(JSON.parse(raw.replace(/^\uFEFF/, '')), new Set(pool.map((v) => v.videoId)));
      result.textContent =
        plural(matches.length, 'saved video') +
        ' matched.' +
        (data.history.length && matches.length ? ' Saving will replace previous matches in this Space.' : '');
      confirm.disabled = !matches.length;
    } catch {
      result.textContent = '';
      fail('Choose a valid YouTube watch-history.json file.');
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (matches.length) void submit(() => save({ ...data, history: matches }, 'Watch history matches saved'));
  };
  const clear = form.querySelector<HTMLButtonElement>('[data-act="clear-import"]');
  if (clear)
    clear.onclick = () => void submit(() => save({ ...data, history: [] }, 'History matches cleared'));
}
