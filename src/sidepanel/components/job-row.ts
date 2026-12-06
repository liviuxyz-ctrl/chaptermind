/** Inline status row for long-running jobs (U-8 / K11). */
import { formatElapsed } from '../ui-logic';

/** Thrown by runLongJob when the panel stops waiting; the background may still finish. */
export class PanelWaitTimeout extends Error {
  constructor(label: string, ms: number) {
    super(
      `Stopped waiting for ${label} after ${formatElapsed(ms)}. It may still finish in the background; check the Library or Activity Logs.`
    );
    this.name = 'PanelWaitTimeout';
  }
}

/** Panel-side wait limits (ms). The background has its own per-request timeouts. */
export const JOB_WAIT_MS = {
  ai: 5 * 60_000,
  bulk: 20 * 60_000,
} as const;

/**
 * U-8 / K11: one inline status row per running job with a ticking elapsed counter. Disables
 * `trigger` while running and always removes the row on success, error or timeout. A Cancel
 * button appears only when `onCancel` is given; no long-running background message supports
 * cancellation yet, so no caller passes it today.
 */
export async function runLongJob<T>(
  opts: {
    label: string;
    trigger?: HTMLButtonElement | null;
    timeoutMs: number;
    onCancel?: () => void;
  },
  work: () => Promise<T>
): Promise<T> {
  const container = document.getElementById('job-rows');
  const row = document.createElement('div');
  row.className = 'job-row';
  row.setAttribute('role', 'status');
  const spinner = document.createElement('span');
  spinner.className = 'job-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'job-label';
  label.textContent = `${opts.label}…`;
  const elapsed = document.createElement('span');
  elapsed.className = 'job-elapsed mono';
  elapsed.setAttribute('aria-hidden', 'true');
  elapsed.textContent = '0s';
  row.append(spinner, label, elapsed);
  if (opts.onCancel) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost btn-sm';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => opts.onCancel?.());
    row.appendChild(cancel);
  }
  container?.appendChild(row);
  container?.classList.remove('hidden');

  const trigger = opts.trigger ?? null;
  if (trigger) {
    trigger.disabled = true;
    trigger.setAttribute('aria-busy', 'true');
  }
  const started = Date.now();
  const tick = window.setInterval(() => {
    elapsed.textContent = formatElapsed(Date.now() - started);
  }, 1000);
  let timer: number | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new PanelWaitTimeout(opts.label, opts.timeoutMs)),
          opts.timeoutMs
        );
      }),
    ]);
  } finally {
    window.clearInterval(tick);
    if (timer !== undefined) window.clearTimeout(timer);
    row.remove();
    if (container && container.childElementCount === 0) container.classList.add('hidden');
    if (trigger) {
      trigger.disabled = false;
      trigger.removeAttribute('aria-busy');
    }
  }
}
