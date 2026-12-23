/** Tab navigation (WAI-ARIA tablist, U-4) and deep links into Settings sections. */
import { nextTabIndex } from '../ui-logic';
import { hideBanner } from './banner';
import { loadKb } from '../tabs/library';
import { closeOpenMenu } from './menu';
import { updateTranscriptPlayback } from '../tabs/transcript';
import { onLimitsTabShown } from '../tabs/limits';

const TAB_ORDER = ['watching', 'transcript', 'kb', 'settings', 'limits'] as const;
/** The panel document scrolls as a whole; keep one scroll position per tab. */
const scrollByTab = new Map<string, number>();

/** Switches tabs, keeping role=tab state (aria-selected + roving tabindex) in sync (U-4). */
function activateTab(target: string, opts: { focus?: boolean } = {}) {
  hideBanner();
  closeOpenMenu();
  const current = document.querySelector<HTMLElement>('.tab.active')?.dataset.tab;
  if (current && current !== target) scrollByTab.set(current, window.scrollY);
  document.querySelectorAll<HTMLElement>('.tab').forEach((b) => {
    const on = b.dataset.tab === target;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && opts.focus) b.focus();
  });
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  document.getElementById(`tab-${target}`)?.classList.add('active');
  if (current !== target) window.scrollTo(0, scrollByTab.get(target) ?? 0);
  if (target === 'kb') void loadKb();
  // Follow playback: opening the Transcript tab brings the line being spoken into view.
  if (target === 'transcript') updateTranscriptPlayback(true);
  if (target === 'limits') onLimitsTabShown();
}

export function openSettingsSection(id: string) {
  activateTab('settings');
  const search = document.getElementById('settings-search') as HTMLInputElement | null;
  if (search?.value) {
    search.value = '';
    search.dispatchEvent(new Event('input'));
  }
  const card = document.getElementById(id) as HTMLDetailsElement | null;
  if (!card) return;
  card.open = true;
  card.scrollIntoView({ block: 'start' });
  card.querySelector('summary')?.focus({ preventScroll: true });
  return card;
}

/** U-2: route "Set up AI" to Settings, open the AI engine section and focus it. */
export function openAiEngineSettings() {
  const card = openSettingsSection('ai-config-card');
  if (!card) return;
  const focusTarget =
    card.querySelector<HTMLElement>('.provider-card.active') ??
    card.querySelector<HTMLElement>('.provider-card') ??
    card.querySelector<HTMLElement>('summary');
  focusTarget?.focus({ preventScroll: true });
}

/** U-10 action "open search-index settings": Settings, Search index. */
export function openSearchIndexSettings() {
  const card = openSettingsSection('rag-settings-card');
  if (!card) return;
  const focusTarget =
    card.querySelector<HTMLElement>('#set-rag-url') ?? card.querySelector<HTMLElement>('summary');
  focusTarget?.focus({ preventScroll: true });
}

export function bindTabNavigation() {
  // Tabs (WAI-ARIA tablist: click, Left/Right/Home/End with automatic activation)
  document.querySelectorAll<HTMLElement>('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      if (target) activateTab(target);
    });
  });
  document.querySelector('.tabs')?.addEventListener('keydown', (e) => {
    const ev = e as KeyboardEvent;
    const current = (ev.target as HTMLElement | null)?.dataset?.tab;
    if (!current) return;
    const idx = TAB_ORDER.indexOf(current as (typeof TAB_ORDER)[number]);
    const next = nextTabIndex(idx, TAB_ORDER.length, ev.key);
    if (next === null) return;
    ev.preventDefault();
    activateTab(TAB_ORDER[next]!, { focus: true });
  });
}
