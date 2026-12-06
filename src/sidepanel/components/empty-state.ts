/** One empty-state block used by every tab (title, one sentence, optional next actions). */
export function emptyState(o: {
  title: string;
  body?: string;
  actions?: HTMLElement[];
  compact?: boolean;
  id?: string;
}): HTMLDivElement {
  const box = document.createElement('div');
  box.className = `empty-state${o.compact ? ' empty-state-compact' : ''}`;
  if (o.id) box.id = o.id;
  const t = document.createElement('p');
  t.className = 'empty-title';
  t.textContent = o.title;
  box.appendChild(t);
  if (o.body) {
    const b = document.createElement('p');
    b.className = 'empty-sub';
    b.textContent = o.body;
    box.appendChild(b);
  }
  if (o.actions?.length) {
    const row = document.createElement('div');
    row.className = 'empty-actions';
    row.append(...o.actions);
    box.appendChild(row);
  }
  return box;
}
