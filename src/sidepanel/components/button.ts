/**
 * Button and IconButton (U-23). One button class family: `.btn` plus a variant
 * (`btn-primary` / `btn-secondary` / `btn-ghost` / `btn-danger`) and a size (`btn-sm` / `btn-md`).
 * Icons come from ../icons; an icon-only button must have an accessible name.
 */
import { icon, type IconName } from '../icons';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonOptions {
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  /** Icon after the label (e.g. a chevron on a menu trigger). */
  trailingIcon?: IconName;
  id?: string;
  title?: string;
  className?: string;
  /** aria-pressed for toggle buttons. */
  pressed?: boolean;
  disabled?: boolean;
  /** Stable key used to restore focus after a re-render (U-19). */
  focusKey?: string;
  onClick?: (e: MouseEvent) => void;
}

export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'sm'): string {
  return `btn btn-${variant} btn-${size}`;
}

function applyCommon(btn: HTMLButtonElement, o: Omit<ButtonOptions, 'label'>) {
  if (o.id) btn.id = o.id;
  if (o.title) btn.title = o.title;
  if (o.className) btn.className += ` ${o.className}`;
  if (o.pressed !== undefined) btn.setAttribute('aria-pressed', String(o.pressed));
  if (o.disabled) btn.disabled = true;
  if (o.focusKey) btn.dataset.focusKey = o.focusKey;
  if (o.onClick) btn.addEventListener('click', o.onClick);
}

/** A text button, optionally with a leading / trailing icon. */
export function button(o: ButtonOptions): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = buttonClass(o.variant, o.size);
  if (o.icon) btn.appendChild(icon(o.icon, o.size === 'md' ? 16 : 14));
  const text = document.createElement('span');
  text.className = 'btn-label';
  text.textContent = o.label;
  btn.appendChild(text);
  if (o.trailingIcon) btn.appendChild(icon(o.trailingIcon, 14));
  applyCommon(btn, o);
  return btn;
}

/** Sets a button's visible label without touching its icons. */
export function setButtonLabel(btn: HTMLElement, label: string) {
  const text = btn.querySelector<HTMLElement>('.btn-label');
  if (text) text.textContent = label;
  else btn.textContent = label;
}

export interface IconButtonOptions extends Omit<ButtonOptions, 'label' | 'icon'> {
  icon: IconName;
  /** Required accessible name (also used as the tooltip unless `title` is given). */
  label: string;
}

/** An icon-only button. `label` becomes aria-label and title, so it is never unnamed (U-6). */
export function iconButton(o: IconButtonOptions): HTMLButtonElement {
  if (!o.label.trim()) throw new Error('iconButton needs a label');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `icon-btn icon-btn-${o.size ?? 'sm'}${o.variant === 'danger' ? ' icon-btn-danger' : ''}`;
  btn.setAttribute('aria-label', o.label);
  btn.appendChild(icon(o.icon, o.size === 'md' ? 18 : 16));
  applyCommon(btn, { ...o, title: o.title ?? o.label });
  return btn;
}
