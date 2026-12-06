/** Transcript tab: sticky search, current-line highlight that follows playback, copy/export menu. */
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTimestamp } from '../../shared/chapters';
import type { TranscriptCue } from '../../shared/types';
import { currentCueIndex, emptyTranscriptStatus, nextRovingIndex, transcriptWindow } from '../ui-logic';
import { videoState } from '../store';
import { S } from '../strings';
import { showBanner } from '../components/banner';
import { bindMenu } from '../components/menu';
import { setChipPressed, setPill } from '../components/chip';
import { emptyState } from '../components/empty-state';
import { seekVideo } from './now';

let transcriptSearch = '';
/** U-12: whether the user asked to render the full transcript past TRANSCRIPT_RENDER_LIMIT. */
let transcriptShowAll = false;
let transcriptWindowKey = '';
let hideSponsors = true;
let followPlayback = true;
/** Pause auto-scroll for a few seconds after the user scrolls the list by hand. */
let userScrolledAt = 0;
/** Start times of the rendered rows, in order (for the current-line lookup). */
let renderedStarts: number[] = [];
let currentRowIdx = -1;

function sponsorFreeCues(): TranscriptCue[] {
  if (!videoState) return [];
  return stripSponsorSegmentsFromTranscript(videoState.transcript, [
    ...videoState.sponsorSegments,
    ...videoState.aiSponsors,
  ]).cleanedCues;
}

export function renderTranscriptTab() {
  const statusEl = document.getElementById('transcript-status') as HTMLElement;
  const listEl = document.getElementById('transcript-list') as HTMLElement;
  const verifiedPill = document.getElementById('transcript-verified-pill');
  listEl.textContent = '';
  renderedStarts = [];
  currentRowIdx = -1;

  const tv = videoState?.transcriptVerification;
  if (verifiedPill) {
    // A low-confidence pass (not double-checked against the title) shows no pill at all.
    if (tv && videoState?.transcript.length && !(tv.ok && tv.confidence !== 'verified')) {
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
  }

  const rawCues = videoState.transcript;
  if (rawCues.length === 0) {
    statusEl.textContent = emptyTranscriptStatus(videoState.transcriptStatus, videoState.transcriptError);
    return;
  }

  const allSegs = [...videoState.sponsorSegments, ...videoState.aiSponsors];
  const stripped = stripSponsorSegmentsFromTranscript(rawCues, allSegs);
  const cuesToRender = hideSponsors ? stripped.cleanedCues : rawCues;
  const q = transcriptSearch.toLowerCase();
  const filtered = cuesToRender.filter((c) => (q ? c.text.toLowerCase().includes(q) : true));

  const { renderCount, remaining } = transcriptWindow(filtered.length, transcriptShowAll);
  statusEl.textContent = S.transcriptStatus(
    renderCount,
    filtered.length,
    stripped.removedCueCount,
    stripped.removedDurationSec,
    hideSponsors
  );

  if (filtered.length === 0) {
    listEl.appendChild(emptyState({ title: S.transcriptNoMatch, compact: true }));
    return;
  }

  const sponsorRanges = allSegs.filter(
    (s) => !s.disabled && s.category !== 'chapter' && s.category !== 'poi_highlight'
  );

  for (const cue of filtered.slice(0, renderCount)) {
    const row = document.createElement('div');
    const isSponsor =
      !hideSponsors && sponsorRanges.some((r) => cue.startSec >= r.startTime && cue.startSec <= r.endTime);
    row.className = `cue-row${isSponsor ? ' is-sponsor' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = listEl.childElementCount === 0 ? 0 : -1;
    row.dataset.start = String(cue.startSec);
    row.addEventListener('click', () => void seekVideo(cue.startSec));

    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(cue.startSec);

    const text = document.createElement('span');
    text.className = 'cue-text';
    text.textContent = cue.text;

    row.append(ts, text);
    if (isSponsor) {
      // Not by colour alone: sponsor lines also carry a text tag.
      const tag = document.createElement('span');
      tag.className = 'cue-tag';
      tag.textContent = S.sponsorLine;
      row.appendChild(tag);
    }
    listEl.appendChild(row);
    renderedStarts.push(cue.startSec);
  }

  if (remaining > 0) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-secondary btn-md transcript-more';
    moreBtn.textContent = S.transcriptMore(remaining);
    moreBtn.addEventListener('click', () => {
      transcriptShowAll = true;
      renderTranscriptTab();
      // Keep keyboard users near where they were: focus the first newly revealed cue.
      const rows = listEl.querySelectorAll<HTMLElement>('.cue-row');
      rows[renderCount]?.focus();
    });
    listEl.appendChild(moreBtn);
  }
  updateTranscriptPlayback(true);
}

/**
 * Highlights the line being spoken and keeps it in view while the Transcript tab is open,
 * "Follow playback" is on, no search is active and the user has not just scrolled by hand.
 */
export function updateTranscriptPlayback(force = false) {
  const listEl = document.getElementById('transcript-list');
  if (!listEl || !videoState?.meta) return;
  const idx = followPlayback ? currentCueIndex(renderedStarts, videoState.currentTimeSec) : -1;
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

  const panel = document.getElementById('tab-transcript');
  const visible = panel?.classList.contains('active');
  const listHasFocus = listEl.contains(document.activeElement);
  if (visible && !transcriptSearch && !listHasFocus && Date.now() - userScrolledAt > 4000) {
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

function transcriptLines(withTimestamps: boolean): string[] {
  return sponsorFreeCues().map((c) => (withTimestamps ? `[${formatTimestamp(c.startSec)}] ${c.text}` : c.text));
}

export function bindTranscriptEvents() {
  bindTranscriptRovingFocus();

  const actionsBtn = document.getElementById('transcript-actions-btn') as HTMLButtonElement | null;
  const actionsMenu = document.getElementById('transcript-actions-menu');
  if (actionsBtn && actionsMenu) bindMenu(actionsBtn, actionsMenu);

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

  const copy = async (withTimestamps: boolean) => {
    const lines = transcriptLines(withTimestamps);
    if (lines.length === 0) {
      showBanner(S.needVideo, 'error');
      return;
    }
    await navigator.clipboard.writeText(lines.join('\n'));
    showBanner(S.transcriptCopied(lines.length), 'success');
  };
  document.getElementById('copy-transcript-btn')?.addEventListener('click', () => void copy(true));
  document.getElementById('copy-transcript-text-btn')?.addEventListener('click', () => void copy(false));
  document.getElementById('export-transcript-txt-btn')?.addEventListener('click', () => {
    const lines = transcriptLines(true);
    if (lines.length === 0 || !videoState?.meta) {
      showBanner(S.needVideo, 'error');
      return;
    }
    const header = `${videoState.meta.title}\n${videoState.meta.channelName}\nhttps://www.youtube.com/watch?v=${videoState.meta.videoId}\n\n`;
    const blob = new Blob([header + lines.join('\n')], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${videoState.meta.title.replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || videoState.meta.videoId}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showBanner(S.transcriptDownloaded, 'success');
  });
}
