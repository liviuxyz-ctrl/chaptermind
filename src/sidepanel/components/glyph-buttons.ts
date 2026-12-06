/** Keyboard activation and accessible names for glyph-only controls (U-4 / U-6). */
import { isGlyphOnlyLabel } from '../ui-logic';

/**
 * Makes a clickable non-button element keyboard reachable (U-4/U-6): role=button,
 * tabindex=0 and Enter/Space activation. Keys from nested controls are ignored.
 */
export function makeActivatable(el: HTMLElement, label?: string) {
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  if (label) el.setAttribute('aria-label', label);
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.click();
    }
  });
}

/** Gives every glyph-only button (✕ ★ ⏭ 🗑 ↻ …) an accessible name from its title (U-6). */
function labelGlyphButton(btn: HTMLElement) {
  if (btn.hasAttribute('aria-label') || btn.hasAttribute('aria-labelledby')) return;
  if (!isGlyphOnlyLabel(btn.textContent ?? '')) return;
  const title = btn.getAttribute('title')?.trim();
  if (title) btn.setAttribute('aria-label', title);
}

export function observeGlyphButtons(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('button').forEach(labelGlyphButton);
  const obs = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (!(n instanceof HTMLElement)) return;
        if (n.tagName === 'BUTTON') labelGlyphButton(n);
        n.querySelectorAll?.<HTMLElement>('button').forEach(labelGlyphButton);
      });
    }
  });
  obs.observe(root, { childList: true, subtree: true });
}
