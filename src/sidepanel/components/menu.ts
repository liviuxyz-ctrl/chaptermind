/**
 * Menu: one popover implementation for every "More", "Sync", "Organize", "Filter", per-card and
 * per-row menu in the panel (WAI-ARIA menu button pattern).
 *
 * - Trigger: aria-haspopup="menu", aria-expanded, aria-controls. Click, Enter, Space or ArrowDown
 *   opens and focuses the first item; ArrowUp opens on the last.
 * - Menu: role="menu", items role="menuitem" / "menuitemcheckbox" / "menuitemradio". Up / Down
 *   wrap, Home / End, first-letter type-ahead, Esc closes and returns focus to the trigger, Tab
 *   closes, a pointer down outside closes. Only one menu is open at a time.
 * - Selecting an item closes the menu and returns focus to the trigger unless the item's own
 *   handler moved focus somewhere else (e.g. into a revealed text box).
 *
 * Static menus are written in sidepanel.html and wired with bindMenu(); dynamic ones are built
 * with createMenu().
 */
import { icon, type IconName } from '../icons';
import { menuKeyTarget, typeaheadIndex } from '../ui-logic';
import { buttonClass, type ButtonVariant } from './button';

export interface MenuItemSpec {
  label: string;
  onSelect: () => void;
  icon?: IconName;
  kind?: 'item' | 'checkbox' | 'radio';
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  id?: string;
  className?: string;
  /** Secondary text shown at the end of the row (e.g. a count or shortcut). */
  hint?: string;
  title?: string;
}
export type MenuEntry = MenuItemSpec | { separator: true } | { group: string };

export interface MenuController {
  open(focus?: 'first' | 'last' | 'none'): void;
  close(restoreFocus?: boolean): void;
  isOpen(): boolean;
  trigger: HTMLButtonElement;
  menu: HTMLElement;
}

let openMenu: MenuController | null = null;
let globalListeners = false;
let menuSeq = 0;

function items(menu: HTMLElement): HTMLElement[] {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')
  ).filter((el) => !el.hidden && !el.classList.contains('hidden') && !(el as HTMLButtonElement).disabled);
}

function position(ctrl: MenuController) {
  const { trigger, menu } = ctrl;
  const r = trigger.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  menu.style.maxHeight = '';
  const mw = Math.min(menu.offsetWidth || 220, vw - 16);
  const mh = menu.offsetHeight;
  // Prefer right-aligned under the trigger; flip left / up when there is no room.
  let left = r.right - mw;
  if (left < 8) left = Math.min(r.left, vw - mw - 8);
  left = Math.max(8, left);
  const below = vh - r.bottom - 8;
  const above = r.top - 8;
  let top: number;
  if (mh <= below || below >= above) {
    top = r.bottom + 4;
    if (mh > below) menu.style.maxHeight = `${Math.max(120, below - 4)}px`;
  } else {
    top = Math.max(8, r.top - 4 - Math.min(mh, above));
    if (mh > above) menu.style.maxHeight = `${Math.max(120, above - 4)}px`;
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function ensureGlobalListeners() {
  if (globalListeners) return;
  globalListeners = true;
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!openMenu) return;
      const t = e.target as Node | null;
      if (t && (openMenu.menu.contains(t) || openMenu.trigger.contains(t))) return;
      openMenu.close(false);
    },
    true
  );
  window.addEventListener('resize', () => openMenu?.close(false));
  document.addEventListener(
    'scroll',
    (e) => {
      if (!openMenu) return;
      if (e.target instanceof Node && openMenu.menu.contains(e.target)) return;
      position(openMenu);
    },
    { capture: true, passive: true }
  );
}

/** Wires a trigger button to a role="menu" element. Safe to call once per pair. */
export function bindMenu(
  trigger: HTMLButtonElement,
  menu: HTMLElement,
  opts: { onOpen?: () => void } = {}
): MenuController {
  ensureGlobalListeners();
  if (!menu.id) menu.id = `cm-menu-${++menuSeq}`;
  menu.setAttribute('role', 'menu');
  menu.classList.add('menu');
  menu.hidden = true;
  if (!menu.hasAttribute('aria-label') && !menu.hasAttribute('aria-labelledby')) {
    if (!trigger.id) trigger.id = `${menu.id}-trigger`;
    menu.setAttribute('aria-labelledby', trigger.id);
  }
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', menu.id);
  menu.querySelectorAll<HTMLElement>('[role^="menuitem"]').forEach((el) => (el.tabIndex = -1));

  const ctrl: MenuController = {
    trigger,
    menu,
    isOpen: () => !menu.hidden,
    open(focus = 'first') {
      if (openMenu && openMenu !== ctrl) openMenu.close(false);
      opts.onOpen?.();
      menu.querySelectorAll<HTMLElement>('[role^="menuitem"]').forEach((el) => (el.tabIndex = -1));
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      trigger.classList.add('is-open');
      openMenu = ctrl;
      position(ctrl);
      const list = items(menu);
      const target = focus === 'last' ? list[list.length - 1] : focus === 'first' ? list[0] : undefined;
      target?.focus({ preventScroll: true });
    },
    close(restoreFocus = true) {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.classList.remove('is-open');
      if (openMenu === ctrl) openMenu = null;
      if (restoreFocus) trigger.focus({ preventScroll: true });
    },
  };

  trigger.addEventListener('click', () => {
    if (ctrl.isOpen()) ctrl.close(true);
    else ctrl.open('first');
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      ctrl.open(e.key === 'ArrowUp' ? 'last' : 'first');
    }
  });

  menu.addEventListener('keydown', (e) => {
    const list = items(menu);
    const idx = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ctrl.close(true);
      return;
    }
    if (e.key === 'Tab') {
      ctrl.close(false);
      return;
    }
    const next = menuKeyTarget(idx, list.length, e.key);
    if (next !== null) {
      e.preventDefault();
      list[next]?.focus({ preventScroll: false });
      return;
    }
    if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const hit = typeaheadIndex(
        list.map((el) => el.textContent ?? ''),
        idx,
        e.key
      );
      if (hit !== null) {
        e.preventDefault();
        list[hit]?.focus();
      }
    }
  });

  // Close after an item ran its own click handler (target phase runs before this bubble listener).
  menu.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement | null)?.closest<HTMLElement>('[role^="menuitem"]');
    if (!item || (item as HTMLButtonElement).disabled) return;
    const focusStayedInMenu =
      !document.activeElement || document.activeElement === document.body || menu.contains(document.activeElement);
    ctrl.close(focusStayedInMenu);
  });

  return ctrl;
}

/** Fills a role="menu" element with items (used by createMenu and by dynamic static menus). */
export function renderMenuItems(menu: HTMLElement, entries: MenuEntry[]) {
  menu.textContent = '';
  for (const entry of entries) {
    if ('separator' in entry) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
      continue;
    }
    if ('group' in entry) {
      const g = document.createElement('div');
      g.className = 'menu-group';
      g.setAttribute('role', 'presentation');
      g.textContent = entry.group;
      menu.appendChild(g);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.className = `menu-item${entry.danger ? ' menu-item-danger' : ''}${entry.className ? ` ${entry.className}` : ''}`;
    const kind = entry.kind ?? 'item';
    btn.setAttribute('role', kind === 'checkbox' ? 'menuitemcheckbox' : kind === 'radio' ? 'menuitemradio' : 'menuitem');
    if (kind !== 'item') {
      btn.setAttribute('aria-checked', String(Boolean(entry.checked)));
      const mark = document.createElement('span');
      mark.className = 'menu-check';
      if (entry.checked) mark.appendChild(icon('check', 14));
      btn.appendChild(mark);
    } else if (entry.icon) {
      btn.appendChild(icon(entry.icon, 15));
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'menu-check';
      btn.appendChild(spacer);
    }
    const label = document.createElement('span');
    label.className = 'menu-label';
    label.textContent = entry.label;
    btn.appendChild(label);
    if (entry.hint) {
      const hint = document.createElement('span');
      hint.className = 'menu-hint';
      hint.textContent = entry.hint;
      btn.appendChild(hint);
    }
    if (entry.id) btn.id = entry.id;
    if (entry.title) btn.title = entry.title;
    if (entry.disabled) btn.disabled = true;
    btn.addEventListener('click', () => entry.onSelect());
    menu.appendChild(btn);
  }
}

export interface CreateMenuOptions {
  /** Accessible name of the trigger (also its tooltip when icon-only). */
  label: string;
  /** Visible trigger text; omit for an icon-only "more" button. */
  text?: string;
  icon?: IconName;
  variant?: ButtonVariant;
  className?: string;
  focusKey?: string;
  /** Entries, or a builder called each time the menu opens. */
  items: MenuEntry[] | (() => MenuEntry[]);
}

/** Builds a trigger + menu pair. Append `wrap` where the trigger should appear. */
export function createMenu(o: CreateMenuOptions): MenuController & { wrap: HTMLElement } {
  const wrap = document.createElement('span');
  wrap.className = 'menu-wrap';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  if (o.text) {
    trigger.className = `${buttonClass(o.variant ?? 'ghost', 'sm')} menu-trigger`;
    if (o.icon) trigger.appendChild(icon(o.icon, 14));
    const t = document.createElement('span');
    t.className = 'btn-label';
    t.textContent = o.text;
    trigger.append(t, icon('chevron-down', 14));
    if (o.label !== o.text) trigger.setAttribute('aria-label', o.label);
  } else {
    trigger.className = 'icon-btn icon-btn-sm menu-trigger';
    trigger.setAttribute('aria-label', o.label);
    trigger.title = o.label;
    trigger.appendChild(icon(o.icon ?? 'more', 16));
  }
  if (o.className) trigger.className += ` ${o.className}`;
  if (o.focusKey) trigger.dataset.focusKey = o.focusKey;
  const menu = document.createElement('div');
  const build = () => renderMenuItems(menu, typeof o.items === 'function' ? o.items() : o.items);
  build();
  wrap.append(trigger, menu);
  const ctrl = bindMenu(trigger, menu, { onOpen: typeof o.items === 'function' ? build : undefined });
  return Object.assign(ctrl, { wrap });
}

/** Marks a menuitemcheckbox / menuitemradio checked or not (static menus). */
export function setMenuItemChecked(el: HTMLElement | null, on: boolean) {
  if (!el) return;
  el.setAttribute('aria-checked', String(on));
  const mark = el.querySelector('.menu-check');
  if (mark) {
    mark.textContent = '';
    if (on) mark.appendChild(icon('check', 14));
  }
}

/** Closes whatever menu is open (e.g. before a tab switch). */
export function closeOpenMenu() {
  openMenu?.close(false);
}
