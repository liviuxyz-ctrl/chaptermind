import type { KnowledgeEntry, TranscriptCue } from '../../shared/types';
import { formatTimestamp } from '../../shared/chapters';

type Line = Pick<TranscriptCue, 'text' | 'startSec' | 'translation'> & { durationSec?: number };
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
  const lines = entry.phoneAnalysis?.lines;
  if (!lines?.length) return;
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'input input-sm';
  search.placeholder = 'Search saved captions';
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
  const previous = document.createElement('button');
  const next = document.createElement('button');
  function render(page: number, move = false) {
    const result = linePage(lines!, search.value, page);
    previous.hidden = result.total <= size;
    next.hidden = result.total <= size;
    previous.disabled = !result.start;
    next.disabled = result.end >= result.total;
    previous.onclick = () => render(result.current - 1, true);
    next.onclick = () => render(result.current + 1, true);
    notice.textContent = result.total
      ? (result.start + 1) + '–' + result.end + ' of ' + result.total
      : 'No matching lines';
    list.replaceChildren(...result.rows.map(line => jump(entry.videoId, line.startSec, line.text, line.translation)));
    list.scrollTop = 0;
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
  parent.append(search, menu, list);
  render(0);
}
