/** Transcript tab. */
import { stripSponsorSegmentsFromTranscript } from '../../shared/sponsorblock';
import { formatTimestamp } from '../../shared/chapters';
import { emptyTranscriptStatus, nextRovingIndex, transcriptWindow } from '../ui-logic';
import { videoState } from '../store';
import { showBanner } from '../components/banner';
import { seekVideo } from './now';

let transcriptSearch = '';
/** U-12: whether the user asked to render the full transcript past TRANSCRIPT_RENDER_LIMIT. */
let transcriptShowAll = false;
let transcriptWindowKey = '';

export function renderTranscriptTab() {
  const statusEl = document.getElementById('transcript-status') as HTMLElement;
  const listEl = document.getElementById('transcript-list') as HTMLElement;
  const hideSponsors = (document.getElementById('hide-sponsors-toggle') as HTMLInputElement).checked;
  listEl.textContent = '';

  if (!videoState?.meta) {
    statusEl.textContent = 'Open a YouTube video to inspect its transcript.';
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
    statusEl.textContent = emptyTranscriptStatus(
      videoState.transcriptStatus,
      videoState.transcriptError
    );
    return;
  }

  const allSegs = [...videoState.sponsorSegments, ...videoState.aiSponsors];
  const stripped = stripSponsorSegmentsFromTranscript(rawCues, allSegs);
  const cuesToRender = hideSponsors ? stripped.cleanedCues : rawCues;
  const filtered = cuesToRender.filter((c) =>
    transcriptSearch ? c.text.toLowerCase().includes(transcriptSearch.toLowerCase()) : true
  );

  const { renderCount, remaining } = transcriptWindow(filtered.length, transcriptShowAll);
  const shownText =
    remaining > 0 ? `${renderCount} of ${filtered.length} lines shown` : `${filtered.length} lines shown`;
  statusEl.textContent = `${shownText} · ${stripped.removedCueCount} sponsor cues (${stripped.removedDurationSec}s) ${hideSponsors ? 'hidden' : 'marked'}`;

  const sponsorRanges = allSegs.filter(
    (s) => !s.disabled && s.category !== 'chapter' && s.category !== 'poi_highlight'
  );

  for (const cue of filtered.slice(0, renderCount)) {
    const row = document.createElement('div');
    const isSponsor =
      !hideSponsors &&
      sponsorRanges.some((r) => cue.startSec >= r.startTime && cue.startSec <= r.endTime);
    row.className = `cue-row${isSponsor ? ' is-sponsor' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = listEl.childElementCount === 0 ? 0 : -1;
    row.addEventListener('click', () => void seekVideo(cue.startSec));

    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(cue.startSec);

    const text = document.createElement('span');
    text.textContent = cue.text;

    row.append(ts, text);
    listEl.appendChild(row);
  }

  if (remaining > 0) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn btn-sm transcript-more';
    moreBtn.textContent = `Show remaining ${remaining} line${remaining === 1 ? '' : 's'}`;
    moreBtn.addEventListener('click', () => {
      transcriptShowAll = true;
      renderTranscriptTab();
      // Keep keyboard users near where they were: focus the first newly revealed cue.
      const rows = listEl.querySelectorAll<HTMLElement>('.cue-row');
      rows[renderCount]?.focus();
    });
    listEl.appendChild(moreBtn);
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
}

export function bindTranscriptEvents() {
  // Transcript tab
  bindTranscriptRovingFocus();
  document
    .getElementById('hide-sponsors-toggle')
    ?.addEventListener('change', () => renderTranscriptTab());
  document.getElementById('transcript-search')?.addEventListener('input', (e) => {
    transcriptSearch = (e.target as HTMLInputElement).value;
    renderTranscriptTab();
  });
  document.getElementById('copy-transcript-btn')?.addEventListener('click', async () => {
    if (!videoState?.transcript.length) return;
    const stripped = stripSponsorSegmentsFromTranscript(
      videoState.transcript,
      [...videoState.sponsorSegments, ...videoState.aiSponsors]
    );
    const text = stripped.cleanedCues
      .map((c) => `[${formatTimestamp(c.startSec)}] ${c.text}`)
      .join('\n');
    await navigator.clipboard.writeText(text);
    showBanner(`Copied ${stripped.cleanedCues.length} sponsor-free transcript lines!`, 'success');
  });
}
