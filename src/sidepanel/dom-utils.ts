/** Small DOM helpers (file download, filename and HTML escaping). */


export function downloadTextFile(filename: string, content: string, mime = 'text/plain') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'note';
}

export function escapeHtmlBasic(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * U-19: runs `render` (which may replace the children of `container`) and puts keyboard focus
 * back on the control with the same data-focus-key, if focus was inside the container.
 */
export function preserveFocus(container: HTMLElement | null, render: () => void) {
  const active = document.activeElement as HTMLElement | null;
  const key = container && active && container.contains(active) ? active.dataset.focusKey : undefined;
  render();
  if (!key || !container) return;
  const next = container.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
  if (next && next !== document.activeElement) next.focus({ preventScroll: true });
}
