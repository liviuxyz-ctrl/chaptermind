/**
 * F5 Clip collections view. Self-contained: not wired into sidepanel.html yet. Plain DOM; saved text
 * is only ever set via textContent. Styles: src/sidepanel/features-library.css (`.cm-clips*`).
 * The host forwards CLIP_COLLECTIONS_UPDATED broadcasts to `handle.update(collections)`.
 */
import type { ClipCollection, ClipItemInput } from '../../shared/clip-collections';
import { formatTimestampLabel } from '../../shared/youtube-url';

type Msg =
  | { type: 'CLIP_COLLECTIONS_GET' }
  | { type: 'CLIP_COLLECTION_SAVE'; id?: string; name: string }
  | { type: 'CLIP_COLLECTION_DELETE'; id: string }
  | { type: 'CLIP_COLLECTION_ITEM_ADD'; collectionId: string; item: ClipItemInput }
  | { type: 'CLIP_COLLECTION_ITEM_REMOVE'; collectionId: string; itemId: string }
  | { type: 'CLIP_COLLECTION_REORDER'; collectionId: string; itemId: string; toIndex: number }
  | { type: 'CLIP_COLLECTION_EXPORT'; id: string };

export interface ClipCollectionsDeps {
  sendMessage: (msg: Msg) => Promise<unknown>;
  download: (filename: string, content: string) => void;
  copy?: (text: string) => Promise<void> | void;
  /** e.g. confirmAction from ./confirm-dialog. */
  confirm: (opts: { title: string; message: string; confirmLabel: string; danger?: boolean }) => Promise<boolean>;
  openVideoAt?: (videoId: string, sec: number) => void;
  /** Title lookup for item labels (e.g. from the loaded Library). */
  titleFor?: (videoId: string) => string | undefined;
}

export interface ClipCollectionsHandle {
  refresh: () => Promise<void>;
  update: (collections: ClipCollection[]) => void;
  /** Add a clip to a collection (for "Add to collection" actions elsewhere in the panel). */
  addItem: (collectionId: string, item: ClipItemInput) => Promise<boolean>;
  destroy: () => void;
}

/** Which move buttons are enabled for the item at `index` of `count`. */
export function moveAvailability(index: number, count: number): { up: boolean; down: boolean } {
  return { up: index > 0, down: index >= 0 && index < count - 1 };
}

export function clipItemLabel(item: { videoId: string; startSec: number; endSec?: number }, title?: string): string {
  const range = `${formatTimestampLabel(item.startSec)}${item.endSec !== undefined ? `–${formatTimestampLabel(item.endSec)}` : ''}`;
  return `${title?.trim() || item.videoId} @ ${range}`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text: string, ariaLabel: string, className = 'cm-clips__btn'): HTMLButtonElement {
  const b = el('button', className, text);
  b.type = 'button';
  b.setAttribute('aria-label', ariaLabel);
  return b;
}

interface Reply {
  ok?: boolean;
  error?: string;
  collections?: ClipCollection[];
  markdown?: string;
  filename?: string;
}

export function mountClipCollections(container: HTMLElement, deps: ClipCollectionsDeps): ClipCollectionsHandle {
  const uid = Math.random().toString(36).slice(2, 8);
  const root = el('section', 'cm-clips');
  root.setAttribute('aria-label', 'Clip collections');

  const form = el('form', 'cm-clips__create');
  const nameId = `cm-clips-name-${uid}`;
  const nameLabel = el('label', 'cm-clips__label', 'New collection');
  nameLabel.htmlFor = nameId;
  const nameInput = el('input', 'cm-clips__input');
  nameInput.id = nameId;
  nameInput.type = 'text';
  nameInput.maxLength = 80;
  nameInput.placeholder = 'e.g. Study list';
  const createBtn = el('button', 'cm-clips__btn cm-clips__btn--primary', 'Create');
  createBtn.type = 'submit';
  form.append(nameLabel, nameInput, createBtn);

  const status = el('p', 'cm-clips__status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const list = el('ul', 'cm-clips__list');
  root.append(form, status, list);
  container.append(root);

  let collections: ClipCollection[] = [];
  let destroyed = false;
  /** Restore focus after a re-render (keyboard users keep their place when moving items). */
  let focusKey: string | null = null;

  async function call(msg: Msg): Promise<Reply | null> {
    try {
      const r = (await deps.sendMessage(msg)) as Reply | undefined;
      if (!r || r.ok !== true) {
        status.textContent = r?.error || 'Something went wrong.';
        return null;
      }
      if (Array.isArray(r.collections)) update(r.collections);
      return r;
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : 'Something went wrong.';
      return null;
    }
  }

  function render() {
    if (destroyed) return;
    list.replaceChildren();
    if (collections.length === 0) {
      list.append(el('li', 'cm-clips__empty', 'No collections yet. Create one, then add clips from the Library.'));
    }
    for (const c of collections) {
      const li = el('li', 'cm-clips__collection');
      const header = el('div', 'cm-clips__header');
      header.append(el('h3', 'cm-clips__name', c.name), el('span', 'cm-clips__count', `${c.items.length} clip${c.items.length === 1 ? '' : 's'}`));

      const actions = el('div', 'cm-clips__actions');
      const renameBtn = button('Rename', `Rename collection ${c.name}`);
      const exportBtn = button('Download .md', `Download collection ${c.name} as Markdown`);
      const copyBtn = deps.copy ? button('Copy Markdown', `Copy collection ${c.name} as Markdown`) : null;
      const deleteBtn = button('Delete', `Delete collection ${c.name}`, 'cm-clips__btn cm-clips__btn--danger');
      actions.append(renameBtn, exportBtn, ...(copyBtn ? [copyBtn] : []), deleteBtn);

      renameBtn.addEventListener('click', () => {
        const editor = el('form', 'cm-clips__rename');
        const inputId = `cm-clips-rename-${uid}-${c.id}`;
        const l = el('label', 'cm-clips__label', 'Name');
        l.htmlFor = inputId;
        const input = el('input', 'cm-clips__input');
        input.id = inputId;
        input.maxLength = 80;
        input.value = c.name;
        const save = el('button', 'cm-clips__btn', 'Save');
        save.type = 'submit';
        const cancel = button('Cancel', 'Cancel rename');
        editor.append(l, input, save, cancel);
        header.replaceWith(editor);
        input.focus();
        cancel.addEventListener('click', () => render());
        editor.addEventListener('submit', (ev) => {
          ev.preventDefault();
          void call({ type: 'CLIP_COLLECTION_SAVE', id: c.id, name: input.value }).then((r) => {
            if (r) status.textContent = 'Collection renamed.';
          });
        });
      });
      exportBtn.addEventListener('click', async () => {
        const r = await call({ type: 'CLIP_COLLECTION_EXPORT', id: c.id });
        if (r?.markdown && r.filename) deps.download(r.filename, r.markdown);
      });
      copyBtn?.addEventListener('click', async () => {
        const r = await call({ type: 'CLIP_COLLECTION_EXPORT', id: c.id });
        if (r?.markdown) {
          try {
            await deps.copy?.(r.markdown);
            status.textContent = 'Markdown copied.';
          } catch {
            status.textContent = 'Could not copy to the clipboard.';
          }
        }
      });
      deleteBtn.addEventListener('click', async () => {
        const yes = await deps.confirm({
          title: 'Delete collection?',
          message: `"${c.name}" and its ${c.items.length} clip reference(s) will be removed. Saved videos stay in the Library.`,
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!yes) return;
        const r = await call({ type: 'CLIP_COLLECTION_DELETE', id: c.id });
        if (r) status.textContent = 'Collection deleted.';
      });

      const items = el('ol', 'cm-clips__items');
      c.items.forEach((item, index) => {
        const row = el('li', 'cm-clips__item');
        const label = clipItemLabel(item, deps.titleFor?.(item.videoId));
        const open = button(label, `Play ${label}`, 'cm-clips__open');
        if (deps.openVideoAt) open.addEventListener('click', () => deps.openVideoAt?.(item.videoId, item.startSec));
        else open.disabled = true;
        row.append(open);
        if (item.note) row.append(el('p', 'cm-clips__note', item.note));
        const ctl = el('div', 'cm-clips__item-actions');
        const avail = moveAvailability(index, c.items.length);
        const up = button('↑', `Move ${label} up`);
        const down = button('↓', `Move ${label} down`);
        const remove = button('Remove', `Remove ${label} from ${c.name}`);
        up.disabled = !avail.up;
        down.disabled = !avail.down;
        up.dataset.focusKey = `${c.id}:${item.id}:up`;
        down.dataset.focusKey = `${c.id}:${item.id}:down`;
        up.addEventListener('click', () => {
          focusKey = index - 1 > 0 ? up.dataset.focusKey! : `${c.id}:${item.id}:down`;
          void call({ type: 'CLIP_COLLECTION_REORDER', collectionId: c.id, itemId: item.id, toIndex: index - 1 });
        });
        down.addEventListener('click', () => {
          focusKey = index + 1 < c.items.length - 1 ? down.dataset.focusKey! : `${c.id}:${item.id}:up`;
          void call({ type: 'CLIP_COLLECTION_REORDER', collectionId: c.id, itemId: item.id, toIndex: index + 1 });
        });
        remove.addEventListener('click', () => {
          void call({ type: 'CLIP_COLLECTION_ITEM_REMOVE', collectionId: c.id, itemId: item.id }).then((r) => {
            if (r) status.textContent = 'Clip removed.';
          });
        });
        ctl.append(up, down, remove);
        row.append(ctl);
        items.append(row);
      });

      li.append(header, actions, items);
      list.append(li);
    }
    if (focusKey) {
      const target = Array.from(list.querySelectorAll<HTMLButtonElement>('button[data-focus-key]')).find(
        (b) => b.dataset.focusKey === focusKey
      );
      target?.focus();
      focusKey = null;
    }
  }

  function update(next: ClipCollection[]) {
    collections = Array.isArray(next) ? next : [];
    render();
  }

  const onSubmit = (ev: Event) => {
    ev.preventDefault();
    const name = nameInput.value;
    void call({ type: 'CLIP_COLLECTION_SAVE', name }).then((r) => {
      if (r) {
        nameInput.value = '';
        status.textContent = 'Collection created.';
      }
    });
  };
  form.addEventListener('submit', onSubmit);

  async function refresh() {
    await call({ type: 'CLIP_COLLECTIONS_GET' });
  }
  render();
  void refresh();

  return {
    refresh,
    update,
    addItem: async (collectionId, item) => Boolean(await call({ type: 'CLIP_COLLECTION_ITEM_ADD', collectionId, item })),
    destroy: () => {
      destroyed = true;
      form.removeEventListener('submit', onSubmit);
      root.remove();
    },
  };
}
