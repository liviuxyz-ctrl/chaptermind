/** Tab navigation (WAI-ARIA tablist, U-4) and deep links into Settings sections. */
import { nextTabIndex } from '../ui-logic';
import { hideBanner } from './banner';
import { loadKb } from '../tabs/library';

const TAB_ORDER = ['watching', 'transcript', 'kb', 'settings'] as const;

/** Switches tabs, keeping role=tab state (aria-selected + roving tabindex) in sync (U-4). */
function activateTab(target: string, opts: { focus?: boolean } = {}) {
  hideBanner();
  document.querySelectorAll<HTMLElement>('.tab').forEach((b) => {
    const on = b.dataset.tab === target;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && opts.focus) b.focus();
  });
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  document.getElementById(`tab-${target}`)?.classList.add('active');
  if (target === 'kb') void loadKb();
}

/** U-2: route "Set up AI →" to Settings, open the AI Engine section and focus it. */
export function openAiEngineSettings() {
  activateTab('settings');
  const card = document.getElementById('ai-config-card') as HTMLDetailsElement | null;
  if (!card) return;
  card.open = true;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const focusTarget =
    card.querySelector<HTMLElement>('.provider-card.active') ??
    card.querySelector<HTMLElement>('.provider-card') ??
    card.querySelector<HTMLElement>('summary');
  focusTarget?.focus({ preventScroll: true });
}

/** U-10 action "open search-index settings": Settings → Cloudflare Sync & RAG. */
export function openSearchIndexSettings() {
  activateTab('settings');
  const card = document.getElementById('rag-settings-card') as HTMLDetailsElement | null;
  if (!card) return;
  card.open = true;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
