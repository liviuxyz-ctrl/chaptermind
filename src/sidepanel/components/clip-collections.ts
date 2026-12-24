/**
 * F5 Clip collections view, mounted on demand in the Library's collections panel
 * (#collections-mount). Plain DOM; saved text is only ever set via textContent. Buttons, menus and
 * inputs use the panel's design-system components; layout lives in
 * src/sidepanel/features-library.css (`.cm-clips*`). The host forwards local storage changes
 * to `handle.update(collections)`; while a rename editor is open the re-render waits
 * until the editor closes, so an update never throws the edit away.
 */
import type { ClipCollection, ClipItemInput } from '../../shared/clip-collections';
import { reviewedClipVersion } from '../../shared/account-clips';
import type { KnowledgeTakeaway, RuntimeMessage } from '../../shared/types';
import { formatTimestampLabel } from '../../shared/youtube-url';
import { S } from '../strings';
import { button, iconButton } from './button';
import { createMenu, type MenuEntry } from './menu';
import { emptyState } from './empty-state';

type Msg = Extract<RuntimeMessage, { type: 'CLIP_COLLECTIONS_GET' | 'CLIP_COLLECTION_SAVE' | 'CLIP_COLLECTION_DELETE' |
  'CLIP_COLLECTION_ITEM_ADD' | 'CLIP_COLLECTION_ITEM_REMOVE' | 'CLIP_COLLECTION_REORDER' | 'CLIP_COLLECTION_EXPORT' }>;

export interface ClipCollectionsDeps {
  sendMessage: (msg: Msg) => Promise<unknown>;
  download: (filename: string, content: string) => void;
  copy?: (text: string) => Promise<void> | void;
  /** e.g. confirmAction from ./confirm-dialog. */
  confirm: (opts: { title: string; message: string; confirmLabel: string; danger?: boolean }) => Promise<boolean>;
  openVideoAt?: (videoId: string, sec: number) => void;
  /** Title lookup for item labels (e.g. from the loaded Library). */
  titleFor?: (videoId: string) => string | undefined;
  /** Called with every collection list the view receives (keeps a host-side cache current). */
  onCollections?: (collections: ClipCollection[]) => void;
}

export interface ClipCollectionsHandle {
  refresh: () => Promise<void>;
  update: (collections: ClipCollection[]) => void;
  /** Add a clip to a collection (for "Add to collection" actions elsewhere in the panel). */
  addItem: (collectionId: string, item: ClipItemInput) => Promise<boolean>;
  /** Focus the "New collection" name field. */
  focusCreate: () => void;
  destroy: () => void;
}

// ---- Pure helpers (tested in tests/library-features-wiring.test.ts) ----------------------

/** Which move buttons are enabled for the item at `index` of `count`. */
export function moveAvailability(index: number, count: number): { up: boolean; down: boolean } {
  return { up: index > 0, down: index >= 0 && index < count - 1 };
}

export function clipItemLabel(item: { videoId: string; startSec: number; endSec?: number }, title?: string): string {
  const range = `${formatTimestampLabel(item.startSec)}${item.endSec !== undefined ? `–${formatTimestampLabel(item.endSec)}` : ''}`;
  return `${title?.trim() || item.videoId} @ ${range}`;
}

/** Longest note kept on a clip (matches CLIP_COLLECTION_LIMITS.noteChars). */
const NOTE_CHARS = 500;

/** The clip a Library key takeaway becomes when it is added to a collection. */
export function clipInputFromTakeaway(videoId: string, tk: KnowledgeTakeaway): ClipItemInput {
  const startSec = Number.isFinite(tk.timestampSec) ? Math.max(0, Math.floor(tk.timestampSec)) : 0;
  const text = (tk.text ?? '').replace(/\s+/g, ' ').trim();
  const out: ClipItemInput = { videoId, startSec, clipId: `takeaway-${startSec}` };
  if (text) out.note = text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS - 1)}…` : text;
  return out;
}

/** True when the collection already holds a clip of this video at this start time. */
export function collectionHasClip(c: ClipCollection, clip: Pick<ClipItemInput, 'videoId' | 'startSec'>): boolean {
  return c.items.some((i) => i.videoId === clip.videoId && i.startSec === clip.startSec);
}

/**
 * Entries for an "Add to collection" menu: one item per collection (a collection that already
 * holds the clip is shown disabled with "Added"), then "New collection…".
 */
export function addToCollectionEntries(
  collections: ClipCollection[],
  clip: Pick<ClipItemInput, 'videoId' | 'startSec'>,
  on: { add: (c: ClipCollection) => void; create: () => void }
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (collections.length > 0) {
    entries.push({ group: S.addToCollection });
    for (const c of collections) {
      const has = collectionHasClip(c, clip);
      entries.push({
        label: c.name,
        icon: has ? 'check' : 'clip',
        hint: has ? S.alreadyInCollection : String(c.items.length),
        disabled: has,
        onSelect: () => on.add(c),
      });
    }
    entries.push({ separator: true });
  }
  entries.push({ label: S.addToCollectionNew, icon: 'plus', onSelect: () => on.create() });
  return entries;
}

/**
 * Defers re-renders while something (an inline editor) holds the view. `request()` renders now
 * or, while held, remembers that a render is due; `release()` lets go and renders if one is due
 * (or always, with `force`).
 */
export function createRenderGate(render: () => void) {
  let held = false;
  let pending = false;
  return {
    request() {
      if (held) pending = true;
      else render();
    },
    hold() {
      held = true;
    },
    release(force = false) {
      held = false;
      const due = pending || force;
      pending = false;
      if (due) render();
    },
    isHeld: () => held,
    isPending: () => pending,
  };
}

/** Keep the exact copy described in the confirmation even if a sync completes while it is open. */
export async function confirmClipDeletion(c: ClipCollection, confirm: ClipCollectionsDeps['confirm']) {
  const expected = await reviewedClipVersion(c);
  const yes = await confirm({
    title: S.collectionDeleteTitle,
    message: S.collectionDeleteBody(c.name, c.items.length),
    confirmLabel: S.collectionDeleteConfirm,
    danger: true,
  });
  return yes ? { type: 'CLIP_COLLECTION_DELETE' as const, id: c.id, expected } : null;
}

// ---- View ---------------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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
  const root = el('div', 'cm-clips');

  const form = el('form', 'inline-add cm-clips__create');
  const nameId = `cm-clips-name-${uid}`;
  const nameLabel = el('label', 'sr-only', S.collectionNew);
  nameLabel.htmlFor = nameId;
  const nameInput = el('input', 'input input-sm cm-clips__input');
  nameInput.id = nameId;
  nameInput.type = 'text';
  nameInput.maxLength = 80;
  nameInput.placeholder = S.collectionNewPlaceholder;
  const createBtn = button({ label: S.collectionCreate, icon: 'plus', variant: 'primary' });
  createBtn.type = 'submit';
  form.append(nameLabel, nameInput, createBtn);

  const status = el('p', 'muted-small cm-clips__status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const list = el('div', 'cm-clips__list');
  root.append(form, status, list);
  container.append(root);

  let collections: ClipCollection[] = [];
  let destroyed = false;
  /** Restore focus after a re-render (keyboard users keep their place when moving items). */
  let focusKey: string | null = null;
  /** Header element per collection id, so a rename editor can replace it. */
  const headers = new Map<string, HTMLElement>();
  const gate = createRenderGate(() => render());

  async function call(msg: Msg, reviewed?: ClipCollection): Promise<Reply | null> {
    try {
      if (reviewed && msg.type !== 'CLIP_COLLECTIONS_GET')
        msg.expected = await reviewedClipVersion(reviewed, msg.type === 'CLIP_COLLECTION_SAVE');
      const r = (await deps.sendMessage(msg)) as Reply | undefined;
      if (!r || r.ok !== true) {
        status.textContent = r?.error || S.somethingWrong;
        return null;
      }
      if (Array.isArray(r.collections)) update(r.collections);
      return r;
    } catch (err) {
      status.textContent = err instanceof Error && err.message ? err.message : S.somethingWrong;
      return null;
    }
  }

  function openRename(c: ClipCollection) {
    // A second rename closes the first one (and shows any update that arrived meanwhile).
    if (gate.isHeld()) gate.release(true);
    const header = headers.get(c.id);
    if (!header) return;
    gate.hold();
    const editor = el('form', 'inline-add cm-clips__rename');
    const inputId = `cm-clips-rename-${uid}-${c.id}`;
    const l = el('label', 'sr-only', S.collectionNameField);
    l.htmlFor = inputId;
    const input = el('input', 'input input-sm cm-clips__input');
    input.id = inputId;
    input.type = 'text';
    input.maxLength = 80;
    input.value = c.name;
    const save = button({ label: S.collectionSave, variant: 'primary' });
    save.type = 'submit';
    const cancel = button({ label: S.cancel, variant: 'ghost' });
    editor.append(l, input, save, cancel);
    header.replaceWith(editor);
    input.focus();
    input.select();
    const close = () => {
      focusKey = `${c.id}:menu`;
      gate.release(true);
    };
    cancel.addEventListener('click', close);
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    });
    editor.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void call({ type: 'CLIP_COLLECTION_SAVE', id: c.id, name: input.value }, c).then((r) => {
        if (!r) {
          input.focus();
          return;
        }
        status.textContent = S.collectionRenamed;
        close();
      });
    });
  }

  async function exportCollection(c: ClipCollection, how: 'download' | 'copy') {
    const r = await call({ type: 'CLIP_COLLECTION_EXPORT', id: c.id }, c);
    if (!r?.markdown) return;
    if (how === 'download') {
      if (r.filename) deps.download(r.filename, r.markdown);
      return;
    }
    try {
      await deps.copy?.(r.markdown);
      status.textContent = S.markdownCopied;
    } catch {
      status.textContent = S.copyFailed;
    }
  }

  async function deleteCollection(c: ClipCollection) {
    const message = await confirmClipDeletion(c, deps.confirm).catch(() => {
      status.textContent = S.somethingWrong;
      return null;
    });
    if (!message) return;
    const r = await call(message);
    if (r) {
      status.textContent = S.collectionDeleted;
      nameInput.focus();
    }
  }

  function render() {
    if (destroyed) return;
    headers.clear();
    list.replaceChildren();
    if (collections.length === 0) {
      list.append(emptyState({ title: S.collectionsEmptyTitle, body: S.collectionsEmptyBody, compact: true }));
    }
    for (const c of collections) {
      const sec = el('section', 'cm-clips__collection');
      const nameId = `cm-clips-title-${uid}-${c.id}`;
      sec.setAttribute('aria-labelledby', nameId);
      sec.dataset.collectionId = c.id;

      const header = el('div', 'cm-clips__header');
      const name = el('h4', 'cm-clips__name', c.name);
      name.id = nameId;
      const count = el('span', 'pill pill-neutral pill-xs cm-clips__count', S.collectionClips(c.items.length));
      const menuItems: MenuEntry[] = [
        { label: S.collectionRename, onSelect: () => openRename(c) },
        ...(deps.copy ? [{ label: S.collectionCopy, icon: 'copy' as const, onSelect: () => void exportCollection(c, 'copy') }] : []),
        { label: S.collectionExport, icon: 'download', onSelect: () => void exportCollection(c, 'download') },
        { separator: true },
        { label: S.collectionDelete, icon: 'trash', danger: true, onSelect: () => void deleteCollection(c) },
      ];
      const menu = createMenu({ label: S.collectionMenu(c.name), focusKey: `${c.id}:menu`, items: menuItems });
      header.append(name, count, menu.wrap);
      headers.set(c.id, header);

      const items = el('ol', 'cm-clips__items');
      if (c.items.length === 0) items.append(el('li', 'muted-small cm-clips__none', S.collectionNoClips));
      c.items.forEach((item, index) => {
        const row = el('li', 'cm-clips__item');
        const title = deps.titleFor?.(item.videoId);
        const label = clipItemLabel(item, title);
        const open = el('button', 'takeaway-link cm-clips__open');
        open.type = 'button';
        open.setAttribute('aria-label', S.clipPlay(label));
        const range = `${formatTimestampLabel(item.startSec)}${item.endSec !== undefined ? `–${formatTimestampLabel(item.endSec)}` : ''}`;
        const text = el('span', 'cm-clips__text');
        text.append(el('span', 'cm-clips__video', title?.trim() || item.videoId));
        if (item.note) text.append(el('span', 'cm-clips__note', item.note));
        open.append(el('span', 'ts-badge', range), text);
        if (deps.openVideoAt) open.addEventListener('click', () => deps.openVideoAt?.(item.videoId, item.startSec));
        else open.disabled = true;

        const ctl = el('div', 'row-actions cm-clips__item-actions');
        const avail = moveAvailability(index, c.items.length);
        const up = iconButton({
          icon: 'chevron-down',
          label: S.clipMoveUp(label),
          className: 'cm-clips__up',
          disabled: !avail.up,
          focusKey: `${c.id}:${item.id}:up`,
        });
        const down = iconButton({
          icon: 'chevron-down',
          label: S.clipMoveDown(label),
          disabled: !avail.down,
          focusKey: `${c.id}:${item.id}:down`,
        });
        const remove = iconButton({ icon: 'close', label: S.clipRemove(label, c.name) });
        up.addEventListener('click', () => {
          focusKey = index - 1 > 0 ? `${c.id}:${item.id}:up` : `${c.id}:${item.id}:down`;
          void call({ type: 'CLIP_COLLECTION_REORDER', collectionId: c.id, itemId: item.id, toIndex: index - 1 }, c);
        });
        down.addEventListener('click', () => {
          focusKey = index + 1 < c.items.length - 1 ? `${c.id}:${item.id}:down` : `${c.id}:${item.id}:up`;
          void call({ type: 'CLIP_COLLECTION_REORDER', collectionId: c.id, itemId: item.id, toIndex: index + 1 }, c);
        });
        remove.addEventListener('click', () => {
          focusKey = `${c.id}:menu`;
          void call({ type: 'CLIP_COLLECTION_ITEM_REMOVE', collectionId: c.id, itemId: item.id }, c).then((r) => {
            if (r) status.textContent = S.clipRemoved;
          });
        });
        ctl.append(up, down, remove);
        row.append(open, ctl);
        items.append(row);
      });

      sec.append(header, items);
      list.append(sec);
    }
    if (focusKey) {
      const key = focusKey;
      focusKey = null;
      const target = Array.from(list.querySelectorAll<HTMLButtonElement>('button[data-focus-key]')).find(
        (b) => b.dataset.focusKey === key && !b.disabled
      );
      target?.focus();
    }
  }

  function update(next: ClipCollection[]) {
    collections = Array.isArray(next) ? next : [];
    deps.onCollections?.(collections);
    gate.request();
  }

  const onSubmit = (ev: Event) => {
    ev.preventDefault();
    const name = nameInput.value;
    if (!name.trim()) {
      nameInput.focus();
      return;
    }
    void call({ type: 'CLIP_COLLECTION_SAVE', name }).then((r) => {
      if (r) {
        nameInput.value = '';
        status.textContent = S.collectionCreated;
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
    addItem: async (collectionId, item) => {
      const current = collections.find(c => c.id === collectionId);
      return !!current && Boolean(await call({ type: 'CLIP_COLLECTION_ITEM_ADD', collectionId, item }, current));
    },
    focusCreate: () => nameInput.focus(),
    destroy: () => {
      destroyed = true;
      form.removeEventListener('submit', onSubmit);
      root.remove();
    },
  };
}
