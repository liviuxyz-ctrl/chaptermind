import type { Chapter } from '../../shared/types';
import { getActiveChapter } from '../../shared/chapters';
import { nextTabIndex } from '../ui-logic';
import { closeOpenMenu } from './menu';
import { openSettingsSection } from './tab-nav';

const sections = ['chapters', 'skips'] as const;
type Section = typeof sections[number];
const compactSize = 3;
let expanded = false;

export function selectNowSection(section: Section, focus = false) {
  closeOpenMenu();
  for (const name of sections) {
    const tab = document.getElementById(`now-${name}-tab`);
    const panel = document.getElementById(`now-${name}`);
    if (!tab || !panel) continue;
    const active = name === section;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    panel.hidden = !active;
    if (active && focus) {
      tab.focus({ preventScroll: true });
      tab.scrollIntoView({ block: 'nearest' });
    }
  }
}

export function resetNowSections() {
  expanded = false;
  selectNowSection('chapters');
}

export function bindNowSections(refresh: () => void) {
  sections.forEach((name, i) => {
    const tab = document.getElementById(`now-${name}-tab`);
    tab?.addEventListener('click', () => selectNowSection(name));
    tab?.addEventListener('keydown', (event) => {
      const next = nextTabIndex(i, sections.length, event.key);
      if (next === null) return;
      event.preventDefault();
      selectNowSection(sections[next]!, true);
    });
    document.getElementById(`settings-${name}-btn`)?.addEventListener('click', () => {
      document.querySelector<HTMLElement>('.tab[data-tab="watching"]')?.click();
      selectNowSection(name, true);
    });
  });
  document.getElementById('now-settings-btn')?.addEventListener('click', () => openSettingsSection('playback-card'));
  document.getElementById('chapters-expand')?.addEventListener('click', () => {
    expanded = !expanded;
    refresh();
    // The control moves to the end of the expanded list. Keep the current row on screen.
    const seek = document.querySelector<HTMLElement>('#chapters-list .active .ch-seek')
      ?? document.querySelector<HTMLElement>('#chapters-list .ch-row:not([hidden]) .ch-seek');
    seek?.focus({ preventScroll: true });
    seek?.scrollIntoView({ block: 'nearest' });
  });
}

/** Refresh only on a chapter/paused change, list replacement or explicit view toggle. */
export function updateChapterWindow(chapters: Chapter[], time: number, paused: boolean, searching: boolean) {
  const list = document.getElementById('chapters-list');
  const more = document.getElementById('chapters-expand');
  if (!list || !more) return;
  const active = getActiveChapter(chapters, time);
  const index = active ? chapters.indexOf(active) : -1;
  const previous = document.getElementById('chapter-prev') as HTMLButtonElement;
  const next = document.getElementById('chapter-next') as HTMLButtonElement;
  previous.disabled = !chapters.length || (index <= 0 && time <= (active?.startTime ?? 0) + 0.25);
  next.disabled = !chapters.length || index === chapters.length - 1;
  const key = [index, paused, expanded, searching].join('|');
  if (list.dataset.window === key) return;
  list.dataset.window = key;

  const cards = Array.from(list.querySelectorAll<HTMLElement>('[data-chapter-id]'));
  const current = cards.findIndex((card) => card.dataset.chapterId === active?.id);
  const compact = !expanded && !searching && cards.length > compactSize;
  const start = Math.max(0, Math.min(current, cards.length - compactSize));
  const focused = document.activeElement;
  let refocus = false;
  cards.forEach((card, i) => {
    const on = current === i;
    const hidden = compact && (i < start || i >= start + compactSize);
    if ((hidden && card.contains(focused)) || (!on && card.querySelector('.ch-skip-now') === focused)) {
      refocus = true;
    }
    card.hidden = hidden;
    card.classList.toggle('active', on);
    const seek = card.querySelector('.ch-seek');
    if (on) {
      seek?.setAttribute('aria-current', 'true');
      const status = card.querySelector('.ch-current');
      if (status) status.textContent = `${paused ? 'Paused' : 'Playing'} · Chapter ${index + 1} of ${chapters.length}`;
    } else {
      seek?.removeAttribute('aria-current');
    }
  });
  if (refocus) cards[Math.max(0, current)]?.querySelector<HTMLElement>('.ch-seek')?.focus({ preventScroll: true });
  more.hidden = cards.length <= compactSize || searching;
  more.setAttribute('aria-expanded', String(expanded));
  more.textContent = expanded ? 'Show fewer chapters' : `Show all ${cards.length} chapters`;
}
