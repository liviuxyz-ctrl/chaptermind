import { watchFileIssue } from '../shared/channel-file-state';
import { getAllEntries } from '../shared/kb-storage';
import { loadSpaces, SPACES_STORAGE_KEY } from '../shared/spaces';
import { WATCHLIST_REVISION_KEY } from '../shared/watchlist-scope';
import { coverageNotice, loadChannel } from '../shared/channel';
import { HOME_RADAR_KEY } from '../shared/home-radar';
import { rankRadar, type RadarCandidate, type RadarInput } from '../shared/radar';

type Profile = Omit<RadarInput, 'now' | 'candidates'>;
type Channel = { items: Array<{ itemId: string; known: boolean; title: string; description: string | null; publishedAt: string }> } | null;
type Tab = Pick<chrome.tabs.Tab, 'url' | 'title' | 'incognito'>;

export function radarSources(tabs: readonly Tab[], channel: Channel) {
  const sources = new Map<string, RadarCandidate>();
  const listed = new Set(channel?.items.map(i => i.itemId));
  for (const item of channel?.items ?? []) {
    if (!item.known) sources.set(item.itemId, {
      videoId: item.itemId, title: item.title, description: item.description ?? undefined,
      publishedAt: item.publishedAt.slice(0, 10),
    });
  }
  let added = 0;
  for (const tab of tabs) {
    if (added === 2) break;
    if (tab.incognito || !tab.url || !tab.title) continue;
    let url: URL;
    try { url = new URL(tab.url); } catch { continue; }
    if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch' ||
        url.username || url.password || url.searchParams.getAll('v').length !== 1) continue;
    const id = url.searchParams.get('v')!;
    const title = tab.title.replace(/ - YouTube$/, '').trim();
    if (!/^[\w-]{11}$/.test(id) || !title || title === 'YouTube' || title.length > 512 ||
        listed.has(id) || sources.has(id)) continue;
    sources.set(id, { videoId: id, title, publishedAt: null });
    added++;
  }
  return { candidates: [...sources.values()], added };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

async function readProfile(spaceId: string): Promise<Profile> {
  const [spaces, entries, response] = await Promise.all([
    loadSpaces(), getAllEntries(), chrome.runtime.sendMessage({ type: 'SETTINGS_GET' }),
  ]);
  const { topicsCare, topicsIgnore } = response.settings;
  if (!spaces.some(s => s.id === spaceId) || !Array.isArray(topicsCare) || !Array.isArray(topicsIgnore))
    throw new Error('Missing ranking profile');
  return { spaceId, spaces, entries, topicsCare, topicsIgnore };
}

export function mountRadar(root: HTMLElement, spaceId: string) {
  const header = el('div');
  header.className = 'channel-hero';
  const status = el('p', 'Checking open videos…');
  status.setAttribute('role', 'status');
  const list = el('div');
  list.className = 'channel-list';
  const review = el('button', 'Review in Discovery');
  review.className = 'btn btn-sm';
  review.onclick = () => document.querySelector<HTMLButtonElement>('.nav-btn[data-view="discovery"]')?.click();
  const home = el('a', 'Open YouTube Home ↗');
  home.className = 'btn btn-sm';
  home.href = 'https://www.youtube.com/';
  home.target = '_blank';
  home.rel = 'noopener noreferrer';
  const opt = el('input');
  opt.type = 'checkbox';
  opt.disabled = true;
  const label = el('label');
  label.append(opt, ' Show matching Discovery videos on YouTube Home');
  const controls = el('div');
  controls.className = 'radar-controls';
  controls.append(label, home, review);
  const hint = el('p', 'Only topic matches appear there. Focus mode hides the shelf. Open tabs stay in Radar.');
  let optVersion = 0;
  function showOption(enabled: boolean) {
    opt.checked = enabled;
    opt.disabled = false;
  }
  void chrome.storage.local.get(HOME_RADAR_KEY).then(data => {
    if (!optVersion) showOption(data[HOME_RADAR_KEY] === true);
  }).catch(() => { hint.textContent = 'Could not load the YouTube Home preference.'; });
  opt.onchange = async () => {
    opt.disabled = true;
    try {
      await chrome.storage.local.set({ [HOME_RADAR_KEY]: opt.checked });
      opt.disabled = false;
    } catch {
      showOption(!opt.checked);
      hint.textContent = 'Could not save your YouTube Home preference. Try again.';
    }
  };
  const fileIssue = el('p');
  fileIssue.id = 'radar-file-issue';
  const stopFileIssue = watchFileIssue(fileIssue);
  header.append(el('h2', 'What’s worth watching?'),
    el('p', 'Up to two open YouTube video tabs in this window plus your latest Discovery listings. Ranked locally using your topics and this Space.'),
    status, fileIssue, controls, hint);
  root.replaceChildren(header, list);
  let closed = false, generation = 0, timer: number | undefined;
  let previous = '';
  let profile: Promise<Profile> | undefined;
  async function refresh() {
    const turn = ++generation;
    const [tabs, channel, ranking] = await Promise.allSettled([
      chrome.tabs.query({ currentWindow: true, url: 'https://www.youtube.com/watch*' }),
      loadChannel(spaceId),
      profile ??= readProfile(spaceId),
    ]);
    if (closed || turn !== generation) return;
    if (ranking.status === 'rejected') {
      profile = undefined;
      previous = '';
      list.replaceChildren();
      status.textContent = 'Could not load this Space and its topics. Refresh the Library to retry.';
      return;
    }
    if (channel.status === 'rejected') {
      status.textContent = 'Discovery is unreadable. Check the source before ranking videos.';
      previous = '';
      list.replaceChildren();
      return;
    }
    const source = channel.value;
    const { candidates, added } = radarSources(tabs.status === 'fulfilled' ? tabs.value : [], source);
    const signature = JSON.stringify([candidates, source?.observedAt, source?.missedSlots, source?.items.map(i => i.useful), tabs.status]);
    if (signature === previous) return;
    previous = signature;
    const input = { ...ranking.value, candidates, now: Date.now() };
    const { shortlist, exclusions } = rankRadar(input);
    const when = source ? 'Discovery recorded ' + new Date(source.observedAt).toLocaleString() : 'No Discovery listings loaded';
    status.textContent = [tabs.status === 'fulfilled' ? added + ' unique open videos' : 'Tabs unavailable',
      coverageNotice(source?.missedSlots ?? 0), when, shortlist.length + ' matches',
      exclusions.ignored + ' muted'].filter(Boolean).join(' · ');
    list.replaceChildren();
    function show(videoId: string, title: string, reason: string) {
      const row = el('article');
      const item = source?.items.find(i => i.itemId === videoId);
      const detail = item ? 'Discovery · ' + item.publishedAt.slice(0, 10) + (item.useful ? ' · Marked useful' : '') : 'Open YouTube tab';
      const link = el('a', 'Watch on YouTube ↗');
      link.href = 'https://www.youtube.com/watch?v=' + videoId;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.dataset.videoId = videoId;
      row.append(el('small', detail), el('h3', title), el('p', reason), link);
      list.append(row);
    }
    for (const pick of shortlist) show(pick.videoId, pick.title, pick.reason);
    if (exclusions.noSignal) {
      list.append(el('h3', 'Other videos · no topic match'));
      for (const candidate of candidates) {
        if (rankRadar({ ...input, candidates: [candidate] }).exclusions.noSignal)
          show(candidate.videoId, candidate.title, 'No matching topic or saved subject in this Space.');
      }
    }
    if (!list.childElementCount) list.append(el('p', 'Open a YouTube video in this window or review your Discovery feed. Known and muted videos stay hidden.'));
  }
  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), 160);
  }
  function updated(_id: number, change: chrome.tabs.TabChangeInfo) {
    if (change.title !== undefined || change.url !== undefined) schedule();
  }
  function changed(data: Record<string, chrome.storage.StorageChange>, area: string) {
    if (area !== 'local') return;
    if (data[HOME_RADAR_KEY]) {
      optVersion++;
      showOption(data[HOME_RADAR_KEY].newValue === true);
    }
    if (data.chaptermind_settings || data[SPACES_STORAGE_KEY] || data[WATCHLIST_REVISION_KEY]) {
      generation++;
      profile = undefined;
      previous = '';
      list.replaceChildren();
      status.textContent = 'Updating matches…';
      schedule();
    } else if (Object.keys(data).some(k => k.startsWith('cm.discovery.'))) schedule();
  }
  chrome.tabs.onUpdated.addListener(updated);
  chrome.tabs.onRemoved.addListener(schedule);
  chrome.tabs.onAttached.addListener(schedule);
  chrome.tabs.onDetached.addListener(schedule);
  chrome.storage.onChanged.addListener(changed);
  void refresh();
  return () => {
    closed = true;
    stopFileIssue();
    window.clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.tabs.onRemoved.removeListener(schedule);
    chrome.tabs.onAttached.removeListener(schedule);
    chrome.tabs.onDetached.removeListener(schedule);
    chrome.storage.onChanged.removeListener(changed);
    root.replaceChildren();
  };
}
