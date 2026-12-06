/**
 * Chip / Pill (U-23). A pill is a non-interactive status label; a chip is a toggle or filter
 * button. Both use the status tokens ok / warn / danger / info / neutral. A tone never carries
 * meaning on its own: every pill has text (and optionally an icon).
 */
import { icon, type IconName } from '../icons';

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

export interface PillOptions {
  label: string;
  tone?: Tone;
  icon?: IconName;
  title?: string;
  id?: string;
  className?: string;
}

export function pill(o: PillOptions): HTMLSpanElement {
  const el = document.createElement('span');
  setPill(el, o);
  if (o.id) el.id = o.id;
  return el;
}

/** Re-labels an existing pill element in place (keeps its id). */
export function setPill(el: HTMLElement, o: PillOptions) {
  el.className = `pill pill-${o.tone ?? 'neutral'}${o.className ? ` ${o.className}` : ''}`;
  el.textContent = '';
  if (o.icon) el.appendChild(icon(o.icon, 12));
  el.appendChild(document.createTextNode(o.label));
  if (o.title) el.title = o.title;
  else el.removeAttribute('title');
}

export interface ChipOptions {
  label: string;
  pressed?: boolean;
  tone?: Tone;
  icon?: IconName;
  title?: string;
  id?: string;
  className?: string;
  focusKey?: string;
  onClick?: (e: MouseEvent) => void;
}

/** A toggle / filter chip: a real button with aria-pressed. */
export function chip(o: ChipOptions): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `chip${o.tone ? ` chip-${o.tone}` : ''}${o.className ? ` ${o.className}` : ''}`;
  if (o.pressed !== undefined) {
    btn.setAttribute('aria-pressed', String(o.pressed));
    if (o.pressed) btn.classList.add('active');
  }
  if (o.icon) btn.appendChild(icon(o.icon, 13));
  const text = document.createElement('span');
  text.className = 'chip-label';
  text.textContent = o.label;
  btn.appendChild(text);
  if (o.id) btn.id = o.id;
  if (o.title) btn.title = o.title;
  if (o.focusKey) btn.dataset.focusKey = o.focusKey;
  if (o.onClick) btn.addEventListener('click', o.onClick);
  return btn;
}

/** Marks a chip pressed / not pressed. */
export function setChipPressed(btn: HTMLElement, on: boolean) {
  btn.setAttribute('aria-pressed', String(on));
  btn.classList.toggle('active', on);
}

/** A removable token (e.g. a skip topic): label + labelled remove button, as one group. */
export function removableChip(o: {
  label: string;
  removeLabel: string;
  tone?: Tone;
  onRemove: () => void;
  onLabelClick?: () => void;
  labelTitle?: string;
}): HTMLSpanElement {
  const group = document.createElement('span');
  group.className = `token token-${o.tone ?? 'neutral'}`;
  let labelEl: HTMLElement;
  if (o.onLabelClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'token-label token-label-btn';
    b.addEventListener('click', o.onLabelClick);
    labelEl = b;
  } else {
    labelEl = document.createElement('span');
    labelEl.className = 'token-label';
  }
  labelEl.textContent = o.label;
  if (o.labelTitle) labelEl.title = o.labelTitle;
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'token-remove';
  rm.setAttribute('aria-label', o.removeLabel);
  rm.title = o.removeLabel;
  rm.appendChild(icon('close', 12));
  rm.addEventListener('click', o.onRemove);
  group.append(labelEl, rm);
  return group;
}
