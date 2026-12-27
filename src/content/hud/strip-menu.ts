import { menuKeyAction, menuTriggerKeyAction } from '../strip-ui';
import { hudShadow } from './mount';

export type StripMenuKind = 'speed' | 'more' | 'snap';
export let openStripMenu: StripMenuKind | null = null;

export function getStripMenuParts(kind: StripMenuKind): { menu: HTMLElement; trigger: HTMLElement } | null {
  const menu = hudShadow?.querySelector<HTMLElement>(`[data-menu="${kind}"]`);
  const trigger = hudShadow?.querySelector<HTMLElement>(`[data-menu-trigger="${kind}"]`);
  return menu && trigger ? { menu, trigger } : null;
}

export function getStripMenuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
}

/** Opens one strip menu (or closes all with null) without a full re-render. */
export function setStripMenuOpen(kind: StripMenuKind | null, focus: 'first' | 'last' | 'trigger' | null = null) {
  const previous = openStripMenu;
  openStripMenu = kind;
  for (const k of ['speed', 'more', 'snap'] as const) {
    const parts = getStripMenuParts(k);
    if (!parts) continue;
    parts.menu.hidden = k !== kind;
    parts.trigger.setAttribute('aria-expanded', String(k === kind));
  }
  if (focus === 'trigger') {
    if (previous) getStripMenuParts(previous)?.trigger.focus();
  } else if (kind && focus) {
    const parts = getStripMenuParts(kind);
    const items = parts ? getStripMenuItems(parts.menu) : [];
    (focus === 'first' ? items[0] : items[items.length - 1])?.focus();
  }
}

export function createStripButton(cmId: string, text: string, className = 'cm-btn'): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.dataset.cmId = cmId;
  btn.textContent = text;
  return btn;
}

export function createStripMenu(
  kind: StripMenuKind,
  triggerText: string,
  triggerLabel: string,
  build: (menu: HTMLElement) => void
): HTMLElement {
  const anchor = document.createElement('span');
  anchor.className = 'cm-menu-anchor';

  const trigger = createStripButton(kind, triggerText);
  trigger.dataset.menuTrigger = kind;
  trigger.title = triggerLabel;
  trigger.setAttribute('aria-label', triggerLabel);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-controls', `cm-menu-${kind}`);
  trigger.setAttribute('aria-expanded', String(openStripMenu === kind));

  const menu = document.createElement('div');
  menu.id = `cm-menu-${kind}`;
  menu.className = 'cm-menu';
  menu.dataset.menu = kind;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', triggerLabel);
  menu.hidden = openStripMenu !== kind;
  build(menu);

  trigger.addEventListener('click', () => {
    const opening = openStripMenu !== kind;
    setStripMenuOpen(opening ? kind : null, opening ? 'first' : null);
  });
  trigger.addEventListener('keydown', (e) => {
    const where = menuTriggerKeyAction(e.key);
    if (!where) return;
    e.preventDefault();
    e.stopPropagation();
    setStripMenuOpen(kind, where);
  });
  menu.addEventListener('keydown', (e) => {
    const items = getStripMenuItems(menu);
    const idx = items.indexOf(hudShadow?.activeElement as HTMLElement);
    const res = menuKeyAction(e.key, idx, items.length);
    if (res.kind === 'none') return;
    // Keep YouTube's own shortcuts (arrows = volume, Esc = exit player modes) out of the menu.
    e.stopPropagation();
    if (res.kind === 'focus') {
      e.preventDefault();
      items[res.index]?.focus();
    } else {
      if (res.preventDefault) e.preventDefault();
      setStripMenuOpen(null, 'trigger');
    }
  });

  anchor.append(trigger, menu);
  return anchor;
}

export function addStripMenuItem(
  menu: HTMLElement,
  cmId: string,
  label: string,
  role: 'menuitem' | 'menuitemcheckbox' | 'menuitemradio',
  checked: boolean | null,
  onSelect: () => void,
  onClose: () => void = () => setStripMenuOpen(null, 'trigger')
) {
  const item = createStripButton(cmId, label, 'cm-menu-item');
  item.setAttribute('role', role);
  item.tabIndex = -1;
  if (checked !== null) item.setAttribute('aria-checked', String(checked));
  item.addEventListener('click', (e) => {
    e.stopPropagation();
    onClose();
    onSelect();
  });
  menu.appendChild(item);
}
