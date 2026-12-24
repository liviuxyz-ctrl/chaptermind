import type { KnowledgeEntry } from '../../shared/types';
import { captionMatch, captionParts, savedFile, type SavedLine as Line, type SavedView } from './saved-captions';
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

/** Keep long phone imports usable with the keyboard. Only mount one page of cue buttons. */
export function mountSavedLines(parent: HTMLElement, entry: KnowledgeEntry,
    jump: (video: string, seconds: number, text: string, secondary?: string) => HTMLButtonElement) {
  const lines = entry.phoneAnalysis?.lines ?? [];
  if (!lines.length) return;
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
  search.setAttribute('aria-label', 'Search original and translated captions');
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
    const result = linePage(lines, search.value, page);
    current = result.current;
    previous.hidden = result.total <= size;
    next.hidden = result.total <= size;
    previous.disabled = !result.start;
    next.disabled = result.end >= result.total;
    previous.onclick = () => render(result.current - 1, true);
    next.onclick = () => render(result.current + 1, true);
    notice.textContent = !result.total ? 'No matching lines'
      : result.total === 1 ? (search.value.trim() ? '1 match' : '1 line')
      : (result.start + 1) + '–' + result.end + ' of ' + result.total;
    const description = 'All ' + lines.length + (lines.length === 1 ? ' line · ' : ' lines · ') + view;
    if (fileNote.textContent !== description) fileNote.textContent = description;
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
  parent.append(search, menu, list);
  const files = document.createElement('div');
  files.className = 'saved-caption-files';
  files.append(fileNote);
  for (const type of ['txt', 'srt'] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-sm';
    button.textContent = type.toUpperCase();
    button.setAttribute('aria-label', 'Download all captions as ' + type.toUpperCase());
    button.onclick = () => {
      const content = savedFile(entry, view, type);
      if (!content) {
        fileNote.textContent = 'Check the saved lines and timestamps before exporting.';
        return;
      }
      downloadTextFile(sanitizeFilename(entry.title) + '-' + view.toLowerCase() + '.' + type, content,
        type === 'srt' ? 'application/x-subrip;charset=utf-8' : 'text/plain;charset=utf-8');
    };
    files.append(button);
  }
  parent.append(files);
  render(0);
}
