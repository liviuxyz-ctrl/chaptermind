/** In-panel, keyboard-accessible confirmation dialog (U-3, S-3). */
import { confirmDialogKeyAction, nextTrapIndex } from '../ui-logic';

/** Marks every other child of <body> inert while `keep` is open. Returns the undo. */
function setBackgroundInert(keep: HTMLElement): () => void {
  const changed: HTMLElement[] = [];
  for (const el of Array.from(document.body.children) as HTMLElement[]) {
    if (el === keep || el.inert) continue;
    el.inert = true;
    changed.push(el);
  }
  return () => {
    for (const el of changed) el.inert = false;
  };
}

/**
 * In-panel, keyboard-accessible confirmation (U-3). Resolves true only when the
 * confirm button is activated. Esc / Cancel / backdrop click resolve false. Focus
 * starts on Cancel (the safe choice), is trapped inside, and returns to the opener.
 */
export function confirmAction(opts: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  return confirmDialog(opts).then((r) => r.confirmed);
}

/**
 * confirmAction plus an optional bullet list (`details`) and an opt-in checkbox whose state
 * is returned as `checked` (S-3: "also apply secrets"). The checkbox starts unticked.
 */
export function confirmDialog(opts: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  details?: string[];
  checkbox?: { label: string };
  cancelLabel?: string;
}): Promise<{ confirmed: boolean; checked: boolean }> {
  return new Promise((resolve) => {
    const opener = document.activeElement as HTMLElement | null;

    const backdrop = document.createElement('div');
    backdrop.className = 'confirm-backdrop';

    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    // Focusable itself, so a click on the dialog text keeps focus inside instead of on <body>.
    dialog.tabIndex = -1;
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    const titleId = `confirm-title-${Date.now()}`;
    const msgId = `${titleId}-msg`;
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.setAttribute('aria-describedby', msgId);

    const title = document.createElement('p');
    title.className = 'confirm-title';
    title.id = titleId;
    title.textContent = opts.title;

    const message = document.createElement('p');
    message.className = 'confirm-message';
    message.id = msgId;
    message.textContent = opts.message;

    const actions = document.createElement('div');
    actions.className = 'confirm-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-sm';
    cancelBtn.textContent = opts.cancelLabel ?? 'Cancel';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = `btn btn-sm ${opts.danger === false ? 'btn-primary' : 'btn-danger-solid'}`;
    okBtn.textContent = opts.confirmLabel;

    actions.append(cancelBtn, okBtn);
    dialog.append(title, message);

    if (opts.details?.length) {
      const list = document.createElement('ul');
      list.className = 'confirm-details';
      for (const line of opts.details) {
        const li = document.createElement('li');
        li.textContent = line;
        list.appendChild(li);
      }
      dialog.appendChild(list);
    }

    let checkboxEl: HTMLInputElement | null = null;
    if (opts.checkbox) {
      const label = document.createElement('label');
      label.className = 'confirm-check';
      checkboxEl = document.createElement('input');
      checkboxEl.type = 'checkbox';
      const span = document.createElement('span');
      span.textContent = opts.checkbox.label;
      label.append(checkboxEl, span);
      dialog.appendChild(label);
    }

    dialog.appendChild(actions);
    backdrop.appendChild(dialog);

    let settled = false;
    let restoreBackground: () => void = () => {};
    const close = (result: boolean) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeydown, true);
      backdrop.remove();
      restoreBackground();
      if (opener && document.contains(opener)) opener.focus();
      resolve({ confirmed: result, checked: result && Boolean(checkboxEl?.checked) });
    };

    // Handled at document level while open, so keys still work when focus is not on a button
    // (e.g. after clicking the dialog text).
    const onKeydown = (e: KeyboardEvent) => {
      const action = confirmDialogKeyAction(e.key, e.shiftKey);
      if (action === 'none') return;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'cancel') {
        close(false);
        return;
      }
      // Keep focus cycling inside the dialog (checkbox, Cancel, confirm).
      const order: HTMLElement[] = [...(checkboxEl ? [checkboxEl] : []), cancelBtn, okBtn];
      order[nextTrapIndex(order.indexOf(document.activeElement as HTMLElement), order.length, action)]!.focus();
    };

    cancelBtn.addEventListener('click', () => close(false));
    okBtn.addEventListener('click', () => close(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    document.addEventListener('keydown', onKeydown, true);

    document.body.appendChild(backdrop);
    // The rest of the panel is inert while the dialog is open (no focus, no clicks, hidden from
    // assistive tech); restored on close.
    restoreBackground = setBackgroundInert(backdrop);
    cancelBtn.focus();
  });
}
