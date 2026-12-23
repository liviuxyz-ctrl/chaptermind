import type { Space } from '../shared/spaces';
import {
  type Channel,
  type FeedStatus,
  type Subscription,
  type SubscriptionData,
  active,
  feedStatus,
  followedUrls,
  localDay,
  phrases,
  subscriptionMatcher,
} from './subscription-model';
import {
  type Material,
  type Panel,
  type SavedVideo,
  type SearchHit,
  materialFilters,
  materialPanels,
  searchSaved,
} from './subscription-search';
import { labels, monogram, videoRow } from './subscription-material';
import { btn, esc, ic, label, option, plural } from './subscription-ui';

export type Tab = 'following' | 'library' | 'lists';
export type Filter = 'all' | FeedStatus;

export interface FeedState {
  tab: Tab;
  list: string;
  key: string;
  q: string;
  filter: Filter;
  find: string;
  has: Material;
  order: 'recent' | 'older';
  mobile: 'channels' | 'feed';
  open?: { id: string; panel: Panel };
  autoOpen: boolean;
}

export function initialState(data: SubscriptionData): FeedState {
  return {
    tab: data.rules.length ? 'following' : 'library',
    list: data.lists[0]!.id,
    key: 'all',
    q: '',
    filter: 'all',
    find: '',
    has: 'all',
    order: 'recent',
    mobile: data.rules.length ? 'feed' : 'channels',
    autoOpen: true,
  };
}

type Row = Channel & Partial<Pick<Subscription, 'id' | 'listId' | 'terms' | 'until'>>;

const keyOf = (r: Row) => r.id || r.url;

function avatar(row: Row): string {
  if (row.url) return monogram(row.name);
  return `<span class="sub-icon topic">${ic(row.listId ? 'list' : 'hash')}</span>`;
}

export function buildFeed(space: Space, pool: SavedVideo[], data: SubscriptionData, state: FeedState) {
  const day = localDay();
  const following = state.tab === 'following';
  const lists = state.tab === 'lists';
  const list = data.lists.find((l) => l.id === state.list) ?? data.lists[0]!;
  const bookmarks = new Set(list.channels.map((c) => c.url));
  const history = new Set(data.history);
  const status = (v: SavedVideo) => feedStatus(v, history);
  const live = data.rules.filter((r) => active(r, day));
  const followFor = (url: string) => live.find((r) => r.url === url);
  const sources = new Map<string, Channel>();
  const counts = new Map<string, number>();
  for (const v of pool) {
    if (!v.channelUrl) continue;
    if (!sources.has(v.channelUrl))
      sources.set(v.channelUrl, { url: v.channelUrl, name: v.channelName || v.channelUrl.split('/').pop()! });
    counts.set(v.channelUrl, (counts.get(v.channelUrl) || 0) + 1);
  }
  for (const c of [...data.rules, ...data.lists.flatMap((l) => l.channels)]) {
    if (c.url && !sources.has(c.url)) sources.set(c.url, { name: c.name, url: c.url });
  }
  const channels = [...sources.values()].sort(
    (a, b) => (counts.get(b.url) || 0) - (counts.get(a.url) || 0) || a.name.localeCompare(b.name)
  );
  const scope: Row[] = following
    ? data.rules
    : lists
      ? channels.filter((c) => bookmarks.has(c.url))
      : channels;
  const current = scope.find((r) => keyOf(r) === state.key);
  const urls = lists ? [...bookmarks] : followedUrls(data, day);
  const matched = new Map<string, Subscription[]>();
  if (following) {
    for (const rule of live) {
      const match = subscriptionMatcher(rule, data.lists, day);
      let count = 0;
      for (const video of pool) {
        if (!match(video)) continue;
        count++;
        const found = matched.get(video.videoId) ?? [];
        found.push(rule);
        matched.set(video.videoId, found);
      }
      counts.set(rule.id, count);
    }
  }
  const scoped = following
    ? pool.filter((v) => matched.has(v.videoId))
    : lists
      ? pool.filter((v) => bookmarks.has(v.channelUrl))
      : pool;
  const searching = !!(state.find.trim() || state.has !== 'all');
  const hits = new Map<string, SearchHit>();

  function titleOf(r: Row) {
    if (r.until && r.until < day) return 'Expired';
    const topics = r.terms ? 'Titles with “' + r.terms + '”' : 'All videos';
    if (r.listId)
      return (
        plural(data.lists.find((l) => l.id === r.listId)?.channels.length || 0, 'channel') + ' · ' + topics
      );
    if (!r.url) return 'Across all channels';
    return r.id ? topics : r.url.split('/').pop()!;
  }

  function item(r: Row) {
    const key = keyOf(r);
    const chosen = state.key === key;
    const saved = bookmarks.has(r.url);
    const follow = !following && followFor(r.url);
    const quickFollow = following
      ? ''
      : follow
        ? btn(
            'edit',
            '',
            'check',
            'btn-ghost sub-followed',
            `data-id="${esc(follow.id)}" ${label('Edit subscription for ' + r.name)}`
          )
        : btn(
            'add-channel',
            '',
            'plus',
            'btn-ghost sub-add',
            `data-url="${esc(r.url)}" ${label('Follow ' + r.name)}`
          );
    const action = r.id
      ? btn('edit', '', 'edit', 'btn-ghost sub-edit', `data-id="${esc(r.id)}" ${label('Edit ' + r.name)}`)
      : btn(
          'save',
          '',
          'save',
          'btn-ghost sub-save ' + (saved ? 'picked' : ''),
          `data-url="${esc(r.url)}" aria-pressed="${saved}"
        ${label((saved ? 'Remove ' + r.name + ' from ' : 'Add ' + r.name + ' to ') + list.name)}`
        );
    return `<div class="sub-item ${chosen ? 'chosen' : ''}">
      <button type="button" class="sub-select" aria-pressed="${chosen}" data-act="choose" data-key="${esc(key)}">
        ${avatar(r)}<span class="s-copy"><b>${esc(r.name)}</b><small>${esc(titleOf(r))}
        ${r.until && r.until >= day ? ' · Until ' + esc(r.until) : ''}</small></span>

        <span class="mono s-count" title="Saved videos">${counts.get(key) || 0}</span>
      </button>${quickFollow}${action}</div>`;
  }

  function listBody() {
    const q = state.q.trim().toLowerCase();
    const items = scope.filter((r) => [r.name, r.terms, r.url].some((x) => x?.toLowerCase().includes(q)));
    const allTitle = following ? 'All subscriptions' : lists ? list.name : 'All channels';
    const header = `<button type="button" class="sub-item sub-all ${current ? '' : 'chosen'}" data-act="choose" data-key="all" aria-pressed="${!current}">
      ${ic(following ? 'sub' : 'list')}<b>${esc(allTitle)}</b><span class="mono s-count">${scoped.length}</span></button>`;
    if (!items.length) {
      const message = q
        ? 'No matching channels or topics.'
        : following
          ? 'Follow channels, lists or topics to see their saved videos here.'
          : lists
            ? 'Bookmark channels from your library to fill this list.'
            : 'There are no saved channels in this Space.';
      return (
        header +
        `<div class="s-empty">${message}<br>${
          q
            ? btn('reset-search', 'Clear search')
            : lists || following
              ? btn('library', 'Browse channels', 'plus')
              : btn('new', 'New subscription', 'plus')
        }</div>`
      );
    }
    const group = (title: string, rows: Row[]) =>
      rows.length
        ? `<div class="s-label">${title} <span>${rows.length}</span></div>${rows.map(item).join('')}`
        : '';
    return (
      header +
      group(
        'Channels',
        items.filter((c) => c.url)
      ) +
      group(
        'Lists',
        items.filter((c) => c.listId)
      ) +
      group(
        'Topics',
        items.filter((c) => !c.url && !c.listId)
      )
    );
  }

  function sidebar() {
    const tabs = [
      ['following', 'Following', live.length],
      ['library', 'From library', channels.length],
      ['lists', 'Lists', data.lists.length],
    ];
    const picker = `<select class="select-sm" aria-label="Channel list" id="s-list">
        ${data.lists.map((l) => option(l.id, l.name + ' (' + l.channels.length + ')', l.id === list.id)).join('')}</select>`;
    const footer = following
      ? `<span>Saved on this device</span>${btn('library', 'Browse channels', 'list', 'btn-ghost')}`
      : lists
        ? btn('library', 'Add channels', 'plus') +
          btn('export', 'Export list', 'download', '', urls.length ? '' : 'disabled')
        : `<span>${ic('save')} Save to ${esc(list.name)}</span>${btn('lists', 'View lists', 'list', 'btn-ghost')}`;
    return `<div class="s-controls">
      <div class="reader-head-row"><h2>Subscriptions</h2>${btn('mobile', 'Feed', 'sub', 's-mobile')}${btn('new', 'New subscription', 'plus', 'btn-primary')}</div>
      <div class="seg-group">${tabs
        .map(
          ([
            k,
            t,
            n,
          ]) => `<button type="button" class="seg-btn ${k === state.tab ? 'active' : ''}" data-act="tab"
        data-tab="${k}" aria-pressed="${k === state.tab}">${t} <span>${n}</span></button>`
        )
        .join('')}</div>
      ${lists ? `<div class="s-inline">${picker}${btn('editlist', '', 'edit', '', label('Edit list'))}${btn('newlist', 'New list', 'plus')}</div>` : ''}
      <label class="s-find">${ic('search')}<input id="s-search" type="search" aria-label="Search channels or topics"
        placeholder="Search channels or topics" value="${esc(state.q)}"></label></div>
      <div id="s-channels" class="lib-scroll">${listBody()}</div><div class="s-bottom">${footer}</div>`;
  }

  function queryBox() {
    return `<div class="sv-filters"><label class="s-find">${ic('search')}
      <input type="search" id="sv-query" value="${esc(state.find)}" placeholder="Title, channel, link or phrase"
        aria-label="Find a saved video by title, channel, link or phrase" autocomplete="off"
        title="Search all saved videos in this Space. Put a phrase in quotes to search inside saved material."></label>
      <select class="select-sm" aria-label="Filter by saved material" id="sv-kind">
        ${Object.entries(materialFilters)
          .map(([key, title]) => option(key, title, state.has === key))
          .join('')}
      </select></div>`;
  }

  function description() {
    if (searching) return hits.size ? 'Matching saved text' : 'All of ' + space.name;
    if (current) return titleOf(current);
    if (!following) return plural(scope.length, 'channel');
    const listCount = live.filter((r) => r.listId).length;
    return [
      plural(new Set(live.filter((r) => r.url).map((r) => r.url)).size, 'channel'),
      plural(live.filter((r) => !r.url && !r.listId).length, 'topic'),
      ...(listCount ? [plural(listCount, 'list')] : []),
    ].join(' · ');
  }

  function actions() {
    if (searching) return btn('clear-find', 'Back to feed', 'back');
    if (current) {
      const id = current.id || followFor(current.url)?.id;
      const edit = id
        ? btn('edit', 'Edit subscription', 'edit', '', `data-id="${esc(id)}"`)
        : btn('follow', 'Follow channel', 'plus', 'btn-primary', `data-url="${esc(current.url)}"`);
      return (
        edit +
        (current.url
          ? `<a class="btn btn-sm" href="${esc(current.url)}" target="_blank" rel="noopener noreferrer">YouTube ${ic('out')}</a>`
          : '')
      );
    }
    if (lists && list.channels.length) return btn('follow-list', 'Follow list', 'plus', 'btn-primary');
    return (
      btn('history', 'Watch history', 'history') +
      (following ? btn('export', 'Export channels', 'download', '', urls.length ? '' : 'disabled') : '')
    );
  }

  function videos() {
    if (searching) {
      const result = searchSaved(pool, state.find, state.has);
      result.hits.forEach((v, k) => hits.set(k, v));
      return result.videos;
    }
    if (!current) return scoped;
    return scoped.filter((v) =>
      current.id ? matched.get(v.videoId)?.some((r) => r.id === current.id) : v.channelUrl === current.url
    );
  }

  function tags(v: SavedVideo) {
    if (searching || !following) return [];
    const why = matched
      .get(v.videoId)
      ?.filter((r) => !current || current.id === r.id)
      .flatMap((r) => phrases(r.terms).filter((t) => v.title.toLowerCase().includes(t.toLowerCase())));
    return phrases((why ?? []).join(', '));
  }

  function empty(filtered: boolean) {
    if (filtered) return 'No videos with this status.<br>' + btn('reset-filter', 'Show all');
    if (searching) return 'No saved videos match. Try a different title, link or filter.<br>' + actions();
    if (current) return 'No saved videos match this selection yet.<br>' + (current.id ? actions() : '');
    if (!pool.length) return 'Save a video to this Space to see it here.';
    return 'No saved videos match this selection yet.<br>' + btn('library', 'Browse channels');
  }

  function render() {
    const all = videos();
    const results = all.filter((v) => state.filter === 'all' || status(v) === state.filter);
    if (state.order === 'older') results.reverse();
    const first = results[0];
    if (state.autoOpen && first && (!searching || results.length === 1)) {
      state.open = { id: first.videoId, panel: hits.get(first.videoId)?.key ?? materialPanels[state.has] };
    }
    state.autoOpen = false;
    const heading = searching
      ? 'Saved videos'
      : current?.name || (following ? 'Subscription feed' : lists ? list.name : 'From your library');
    const tabs = (Object.keys(labels) as Filter[]).map((k) => {
      const n = k === 'all' ? all.length : all.filter((v) => status(v) === k).length;
      if (!n && k !== 'all' && k !== state.filter) return '';
      return `<button type="button" class="rtab ${state.filter === k ? 'active' : ''}" data-act="watch"
        data-filter="${k}" aria-pressed="${state.filter === k}">${labels[k]} <span>${n}</span></button>`;
    });
    const rows = results.map((v) =>
      videoRow(
        v,
        space,
        status(v),
        tags(v),
        state.open?.id === v.videoId ? state.open.panel : undefined,
        hits.get(v.videoId)
      )
    );
    return `<div class="lib-split" data-mobile="${state.mobile}">
      <section aria-label="Channel subscriptions" class="lib-list-pane">${sidebar()}</section>
      <section aria-label="Saved videos" class="reader">
        <div class="reader-top"><div class="reader-head-row">
          <div class="s-heading">${!searching && current ? avatar(current) : ''}
            <div><h2 class="reader-title">${esc(heading)}</h2>
            <div class="s-desc" role="status">${esc(description())} · ${plural(all.length, 'saved video')}</div></div>
          </div>
          <div class="s-actions">${btn('mobile', 'Channels', 'list', 's-mobile')}${actions()}</div>
        </div>${queryBox()}
        <div class="reader-tabs">${tabs.join('')}<select aria-label="Sort videos" id="s-sort">
          ${option('recent', 'Recently saved', state.order === 'recent')}${option('older', 'Oldest first', state.order === 'older')}
        </select></div></div>
        <div class="reader-body" id="s-videos">${rows.join('') || `<div class="s-empty">${empty(!!all.length)}</div>`}</div>
      </section></div>`;
  }
  return { channels, list, status, hits, urls, render, listBody };
}
