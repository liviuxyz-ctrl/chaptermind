import type { KnowledgeEntry } from '../../shared/types';
import { captionMatch, captionParts, hiddenCaptionLines, savedFile, type SavedLine as Line, type SavedTrack, type SavedView } from './saved-captions';
import { downloadTextFile, sanitizeFilename } from '../dom-utils';
import { formatTimestamp } from '../../shared/chapters';

const size = 40;

/** Name the first and last saved cue, not the end of the video or a guessed speech duration. */
export function savedRange(lines: readonly Line[], seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0 || !Array.isArray(lines) || !lines.length) return '';
  const first = lines[0]?.startSec;
  const last = lines[lines.length - 1];
  if (!Number.isFinite(first) || first < 0 || !Number.isFinite(last?.startSec) ||
      last.startSec < first || last.startSec >= seconds) return '';
  const span = Number.isFinite(last.durationSec) && last.durationSec > 0 ? Math.ceil(last.durationSec) : 1;
  if (first <= 15 && seconds - last.startSec - span <= 15) return '';
  const begin = formatTimestamp(first);
  const end = formatTimestamp(last.startSec);
  return (begin === end ? begin : begin + '–' + end) + ' of ' + formatTimestamp(seconds);
}

export function previewRange(entry: Pick<KnowledgeEntry, 'cleanedTranscript' | 'durationSec' | 'phoneAnalysis' | 'tldr'>) {
  // A short additional track must never describe a full browser analysis as an excerpt.
  const other = entry.phoneAnalysis;
  if (!other || !other.summary || other.summary !== entry.tldr) return '';
  const range = savedRange(other.lines, entry.durationSec);
  if (!range) return '';
  if (entry.cleanedTranscript?.length && range !== savedRange(entry.cleanedTranscript, entry.durationSec)) return '';
  return range;
}

export function linePage(lines: readonly Line[], filter: string, page: number) {
  const needle = filter.trim().toLowerCase();
  const matches = needle ? lines.filter(line =>
    (line?.text || '').toLowerCase().includes(needle) ||
    (line?.translation || '').toLowerCase().includes(needle)) : lines;
  const current = Math.min(Math.max(0, Math.ceil(matches.length / size) - 1), Math.max(0, Math.trunc(page) || 0));
  const start = current * size;
  const end = Math.min(start + size, matches.length);
  return { current, start, end, total: matches.length, rows: matches.slice(start, end) };
}

/** Keep long transcripts usable with the keyboard. Only mount one page of cue buttons. */
export function mountSavedLines(parent: HTMLElement, entry: KnowledgeEntry, track: SavedTrack,
    jump: (video: string, seconds: number, text: string, secondary?: string) => HTMLButtonElement) {
  const { lines } = track;
  if (!lines.length) return;
  const masks = hiddenCaptionLines(entry, track);
  const hidden = new Set<number>();
  const downloads = new Map<'txt' | 'srt', HTMLButtonElement>();
  let visible = lines;
  const hasTranslation = lines.some(line => typeof line?.translation === 'string' && line.translation.trim());
  let view: SavedView = 'Original';
  let current = 0;
  const choices = document.createElement('div');
  choices.className = 'saved-caption-tracks';
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', 'Caption language');
  const buttons = new Map<SavedView, HTMLButtonElement>();
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'input input-sm';
  search.placeholder = hasTranslation ? 'Search either language' : 'Search saved captions';
  search.setAttribute('aria-label', hasTranslation ? 'Search original and translated captions' : 'Search saved captions');
  const menu = document.createElement('div');
  menu.className = 'saved-caption-pages';
  const notice = document.createElement('span');
  notice.className = 'muted-small';
  notice.setAttribute('role', 'status');
  const list = document.createElement('div');
  list.className = 'takeaways saved-lines';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Saved transcript');
  const fileNote = document.createElement('span');
  fileNote.className = 'muted-small';
  fileNote.setAttribute('role', 'status');
  const previous = document.createElement('button');
  const next = document.createElement('button');
  function render(page: number, move = false, keepLine = false) {
    const top = list.getBoundingClientRect().top;
    const anchor = keepLine ? Array.from(list.children).findIndex(el => el.getBoundingClientRect().bottom > top + 1) : -1;
    const offset = anchor < 0 ? 0 : (list.children.item(anchor)?.getBoundingClientRect().top ?? top) - top;
    for (const [mode, button] of buttons) button.setAttribute('aria-pressed', String(mode === view));
    const result = linePage(visible, search.value, page);
    current = result.current;
    previous.hidden = result.total <= size;
    next.hidden = result.total <= size;
    previous.disabled = !result.start;
    next.disabled = result.end >= result.total;
    previous.onclick = () => render(result.current - 1, true);
    next.onclick = () => render(result.current + 1, true);
    notice.textContent = !visible.length ? 'All lines hidden. Turn off a filter to see them.'
      : !result.total ? 'No matching lines'
      : result.total === 1 ? (search.value.trim() ? '1 match' : '1 line')
      : (result.start + 1) + '–' + result.end + ' of ' + result.total;
    const description = (hidden.size ? visible.length + ' of ' : 'All ') + lines.length +
      (lines.length === 1 ? ' line · ' : ' lines · ') + view;
    if (fileNote.textContent !== description) fileNote.textContent = description;
    for (const [type, button] of downloads) {
      button.disabled = !visible.length;
      button.setAttribute('aria-label', 'Download ' + (hidden.size ? 'filtered' : 'all') + ' captions as ' + type.toUpperCase());
    }
    const needle = search.value.trim().toLowerCase();
    list.replaceChildren(...result.rows.map(line => {
      const [primary, secondary] = captionParts(line, view);
      const button = jump(entry.videoId, line.startSec, primary, secondary);
      const hint = captionMatch(line, needle, view);
      if (hint) {
        const note = document.createElement('span');
        note.className = 'saved-caption-match';
        note.textContent = hint;
        button.lastElementChild?.append(note);
      }
      return button;
    }));
    list.scrollTop = 0;
    const row = anchor >= 0 ? list.children.item(anchor) : null;
    if (row) {
      const bounds = row.getBoundingClientRect();
      list.scrollTop = bounds.top - list.getBoundingClientRect().top - Math.max(offset, 1 - bounds.height);
    }
    if (move) list.querySelector('button')?.focus();
  }
  for (const [btn, name] of [[previous, 'Previous'], [next, 'Next']] as const) {
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm';
    btn.textContent = name;
    btn.setAttribute('aria-label', name + ' caption page');
  }
  search.addEventListener('input', () => render(0));
  menu.append(previous, notice, next);
  if (hasTranslation) {
    for (const mode of ['Original', 'Translated', 'Both'] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = mode;
      button.addEventListener('click', () => {
        if (mode === view) return;
        view = mode;
        render(current, false, true);
      });
      choices.append(button);
      buttons.set(mode, button);
    }
    parent.append(choices);
  }
  if (masks.community.size || masks.ai.size) {
    const filters = document.createElement('div');
    filters.className = 'saved-caption-filters';
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', 'Reading and download filters');
    const selected = new Set<Set<number>>();
    for (const [name, mask] of [['SponsorBlock', masks.community], ['AI segments', masks.ai]] as const) {
      if (!mask.size) continue;
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => {
        if (input.checked) selected.add(mask);
        else selected.delete(mask);
        hidden.clear();
        for (const group of selected) for (const i of group) hidden.add(i);
        visible = hidden.size ? lines.filter((_, i) => !hidden.has(i)) : lines;
        render(0);
      });
      label.append(input, 'Hide ' + name + ' · ' + mask.size);
      filters.append(label);
    }
    const hint = document.createElement('span');
    hint.className = 'muted-small';
    hint.textContent = 'Filters apply to reading and downloads. Search only changes the list.';
    filters.append(hint);
    parent.append(filters);
  }
  parent.append(search, menu, list);
  const files = document.createElement('div');
  files.className = 'saved-caption-files';
  files.append(fileNote);
  for (const type of ['txt', 'srt'] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-sm';
    button.textContent = type.toUpperCase();
    downloads.set(type, button);
    button.onclick = () => {
      const content = savedFile(entry, view, type, track, hidden);
      if (!content) {
        fileNote.textContent = 'Check the saved lines and timestamps before exporting.';
        return;
      }
      const suffix = (track.alternative ? '-' + track.alternative : '') + (hidden.size ? '-filtered' : '');
      downloadTextFile(sanitizeFilename(entry.title) + '-' + view.toLowerCase() + suffix + '.' + type, content,
        type === 'srt' ? 'application/x-subrip;charset=utf-8' : 'text/plain;charset=utf-8');
    };
    files.append(button);
  }
  parent.append(files);
  render(0);
}
