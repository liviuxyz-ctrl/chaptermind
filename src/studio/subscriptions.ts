import type { Space } from '../shared/spaces';
import type { KnowledgeEntry, WatchStatus } from '../shared/types';
import { WATCH_STATUSES } from '../shared/watch-status';
import { editList, editSubscription, importHistory } from './subscription-dialogs';
import { buildFeed, initialState, type FeedState, type Filter, type Tab } from './subscription-feed';
import { cueRows, panelInner, revealHit } from './subscription-material';
import { active, channelUrl, localDay, type SubscriptionData } from './subscription-model';
import { savedVideo, type Material, type Panel, type SavedVideo } from './subscription-search';
import {
  loadSubscriptions,
  readSubscriptions,
  saveSubscriptions,
  subscriptionsKey,
} from './subscription-store';
import { btn, element as $, label, plural } from './subscription-ui';

interface Studio {
  space(): Space;
  entries(): KnowledgeEntry[];
  showFeed(): void;
  openBrief(id: string): void;
  updateWatch(id: string, value: WatchStatus): Promise<void>;
  notify(message: string): void;
}

function exportChannels(urls: string[]) {
  if (!urls.length) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([urls.join('\r\n')], { type: 'text/plain' }));
  a.download = 'chaptermind-channels.txt';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function createSubscriptions(studio: Studio) {
  const root = $('view-subscriptions');
  let spaceId = '';
  let data: SubscriptionData | undefined;
  let state: FeedState;
  let pool: SavedVideo[] = [];
  let feed: ReturnType<typeof buildFeed>;
  let generation = 0;
  let saving = false;
  let failed = false;

  function snapshot() {
    const slot = root.querySelector('.sv-scroll');
    return {
      top: $('s-videos')?.scrollTop ?? 0,
      section: slot?.scrollTop ?? 0,
      query: slot?.querySelector<HTMLInputElement>('[data-transcript]')?.value,
      points: !!slot?.querySelector('.sv-points[open]'),
      open: state?.open,
    };
  }
  let back: ReturnType<typeof snapshot> | undefined;

  function restore(last: ReturnType<typeof snapshot>) {
    const slot = root.querySelector('.sv-scroll');
    if (slot && last.open === state.open) {
      const field = slot.querySelector<HTMLInputElement>('[data-transcript]');
      if (field && last.query) {
        field.value = last.query;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const details = slot.querySelector('details');
      if (details && last.points) details.open = true;
      slot.scrollTop = last.section;
    }
    $('s-videos').scrollTop = last.top;
  }

  function showHit() {
    if (!state.open) return;
    const hit = feed.hits.get(state.open.id);
    if (hit && state.open.panel === hit.key) revealHit(root, hit);
  }

  function draw(keep = false) {
    if (!root.classList.contains('active')) return;
    if (!data) {
      root.innerHTML = failed
        ? '<div class="s-empty">Could not load subscriptions. Use Refresh Library to retry.</div>'
        : '<div class="s-empty" role="status">Loading subscriptions…</div>';
      return;
    }
    const last = keep ? snapshot() : undefined;
    const scroll = $('s-channels')?.scrollTop ?? 0;
    const focused = document.activeElement;
    const focus = focused instanceof HTMLElement && root.contains(focused) ? focused : undefined;
    const cursor = focus instanceof HTMLInputElement ? focus.selectionStart : null;
    feed = buildFeed(studio.space(), pool, data, state);
    root.innerHTML = feed.render();
    showHit();
    $('s-channels').scrollTop = scroll;
    if (last) restore(last);
    if (focus?.id) {
      const next = $(focus.id);
      next?.focus({ preventScroll: true });
      if (next instanceof HTMLInputElement && cursor !== null) next.setSelectionRange(cursor, cursor);
    } else if (focus?.dataset.act || focus?.dataset.set) {
      const next = [...root.querySelectorAll<HTMLElement>('[data-act], [data-set]')].find((el) =>
        ['act', 'id', 'key', 'filter', 'url', 'tab', 'set'].every((k) => el.dataset[k] === focus.dataset[k])
      );
      next?.focus({ preventScroll: true });
    }
  }

  function syncReader() {
    const slot = document.getElementById('reader-subscription');
    if (!slot) return;
    const url = channelUrl(slot.dataset.url || '');
    const follow = url && data?.rules.find((r) => active(r, localDay()) && r.url === url);
    slot.innerHTML =
      (back ? btn('return-feed', 'Back to feed', 'back', '', 'id="return-feed"') : '') +
      (url && data
        ? btn(
            'reader-follow',
            follow ? 'Following' : 'Follow channel',
            follow ? 'check' : 'plus',
            follow ? 'btn-ghost s-on' : 'btn-ghost',
            `id="reader-follow" ${label((follow ? 'Edit subscription for ' : 'Follow ') + (slot.dataset.channel || url))}`
          )
        : '');
    slot.onclick = (e) => {
      if (!(e.target instanceof Element)) return;
      if (e.target.closest('#return-feed')) studio.showFeed();
      if (e.target.closest('#reader-follow')) {
        studio.showFeed();
        editor(follow ? follow.id : undefined, url);
      }
    };
  }

  function updateCount() {
    const day = localDay();
    $('nc-subscriptions').textContent = data ? String(data.rules.filter((r) => active(r, day)).length) : '…';
    syncReader();
  }

  function readVideos() {
    return studio
      .entries()
      .map(savedVideo)
      .sort((a, b) => b.savedAt - a.savedAt);
  }

  function render(keep = false) {
    pool = readVideos();
    draw(keep);
    if (back && data) {
      restore(back);
      back = undefined;
    }
  }

  function sync(force = false) {
    const id = studio.space().id;
    if (id === spaceId && !force) {
      updateCount();
      return;
    }
    if (spaceId !== id) {
      data = undefined;
      pool = [];
      back = undefined;
      root.replaceChildren();
    }
    spaceId = id;
    const version = ++generation;
    failed = false;
    updateCount();
    void loadSubscriptions(id)
      .then((value) => {
        if (version !== generation) return;
        if (!data) state = initialState(value);
        data = value;
        updateCount();
        draw(true);
      })
      .catch(() => {
        if (version !== generation) return;
        failed = true;
        draw();
      });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    const change = changes[subscriptionsKey(spaceId)];
    if (area !== 'local' || !change || saving) return;
    const next = readSubscriptions(change.newValue);
    if (next.revision === data?.revision && change.newValue) return;
    ++generation;
    if (!data || !change.newValue) state = initialState(next);
    data = next;
    updateCount();
    draw(true);
  });

  async function commit(next: SubscriptionData, message: string, after?: () => void) {
    if (saving) throw new Error('Please wait for your previous change to finish.');
    const id = spaceId;
    saving = true;
    try {
      const value = await saveSubscriptions(id, next);
      if (spaceId !== id) return;
      ++generation;
      data = value;
      after?.();
      updateCount();
      draw(!after);
      studio.notify(message);
    } finally {
      saving = false;
    }
  }

  function reset() {
    state.find = '';
    state.has = 'all';
    state.open = undefined;
    state.autoOpen = true;
    state.filter = 'all';
  }
  function selectTab(tab: Tab) {
    reset();
    state.tab = tab;
    state.q = '';
    state.key = 'all';
    state.mobile = 'channels';
  }

  function editor(id?: string, url?: string, listId?: string) {
    if (!data) return;
    editSubscription(
      studio.space(),
      pool,
      data,
      feed.channels,
      async (next, message, selected) => {
        await commit(next, message, () => {
          selectTab('following');
          state.key = selected || 'all';
          state.mobile = 'feed';
        });
        root.querySelector('.sub-select[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
      },
      data.rules.find((r) => r.id === id),
      url,
      listId
    );
  }

  async function bookmark(url: string) {
    if (!data) return;
    const channel = feed.channels.find((c) => c.url === url);
    if (!channel) return;
    const list = feed.list;
    const remove = list.channels.some((c) => c.url === url);
    const channels = remove ? list.channels.filter((c) => c.url !== url) : [...list.channels, channel];
    const lists = data.lists.map((l) => (l.id === list.id ? { ...list, channels } : l));
    const clear = remove && state.tab === 'lists' && state.key === url;
    await commit(
      { ...data, lists },
      (remove ? 'Removed from ' : 'Saved to ') + list.name,
      clear
        ? () => {
            reset();
            state.key = 'all';
          }
        : undefined
    );
  }

  // Keep the row under the pointer when the previously expanded row above it collapses.
  function openPanel(row: HTMLElement, trigger: HTMLElement) {
    const v = pool.find((video) => video.videoId === row.dataset.id);
    if (!v) return;
    const { cue, part, section, found } = trigger.dataset;
    if (cue) {
      const field = row.querySelector<HTMLInputElement>('[data-transcript]');
      if (field?.value) {
        field.value = '';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const cues = [...row.querySelectorAll<HTMLElement>('.sv-cue')];
      const line = cues.reverse().find((c) => Number(c.dataset.start) <= Number(cue)) || cues.at(-1);
      line?.classList.add('sv-here');
      line?.scrollIntoView({ block: 'center' });
      return;
    }
    const panel = (
      part !== undefined ? 'chapters' : section || found || feed.hits.get(v.videoId)?.key || 'brief'
    ) as Panel;
    const close =
      trigger.hasAttribute('data-hide-saved') ||
      (!found && part === undefined && state.open?.id === v.videoId && state.open.panel === panel);
    const box = $('s-videos');
    const before = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const old = box.querySelector('.sv-expanded');
    if (old) {
      old.classList.remove('sv-expanded');
      old.querySelectorAll('[aria-expanded=true]').forEach((t) => t.setAttribute('aria-expanded', 'false'));
      const slot = old.querySelector<HTMLElement>('.sv-detail')!;
      slot.hidden = true;
      slot.replaceChildren();
    }
    state.open = close ? undefined : { id: v.videoId, panel };
    const tab = row.querySelector<HTMLElement>(`[data-section="${panel}"]`);
    if (!close) {
      row.classList.add('sv-expanded');
      const slot = row.querySelector<HTMLElement>('.sv-detail')!;
      slot.hidden = false;
      slot.innerHTML = panelInner(v, panel, studio.space(), feed.status(v));
      tab?.setAttribute('aria-expanded', 'true');
      const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
      box.scrollTop += top - Math.max(0, Math.min(before, box.clientHeight - row.offsetHeight - 2));
      showHit();
      if (part !== undefined)
        slot
          .querySelectorAll<HTMLElement>('[data-chapter]')
          [Number(part)]?.scrollIntoView({ block: 'nearest' });
    }
    if (!trigger.isConnected) tab?.focus({ preventScroll: true });
  }

  root.addEventListener('click', (e) => {
    if (!data || !(e.target instanceof Element)) return;
    const button = e.target.closest<HTMLButtonElement>('button');
    if (!button) return;
    const row = button.closest<HTMLElement>('article');
    const { act, tab, key, filter, url, id } = button.dataset;
    if (row && !act) return openPanel(row, button);
    switch (act) {
      case 'clear-find':
        reset();
        draw();
        break;
      case 'choose':
        reset();
        state.key = key!;
        state.mobile = 'feed';
        draw();
        break;
      case 'tab':
      case 'library':
      case 'lists':
        selectTab(act === 'tab' ? (tab as Tab) : act);
        draw();
        $('s-channels').scrollTop = 0;
        break;
      case 'watch':
      case 'reset-filter':
        state.filter = (filter || 'all') as Filter;
        state.open = undefined;
        draw();
        break;
      case 'reset-search':
        state.q = '';
        draw();
        $('s-search').focus();
        break;
      case 'follow-list':
        editor(undefined, '', feed.list.id);
        break;
      case 'new':
      case 'add-channel':
      case 'follow':
      case 'edit':
        editor(id, url);
        break;
      case 'newlist':
      case 'editlist':
        editList(
          data,
          (next, message, selected) =>
            commit(next, message, () => {
              selectTab(act === 'editlist' ? 'lists' : 'library');
              state.list = selected!;
            }),
          act === 'editlist' ? feed.list : undefined
        );
        break;
      case 'history':
        importHistory(pool, data, (next, message) =>
          commit(next, message, () => {
            state.filter = 'all';
          })
        );
        break;
      case 'export':
        exportChannels(feed.urls);
        studio.notify(plural(feed.urls.length, 'channel') + ' exported');
        break;
      case 'save':
        void bookmark(url!).catch((error) => studio.notify(error.message || 'Could not save bookmark.'));
        break;
      case 'brief':
        if (row?.dataset.id) {
          back = snapshot();
          studio.openBrief(row.dataset.id);
        }
        break;
      case 'mobile':
        state.mobile = state.mobile === 'feed' ? 'channels' : 'feed';
        draw(true);
        break;
    }
  });

  root.addEventListener('input', (e) => {
    const field = e.target;
    if (!(field instanceof HTMLInputElement) || (e instanceof InputEvent && e.isComposing)) return;
    if (field.id === 'sv-query') {
      state.find = field.value;
      state.open = undefined;
      state.autoOpen = true;
      state.filter = 'all';
      draw();
    } else if (field.dataset.transcript) {
      const v = pool.find((video) => video.videoId === field.dataset.transcript);
      const area = field.closest<HTMLElement>('.sv-scroll');
      if (!area || !v) return;
      area.querySelector('.sv-text')!.innerHTML = cueRows(v, field.value);
      area.scrollTop = 0;
    } else if (field.id === 's-search') {
      state.q = field.value;
      $('s-channels').innerHTML = feed.listBody();
      $('s-channels').scrollTop = 0;
    }
  });

  root.addEventListener('change', async (e) => {
    const b = e.target;
    if (!(b instanceof HTMLSelectElement)) return;
    if (b.id === 's-sort') {
      state.order = b.value === 'older' ? 'older' : 'recent';
      draw();
    } else if (b.id === 's-list') {
      selectTab('lists');
      state.list = b.value;
      draw();
    } else if (b.id === 'sv-kind') {
      state.has = b.value as Material;
      state.open = undefined;
      state.autoOpen = true;
      state.filter = 'all';
      draw();
    } else if (b.dataset.set && WATCH_STATUSES.includes(b.value as WatchStatus)) {
      const id = spaceId;
      b.disabled = true;
      try {
        await studio.updateWatch(b.dataset.set, b.value as WatchStatus);
        if (id === spaceId) pool = readVideos();
      } catch {
        studio.notify('Could not update watch status. Refresh the Library and try again.');
      }
      if (id === spaceId) draw(true);
    }
  });

  return { sync, render, syncReader };
}
