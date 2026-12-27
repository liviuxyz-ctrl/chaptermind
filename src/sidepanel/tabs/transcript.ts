/** Transcript tab: sticky search, current-line highlight that follows playback, copy/export menu. */
import { formatTimestamp } from '../../shared/chapters';
import { emptyTranscriptStatus, nextRovingIndex, stickyScrollMargin, transcriptWindow, TRANSCRIPT_RENDER_LIMIT } from '../ui-logic';
import { kbEntries, subscribe, videoState } from '../store';
import { bindWatchExport } from '../components/watch-export';
import { captionMatch, captionParts, type SavedView } from '../components/saved-captions';
import {
  followWindow, playingRow, sameSavedSource, savedForVideo, watchCaptions, watchRows,
  type WatchCaptions,
} from '../components/watch-captions';
import { S } from '../strings';
import { setChipPressed, setPill } from '../components/chip';
import { emptyState } from '../components/empty-state';
import { seekVideo } from './now';

let transcriptSearch = '';
/** U-12: whether the user asked to render the full transcript past TRANSCRIPT_RENDER_LIMIT. */
let transcriptShowAll = false;
let transcriptWindowKey = '';
let firstVisible = 0;
let matchingStarts: number[] = [];
let hideSponsors = true;
let followPlayback = true;
/** Pause auto-scroll for a few seconds after the user scrolls the list by hand. */
let userScrolledAt = 0;
/** Start times of the rendered rows, in order (for the current-line lookup). */
let renderedStarts: number[] = [];
let allStarts: number[] = [];
let currentRowIdx = -1;
let view: SavedView = 'Original';
let displayed: WatchCaptions | null = null;
let invalidateExport: (() => void) | undefined;
let lastVideoId: string | undefined;
let lastSaved: ReturnType<typeof savedForVideo>;

function canFollow(list: HTMLElement) {
  return followPlayback && !transcriptSearch && Date.now() - userScrolledAt > 4000 &&
    document.getElementById('tab-transcript')?.classList.contains('active') && !list.contains(document.activeElement);
}

export function renderTranscriptTab() {
  invalidateExport?.();
  const statusEl = document.getElementById('transcript-status') as HTMLElement;
  const listEl = document.getElementById('transcript-list') as HTMLElement;
  const verifiedPill = document.getElementById('transcript-verified-pill');
  const choices = document.getElementById('watch-caption-tracks')!;
  const actions = document.getElementById('transcript-actions-btn') as HTMLButtonElement;
  const search = document.getElementById('transcript-search') as HTMLInputElement;
  const sameVideo = lastVideoId === videoState?.meta?.videoId;
  lastVideoId = videoState?.meta?.videoId;
  const focusedCue = sameVideo && listEl.contains(document.activeElement)
    ? (document.activeElement as HTMLElement | null)?.dataset.start : undefined;
  const data = watchCaptions(videoState,kbEntries);
  lastSaved = savedForVideo(videoState?.meta, kbEntries);
  if (!sameVideo) {
    view = 'Original';
    userScrolledAt = 0;
    transcriptSearch = '';
    search.value = '';
    transcriptWindowKey = '';
    firstVisible = 0;
  }
  displayed = data;
  document.getElementById('hide-sponsors-toggle')!.hidden = !data?.hidden.size;
  const translated = data?.track.lines.some(line => line.translation?.trim()) ?? false;
  choices.hidden = !translated;
  if (!translated) view = 'Original';
  search.placeholder = translated ? 'Search either language' : 'Search transcript…';
  for (const btn of choices.querySelectorAll<HTMLButtonElement>('[data-caption-view]')) {
    btn.setAttribute('aria-pressed',String(btn.dataset.captionView === view));
    if (btn.dataset.captionView === 'Translated') btn.textContent = data?.track.language || 'Translated';
  }
  actions.disabled = true;
  actions.removeAttribute('title');
  listEl.textContent = '';
  renderedStarts = [];
  allStarts = [];
  matchingStarts = [];
  currentRowIdx = -1;

  const tv = videoState?.transcriptVerification;
  if (verifiedPill) {
    // A low-confidence pass (not double-checked against the title) shows no pill at all.
    if (tv && videoState?.transcript.length && !(tv.ok && tv.confidence !== 'verified') &&
        (!tv.ok || data?.source === 'video')) {
      setPill(verifiedPill, tv.ok
        ? { label: S.verified, tone: 'ok', icon: 'check' }
        : { label: S.mismatch, tone: 'danger', icon: 'alert', title: tv.reason });
      verifiedPill.classList.remove('hidden');
    } else {
      verifiedPill.classList.add('hidden');
    }
  }

  if (!videoState?.meta) {
    statusEl.textContent = '';
    listEl.appendChild(emptyState({ title: S.transcriptOpenVideo, compact: true }));
    return;
  }

  // Collapse back to the first page whenever the video or the search changes (U-12).
  const windowKey = `${videoState.meta.videoId}|${transcriptSearch}|${hideSponsors}`;
  if (windowKey !== transcriptWindowKey) {
    transcriptWindowKey = windowKey;
    transcriptShowAll = false;
    firstVisible = 0;
  }

  if (!data) {
    statusEl.textContent = tv?.ok === false ? S.transcriptMismatch :
      emptyTranscriptStatus(videoState.transcriptStatus, videoState.transcriptError);
    return;
  }

  const q = transcriptSearch.trim().toLowerCase();
  const filtered = watchRows(data,q,hideSponsors);
  const count = data.track.lines.length - (hideSponsors ? data.hidden.size : 0);
  allStarts = data.track.lines.map(line=>line.startSec);
  matchingStarts = filtered.map(({cue}) => cue.startSec);
  actions.disabled = false;
  actions.title = 'Choose which lines to copy or download';

  const { renderCount, remaining } = transcriptWindow(filtered.length, transcriptShowAll);
  const target = focusedCue !== undefined ? matchingStarts.indexOf(Number(focusedCue)) :
    canFollow(listEl) ? playingRow(allStarts, matchingStarts, videoState.currentTimeSec) : -1;
  firstVisible = remaining ? followWindow(filtered.length, target, firstVisible) : 0;
  const captionStatus = S.transcriptStatus(renderCount,filtered.length,data.hidden.size,hideSponsors,firstVisible);
  const originalCount = view === 'Original' ? 0 : data.track.lines.reduce((total, line, index) =>
    total + Number(!line.translation?.trim() && !(hideSponsors && data.hidden.has(index))), 0);
  statusEl.textContent = (data.source === 'saved' ? 'Saved transcript · ' : '') + captionStatus +
    (originalCount ? ' · ' + originalCount + ' in original language' : '') +
    (q && count ? ' · Search only filters this list' : '');

  if (filtered.length === 0) {
    listEl.appendChild(emptyState({ title: count ? S.transcriptNoMatch : S.transcriptHidden, compact: true }));
    return;
  }

  const expand = (earlier: boolean) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-md transcript-more';
    button.textContent = earlier ? S.transcriptEarlier(firstVisible) : S.transcriptMore(remaining - firstVisible);
    button.addEventListener('click', () => {
      const index = earlier ? firstVisible - 1 : firstVisible + renderCount;
      transcriptShowAll = true;
      userScrolledAt = Date.now();
      renderTranscriptTab();
      listEl.querySelectorAll<HTMLElement>('.cue-row')[index]?.focus();
    });
    listEl.appendChild(button);
  };
  if (firstVisible) expand(true);
  let restoreFocus: HTMLElement | undefined;
  for (const {cue,marker} of filtered.slice(firstVisible, firstVisible + renderCount)) {
    const row = document.createElement('div');
    row.className = `cue-row${marker ? ' is-sponsor' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = renderedStarts.length === 0 ? 0 : -1;
    row.dataset.start = String(cue.startSec);
    if (row.dataset.start === focusedCue) restoreFocus = row;
    row.addEventListener('click', () => {
      if (displayed === data && data.meta.videoId === videoState?.meta?.videoId) void seekVideo(cue.startSec);
    });

    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(cue.startSec);

    const text = document.createElement('span');
    text.className = 'cue-text';
    const [main,second] = captionParts(cue,view);
    text.textContent = main;
    const match = captionMatch(cue,q,view);
    if (second || match) {
      const note = document.createElement('span');
      note.className = second ? 'cue-translation' : 'saved-caption-match';
      note.textContent = second || match;
      text.append(note);
    }

    row.append(ts, text);
    if (marker) {
      // Not by colour alone: sponsor lines also carry a text tag.
      const tag = document.createElement('span');
      tag.className = 'cue-tag';
      tag.textContent = marker;
      if (marker === 'Both') tag.setAttribute('aria-label','SponsorBlock and AI');
      row.appendChild(tag);
    }
    listEl.appendChild(row);
    renderedStarts.push(cue.startSec);
  }

  if (remaining > firstVisible) expand(false);
  restoreFocus?.focus({ preventScroll: true });
  updateTranscriptPlayback(true);
}

/**
 * Highlights the line being spoken and keeps it in view while the Transcript tab is open,
 * "Follow playback" is on, no search is active and the user has not just scrolled by hand.
 */
export function updateTranscriptPlayback(force = false) {
  const listEl = document.getElementById('transcript-list');
  if (!listEl || !videoState?.meta) return;
  const idx = followPlayback ? playingRow(allStarts, renderedStarts, videoState.currentTimeSec) : -1;
  if (idx === -1 && matchingStarts.length > TRANSCRIPT_RENDER_LIMIT && !transcriptShowAll && canFollow(listEl)) {
    const current = playingRow(allStarts, matchingStarts, videoState.currentTimeSec);
    const next = followWindow(matchingStarts.length, current, firstVisible);
    if (next !== firstVisible) {
      firstVisible = next;
      renderTranscriptTab();
      return;
    }
  }
  if (idx === currentRowIdx && !force) return;
  const rows = listEl.querySelectorAll<HTMLElement>('.cue-row');
  const prev = rows[currentRowIdx];
  if (prev) {
    prev.classList.remove('is-current');
    prev.removeAttribute('aria-current');
  }
  currentRowIdx = idx;
  const row = rows[idx];
  if (!row) return;
  row.classList.add('is-current');
  row.setAttribute('aria-current', 'true');

  if (canFollow(listEl)) {
    const toolbar = document.querySelector<HTMLElement>('#tab-transcript .toolbar-sticky');
    if (toolbar) row.style.scrollMarginTop = stickyScrollMargin(toolbar.getBoundingClientRect().bottom) + 'px';
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    row.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }
}

/**
 * Transcript cue rows are one Tab stop (roving tabindex): Up / Down / Home / End move between
 * rows, Enter / Space seek. Clicking or focusing a row makes it the Tab stop.
 */
function bindTranscriptRovingFocus() {
  const listEl = document.getElementById('transcript-list');
  if (!listEl) return;
  const rows = () => Array.from(listEl.querySelectorAll<HTMLElement>('.cue-row'));
  const makeCurrent = (row: HTMLElement) => {
    for (const r of rows()) r.tabIndex = r === row ? 0 : -1;
  };
  listEl.addEventListener('focusin', (e) => {
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('.cue-row');
    if (row) makeCurrent(row);
  });
  listEl.addEventListener('keydown', (e) => {
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('.cue-row');
    if (!row || e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      row.click();
      return;
    }
    const all = rows();
    const next = nextRovingIndex(all.indexOf(row), all.length, e.key);
    if (next === null) return;
    e.preventDefault();
    const target = all[next];
    if (target) {
      makeCurrent(target);
      target.focus();
    }
  });
  // Wheel / touch scrolling pauses follow-scroll briefly; programmatic scrolls do not fire these.
  const markUserScroll = () => {
    userScrolledAt = Date.now();
  };
  listEl.addEventListener('wheel', markUserScroll, { passive: true });
  listEl.addEventListener('touchmove', markUserScroll, { passive: true });
  document.getElementById('tab-transcript')?.addEventListener('wheel', markUserScroll, { passive: true });
}

export function bindTranscriptEvents() {
  bindTranscriptRovingFocus();
  subscribe(key => {
    if (key === 'kbEntries' && !sameSavedSource(savedForVideo(videoState?.meta, kbEntries), lastSaved)) {
      renderTranscriptTab();
    }
  });
  for (const button of document.querySelectorAll<HTMLButtonElement>('#watch-caption-tracks [data-caption-view]')) {
    button.addEventListener('click', () => {
      const mode = button.dataset.captionView;
      if ((mode === 'Original' || mode === 'Translated' || mode === 'Both') && mode !== view) {
        view = mode;
        renderTranscriptTab();
      }
    });
  }

  invalidateExport = bindWatchExport(
    () => displayed && displayed.meta.videoId === videoState?.meta?.videoId ? displayed : null,
    () => view,
  );

  const sponsorsBtn = document.getElementById('hide-sponsors-toggle');
  if (sponsorsBtn) {
    hideSponsors = sponsorsBtn.getAttribute('aria-pressed') !== 'false';
    sponsorsBtn.addEventListener('click', () => {
      hideSponsors = !hideSponsors;
      setChipPressed(sponsorsBtn, hideSponsors);
      renderTranscriptTab();
    });
  }
  const followBtn = document.getElementById('follow-playback-toggle');
  if (followBtn) {
    followPlayback = followBtn.getAttribute('aria-pressed') !== 'false';
    followBtn.addEventListener('click', () => {
      followPlayback = !followPlayback;
      setChipPressed(followBtn, followPlayback);
      userScrolledAt = 0;
      updateTranscriptPlayback(true);
    });
  }

  document.getElementById('transcript-search')?.addEventListener('input', (e) => {
    transcriptSearch = (e.target as HTMLInputElement).value;
    renderTranscriptTab();
  });
}
