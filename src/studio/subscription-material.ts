import type { Space } from '../shared/spaces';
import { buildYouTubeTimestampUrl, formatTimestampLabel as stamp } from '../shared/youtube-url';
import { WATCH_STATUSES } from '../shared/watch-status';
import type { FeedStatus } from './subscription-model';
import type { Panel, SavedVideo, SearchHit } from './subscription-search';
import { btn, esc, ic, label, option, plural } from './subscription-ui';

export const labels: Record<'all' | FeedStatus, string> = {
  all: 'All',
  progress: 'In progress',
  unwatched: 'Unwatched',
  watched: 'Watched',
  want: 'Want',
  played: 'Played',
  unknown: 'Unknown',
  tldr_only: 'TL;DR',
};

export function monogram(name: string): string {
  const words = name.trim().replace(/^@/, '').split(/\s+/);
  const initials =
    words.length > 1
      ? words
          .slice(0, 2)
          .map((p) => p[0])
          .join('')
      : name.replace(/^@/, '').slice(0, 2);
  const hue = ((name.charCodeAt(0) || 0) * 77 + name.length * 101) % 360;
  return `<span class="sub-icon" style="--h:${hue}">${esc(initials.toUpperCase() || '?')}</span>`;
}

function clockLink(v: SavedVideo, seconds: number): string {
  const url = buildYouTubeTimestampUrl(v.videoId, Number(seconds));
  if (!url) return `<span class="mono">${stamp(seconds)}</span>`;
  return `<a class="sv-time mono" target="_blank" rel="noopener noreferrer" href="${esc(url)}"
    ${label('Play on YouTube at ' + stamp(seconds))}>${stamp(seconds)}</a>`;
}

function savedNav(v: SavedVideo, panel?: Panel) {
  const panels: [Panel, string, number][] = [
    ['brief', 'Summary', 1],
    ['chapters', 'Chapters', v.chapters.length],
    ['cards', 'Cards', v.knowledgeCards.length],
    ['visuals', 'Visuals', v.frameArtifacts.length],
    ['transcript', 'Transcript', v.cleanedTranscript.length],
  ];
  return `<div class="sv-tabs" role="group" aria-label="Saved material for ${esc(v.title)}">
    ${panels
      .filter(([, , n]) => n)
      .map(
        ([key, name, n]) => `
      <button type="button" class="sv-tab" aria-expanded="${panel === key}" aria-controls="sv-${esc(v.videoId)}"
        data-section="${key}" ${label((panel === key ? 'Close ' : 'View ') + name + ' for ' + v.title)}>
        ${key === 'brief' ? ic('chevron') : ''}${name}${key === 'brief' || key === 'transcript' ? '' : ` <span>${n}</span>`}
      </button>`
      )
      .join('')}</div>`;
}

export function cueRows(v: SavedVideo, text: string) {
  const term = text.trim().toLowerCase();
  const matches = v.cleanedTranscript.filter((c) => !term || c.text.toLowerCase().includes(term));
  const count = term
    ? `<div class="sv-caption" role="status">${matches.length} of ${v.cleanedTranscript.length} segments</div>`
    : '';
  return (
    count +
    matches
      .map((c) => {
        const i = term ? c.text.toLowerCase().indexOf(term) : -1;
        const body =
          i < 0
            ? esc(c.text)
            : `${esc(c.text.slice(0, i))}<mark>${esc(c.text.slice(i, i + term.length))}</mark>${esc(c.text.slice(i + term.length))}`;
        return `<div class="sv-line sv-cue" data-start="${esc(c.startSec)}">${clockLink(v, c.startSec)}<div>${body}</div></div>`;
      })
      .join('')
  );
}

function content(v: SavedVideo, which: Panel, space: Space, status: FeedStatus): string {
  const part =
    status === 'progress'
      ? v.chapters.find((c) => v.watchedSec >= c.startTime && v.watchedSec < c.endTime)
      : undefined;
  switch (which) {
    case 'brief': {
      const jump = part
        ? `<button type="button" class="sv-last" data-part="${v.chapters.indexOf(part)}">
        ${ic('history')}<span>Saved at ${stamp(v.watchedSec)} · ${esc(part.title)}</span></button>`
        : '';
      const note = v.myTake?.trim() ? `<div class="sv-note"><b>My note</b><p>${esc(v.myTake)}</p></div>` : '';
      const points = v.keyTakeaways.length
        ? `<details class="sv-points"><summary>${plural(v.keyTakeaways.length, 'takeaway')}</summary>
          ${v.keyTakeaways.map((k) => `<div class="sv-line">${clockLink(v, k.timestampSec)}<div>${esc(k.text)}</div></div>`).join('')}
        </details>`
        : '';
      return `<div class="sv-summary">${jump}<p>${esc(v.tldr || 'No saved summary yet.')}</p>${note}${points}</div>`;
    }
    case 'chapters':
      return v.chapters
        .map(
          (c, i) => `<div data-chapter="${i}" class="sv-line ${part === c ? 'sv-here' : ''}">
        ${clockLink(v, c.startTime)}<div><b>${esc(c.title)}</b>
        ${part === c ? '<span class="sv-resume">Saved position</span>' : ''}
        ${c.summary ? `<p>${esc(c.summary)}</p>` : ''}</div></div>`
        )
        .join('');
    case 'cards':
      return v.knowledgeCards
        .map((c) => {
          const seconds = c.ts?.split(':').reduce((n, t) => n * 60 + Number(t), 0);
          const link = seconds !== undefined && Number.isFinite(seconds) ? clockLink(v, seconds) : '';
          return `<div class="sv-line">${link}<div><span class="sv-kind">${esc(space.kindLabels[c.kind] || 'Card')}</span>
          <b>${esc(c.title)}</b><p>${esc(c.body)}</p>${c.code ? `<details class="sv-points"><summary>Saved code</summary><pre>${esc(c.code)}</pre></details>` : ''}</div></div>`;
        })
        .join('');
    case 'visuals':
      return v.frameArtifacts
        .map(
          (a) => `<div class="sv-line">${clockLink(v, a.timeSec)}
        <div><span class="sv-kind">${esc(a.kind)} · Saved text</span><b>${esc(a.summary || 'Saved visual')}</b>
          ${a.text ? `<pre>${esc(a.text)}</pre>` : ''}</div></div>`
        )
        .join('');
    case 'transcript':
      return `<div class="sv-find"><label class="s-find">${ic('search')}
        <input type="search" aria-label="Search this transcript" placeholder="Find in this transcript" data-transcript="${esc(v.videoId)}" autocomplete="off"></label>
        ${status === 'progress' && v.watchedSec ? `<button type="button" class="btn btn-sm" data-cue="${v.watchedSec}">At ${stamp(v.watchedSec)}</button>` : ''}
        </div><div class="sv-text">${cueRows(v, '')}</div>`;
  }
}

export function panelInner(video: SavedVideo, panel: Panel, space: Space, status: FeedStatus) {
  return `<div tabindex="0" class="sv-scroll">${content(video, panel, space, status)}</div>
    <div class="sv-footer">${btn('brief', 'Full brief', 'out', 'btn-ghost')}
      <button type="button" class="btn btn-sm btn-ghost" data-hide-saved>Collapse</button></div>`;
}

export function videoRow(
  v: SavedVideo,
  space: Space,
  status: FeedStatus,
  tags: string[],
  panel?: Panel,
  hit?: SearchHit
) {
  const secs = status === 'progress' ? v.watchedSec : 0;
  const url = buildYouTubeTimestampUrl(v.videoId, secs);
  const pct = v.watchedPercent;
  const css = {
    watched: 'watched',
    want: 'want',
    progress: 'blue',
    played: 'blue',
    tldr_only: 'tldr',
    unknown: '',
    unwatched: '',
  }[status];
  const options = [...new Set([status, ...WATCH_STATUSES])]
    .map((k) => option(k, k === 'progress' && pct ? pct + '% watched' : labels[k], k === status))
    .join('');
  const date = new Date(v.savedAt).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return `<article class="vrow is-${status}${panel ? ' sv-expanded' : ''}" data-id="${esc(v.videoId)}">
    <button type="button" class="vrow-thumb" data-show-brief ${label('Toggle saved summary for ' + v.title)}>
      ${monogram(v.channelName || v.title)}
      ${v.durationSec ? `<span class="thumb-dur mono">${stamp(v.durationSec)}</span>` : ''}
      ${pct ? `<span class="thumb-prog"><span style="width:${pct}%"></span></span>` : ''}
    </button>
    <div class="vrow-body">
      <button type="button" class="vrow-title" data-show-brief title="${esc(v.title)}">${esc(v.title)}</button>
      <div class="vrow-meta">${esc(v.channelName || 'Unknown channel')} · Saved ${esc(date)}</div>
      <div class="vrow-foot">
        <select aria-label="Watch status for ${esc(v.title)}" class="pill ${css}" data-set="${esc(v.videoId)}">${options}</select>
        ${hit ? `<button type="button" class="sv-found" data-found="${hit.key}">Found in ${esc(hit.label)}</button>` : ''}
        ${tags.map((t) => `<span class="s-tag" title="Matched title filter">${esc(t)}</span>`).join('')}
      </div>
    </div>
    ${
      url
        ? `<a class="btn btn-sm s-open" href="${esc(url)}" target="_blank" rel="noopener noreferrer">
      ${ic('play')}${secs ? 'Resume ' + stamp(secs) : 'Open'}</a>`
        : ''
    }
    ${savedNav(v, panel)}
    <div class="sv-detail" id="sv-${esc(v.videoId)}" ${panel ? '' : 'hidden'}>
      ${panel ? panelInner(v, panel, space, status) : ''}
    </div>
  </article>`;
}

export function revealHit(root: HTMLElement, hit?: SearchHit) {
  const area = root.querySelector<HTMLElement>('.sv-expanded .sv-scroll');
  if (!hit || !area) return;
  if (hit.key === 'transcript') {
    const input = area.querySelector<HTMLInputElement>('[data-transcript]');
    if (!input) return;
    input.value = hit.term;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  if (hit.label === 'takeaways') {
    const details = area.querySelector('details');
    if (details) details.open = true;
  }
  const target =
    hit.idx != null ? area.querySelectorAll('.sv-line')[hit.idx] : area.querySelector('.sv-summary');
  if (!target) return;
  for (const el of target.querySelectorAll('details')) el.open = true;
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  const q = hit.term.toLowerCase();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue;
    const at = node.data.toLowerCase().indexOf(q);
    if (at < 0 || at + hit.term.length > node.length) continue;
    const mark = document.createElement('mark');
    const part = node.splitText(at);
    part.splitText(hit.term.length);
    part.replaceWith(mark);
    mark.appendChild(part);
    area.scrollTop += mark.getBoundingClientRect().top - area.getBoundingClientRect().top - 50;
    break;
  }
}
