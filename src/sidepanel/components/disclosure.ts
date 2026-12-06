/**
 * Disclosure / Section. A disclosure is a button (aria-expanded + aria-controls) that shows or
 * hides a region. Esc inside the region closes it and returns focus to the button. Settings
 * sections are native <details> whose <summary> holds only text (no nested controls, U-20).
 */
import { icon } from '../icons';

export interface DisclosureController {
  open(focusInside?: boolean): void;
  close(restoreFocus?: boolean): void;
  toggle(): void;
  isOpen(): boolean;
}

/** Wires an existing trigger to an existing region. */
export function bindDisclosure(
  trigger: HTMLElement,
  region: HTMLElement,
  opts: { escCloses?: boolean; onToggle?: (open: boolean) => void; focusOnOpen?: string } = {}
): DisclosureController {
  if (!region.id) region.id = `cm-region-${Math.random().toString(36).slice(2, 8)}`;
  trigger.setAttribute('aria-controls', region.id);
  const isOpen = () => !region.classList.contains('hidden') && !region.hidden;
  trigger.setAttribute('aria-expanded', String(isOpen()));

  const ctrl: DisclosureController = {
    isOpen,
    open(focusInside = false) {
      region.hidden = false;
      region.classList.remove('hidden');
      trigger.setAttribute('aria-expanded', 'true');
      trigger.classList.add('is-open');
      opts.onToggle?.(true);
      if (focusInside) {
        const target =
          (opts.focusOnOpen ? region.querySelector<HTMLElement>(opts.focusOnOpen) : null) ??
          region.querySelector<HTMLElement>('input, textarea, select, button, [tabindex="0"]');
        target?.focus();
      }
    },
    close(restoreFocus = false) {
      region.classList.add('hidden');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.classList.remove('is-open');
      opts.onToggle?.(false);
      if (restoreFocus) trigger.focus();
    },
    toggle() {
      if (isOpen()) ctrl.close();
      else ctrl.open(true);
    },
  };

  trigger.addEventListener('click', () => ctrl.toggle());
  if (opts.escCloses !== false) {
    region.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !isOpen()) return;
      // A menu inside the region handles its own Esc first (it stops propagation).
      e.preventDefault();
      ctrl.close(true);
    });
  }
  return ctrl;
}

/**
 * A collapsible section built in code: a full-width header button (label + optional count) and
 * a body. Returns the parts so callers can fill the body.
 */
export function createDisclosure(o: {
  label: string;
  count?: string;
  open?: boolean;
  id?: string;
  className?: string;
}): { root: HTMLElement; trigger: HTMLButtonElement; body: HTMLElement; ctrl: DisclosureController } {
  const root = document.createElement('section');
  root.className = `disclosure${o.className ? ` ${o.className}` : ''}`;
  if (o.id) root.id = o.id;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'disclosure-trigger';
  trigger.appendChild(icon('chevron-right', 14));
  const label = document.createElement('span');
  label.className = 'disclosure-label';
  label.textContent = o.label;
  trigger.appendChild(label);
  if (o.count) {
    const c = document.createElement('span');
    c.className = 'disclosure-count';
    c.textContent = o.count;
    trigger.appendChild(c);
  }
  const body = document.createElement('div');
  body.className = `disclosure-body${o.open ? '' : ' hidden'}`;
  root.append(trigger, body);
  const ctrl = bindDisclosure(trigger, body);
  return { root, trigger, body, ctrl };
}
