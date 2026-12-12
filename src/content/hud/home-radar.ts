import { HOME_RADAR_KEY, type HomePick } from '../../shared/home-radar';
import { ACTIVE_SPACE_STORAGE_KEY, SPACES_STORAGE_KEY } from '../../shared/spaces';
import { sendRuntimeMessage } from '../runtime';
import { SHELF_CSS } from './home-radar-style';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

// Local artwork avoids thumbnail requests for videos the viewer hasn't opened.
function art(index: number) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 200 200');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  svg.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 21; i++) {
    const path = document.createElementNS(ns, 'path');
    const y = 12 * i - 30;
    path.setAttribute('d', index % 2
      ? `M -5 ${y} Q 50 ${220-y} 100 ${y} T 205 ${y}`
      : `M -5 ${y} C 90 ${y+115}, 100 ${y-100}, 205 ${y-32}`);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', index % 2 ? '#ffddb6' : '#9afae2');
    path.setAttribute('opacity', String(.22 + i * .025));
    svg.append(path);
  }
  return svg;
}

function watch(videoId: string, seconds = 0) {
  const a = element('a');
  a.href = 'https://www.youtube.com/watch?v=' + videoId + (seconds ? '&t=' + seconds + 's' : '');
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function card(pick: HomePick, index: number) {
  const { videoId, title, reason, publishedAt, seconds, label } = pick;
  const row = element('article');
  const cover = watch(videoId);
  cover.className = 'art';
  cover.tabIndex = -1;
  cover.setAttribute('aria-label', 'Play ' + title);
  cover.append(art(index), element('span', '', 'play'));
  const details = element('div', '', 'body');
  const heading = element('h3');
  const link = watch(videoId);
  link.textContent = title;
  heading.append(link);
  const date = publishedAt && new Date(publishedAt).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
  details.append(element('div', ['Discovery', date].filter(Boolean).join('  ·  '), 'meta'), heading);
  details.append(element('p', reason.replace('Channel or description mentions a priority topic', 'Topic match in the description')));
  const action = watch(videoId, seconds);
  action.className = 'action';
  if (seconds) {
    const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    action.append(element('b', 'Jump to ' + time), element('span', label));
  } else {
    if (label) details.append(element('p', label));
    action.textContent = 'Watch from the start ↗';
  }
  details.append(action);
  row.append(cover, details);
  return row;
}

function shelf(picks: HomePick[], dismiss: () => void) {
  const host = element('div');
  host.id = 'chaptermind-home-radar';
  const shadow = host.attachShadow({ mode: 'closed' });
  const css = element('style', SHELF_CSS);
  const section = element('section');
  section.setAttribute('aria-label', 'ChapterMind Radar');
  const header = element('header');
  const title = element('h2');
  title.append(element('i'), 'Worth watching');
  const hide = element('button', 'Hide');
  hide.title = 'Hide until this tab reloads';
  hide.onclick = dismiss;
  header.append(title, element('small', 'ChapterMind Radar'), hide);
  const list = element('div', '', 'cards');
  list.append(...picks.map(card));
  section.append(header);
  if (picks.some(pick => pick.incomplete)) {
    const warning = element('p', 'Incomplete coverage. Open Discovery to check for missed updates.', 'coverage');
    warning.setAttribute('role', 'status');
    section.append(warning);
  }
  section.append(list);
  shadow.append(css, section);
  return host;
}

export function homeRadar() {
  let host: HTMLElement | undefined;
  let anchor: Element | null = null;
  let version = 0;
  let hidden = false;
  let retry = false;
  let attempts = 0;
  function reset() {
    retry = false;
    attempts = 0;
    version++;
    host?.remove();
    host = undefined;
    anchor = null;
  }
  function grid() {
    if (hidden || location.origin !== 'https://www.youtube.com' || location.pathname !== '/' ||
        new URLSearchParams(location.search).has('cm_headless')) return null;
    const home = document.querySelector('ytd-browse[page-subtype="home"]:not([hidden])');
    return home?.querySelector('ytd-rich-grid-renderer') ?? home?.querySelector('#primary') ?? null;
  }
  function sync() {
    const target = grid();
    const parent = target?.id === 'primary' ? target : target?.parentElement;
    if (target !== anchor || (host && (!host.isConnected || host.parentElement !== parent))) {
      reset();
      anchor = target;
    } else if (!retry) return;
    if (!target) return;
    retry = false;
    attempts++;
    const turn = version;
    void sendRuntimeMessage<HomePick[]>({ type: 'HOME_RADAR_GET' }).then(picks => {
      if (turn !== version) return;
      if (grid() !== target) return reset();
      if (!Array.isArray(picks)) throw new Error('No Home response');
      if (!picks.length) return;
      host = shelf(picks, () => { hidden = true; reset(); });
      if (target.id === 'primary') target.prepend(host);
      else {
        if (target.querySelector('ytd-feed-filter-chip-bar-renderer')) host.style.paddingTop = '56px';
        target.before(host);
      }
    }).catch(() => {
      // The worker can restart while the page stays open. Reuse the navigation poll,
      // with a finite retry budget per grid. A valid empty shortlist stays cached.
      if (turn === version && attempts < 3) retry = true;
    });
  }
  function changed(data: Record<string, chrome.storage.StorageChange>) {
    if (data[HOME_RADAR_KEY] || data.chaptermind_settings || data[ACTIVE_SPACE_STORAGE_KEY] ||
        data[SPACES_STORAGE_KEY] || Object.keys(data).some(key => key.startsWith('cm.discovery.'))) {
      reset();
      sync();
    }
  }
  chrome.storage.local.onChanged.addListener(changed);
  return { sync, stop() {
    hidden = true;
    reset();
    chrome.storage.local.onChanged.removeListener(changed);
  } };
}
