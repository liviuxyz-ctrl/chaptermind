/**
 * Snap frame (v0.4 Phase 5, preview): the result card on the Now tab and the saved-frames list in
 * an expanded Library card. DOM only; the panel tabs pass the actions in.
 */
import type { FrameArtifact } from '../../shared/frame-artifact';
import { formatTimestamp } from '../../shared/chapters';
import { S } from '../strings';
import { button, iconButton } from './button';
import { pill } from './chip';
import { icon } from '../icons';
import { PASTE_IMAGE_TYPES, firstImageItem } from '../../shared/frame-recovery';
import { getFrameThumb } from '../../shared/frame-thumbs';
import { openPhotoLightbox } from './frame-preview';

export interface FrameCardActions {
  onSeek: (sec: number) => void;
  onCopy: (text: string) => void;
  onClose: () => void;
  returnAction?: { label: string; onReturn: () => void };
}

function scrollBoxIntoView(box: HTMLElement) {
  try {
    box.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  } catch {
    // jsdom / detached elements
  }
}

/** Inline progress card shown immediately while capturing or calling the vision Worker. */
export function renderFramePending(
  box: HTMLElement,
  label: string,
  returnAction?: { label: string; onReturn: () => void }
): void {
  box.textContent = '';
  box.classList.remove('frame-failure');
  box.classList.add('frame-pending');
  const row = document.createElement('div');
  row.className = 'frame-head';
  const dot = document.createElement('span');
  dot.className = 'frame-spinner';
  dot.setAttribute('aria-hidden', 'true');
  const title = document.createElement('span');
  title.className = 'section-title';
  title.textContent = label;
  row.append(dot, title);
  if (returnAction) {
    row.append(
      button({
        label: returnAction.label,
        icon: 'undo',
        size: 'sm',
        variant: 'secondary',
        className: 'frame-return-btn',
        onClick: () => returnAction.onReturn(),
      })
    );
  }
  box.append(row);
  box.classList.remove('hidden');
  scrollBoxIntoView(box);
}

function kindPill(kind: string) {
  return pill({ label: S.frameKind[kind] ?? S.frameKind.other!, tone: 'info', className: 'frame-kind-pill' });
}

function seekLink(sec: number, onSeek: (sec: number) => void, label?: string): HTMLButtonElement {
  const ts = formatTimestamp(sec);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'link-btn ts-badge frame-seek';
  btn.textContent = label ?? ts;
  btn.title = S.jumpTo(ts);
  btn.setAttribute('aria-label', S.jumpTo(ts));
  btn.addEventListener('click', () => onSeek(sec));
  return btn;
}

function textBlock(art: FrameArtifact): HTMLPreElement {
  const pre = document.createElement('pre');
  pre.className = 'frame-text mono';
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', S.frameText);
  pre.textContent = art.text || art.summary;
  return pre;
}

/** Lazily loads the locally stored photo (or fetches from R2/GitHub when photo sync is enabled). */
function mountLocalThumb(container: HTMLElement, art: FrameArtifact, videoId?: string): void {
  const slot = document.createElement('div');
  slot.className = 'frame-thumb-slot hidden';
  container.appendChild(slot);
  const fetchRemote = async (): Promise<string | null> => {
    if (!videoId || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return null;
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'FRAME_PHOTO_FETCH',
        videoId,
        artifactId: art.id,
      })) as { ok?: boolean; dataUrl?: string | null } | undefined;
      return res?.ok && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')
        ? res.dataUrl
        : null;
    } catch {
      return null;
    }
  };
  void getFrameThumb(art.id)
    .then((local) => local ?? fetchRemote())
    .then((dataUrl) => {
      if (!dataUrl || !slot.isConnected) return;
      slot.textContent = '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'frame-thumb-btn';
      const caption = `${S.frameHeading(formatTimestamp(art.timeSec))}${art.summary ? ` — ${art.summary}` : ''}`;
      btn.title = 'Click to enlarge captured frame';
      btn.setAttribute('aria-label', `Enlarge ${caption}`);
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = caption;
      img.className = 'frame-thumb-img';
      btn.appendChild(img);
      btn.addEventListener('click', () => openPhotoLightbox(dataUrl, caption));
      slot.appendChild(btn);
      slot.classList.remove('hidden');
    });
}

/** Fills `box` with the card for a freshly read frame. */
export function renderFrameResult(box: HTMLElement, art: FrameArtifact, actions: FrameCardActions): void {
  box.textContent = '';
  box.classList.remove('frame-pending', 'frame-failure');
  const ts = formatTimestamp(art.timeSec);
  const head = document.createElement('div');
  head.className = 'frame-head';
  const title = document.createElement('span');
  title.className = 'section-title';
  title.textContent = S.frameHeading(ts);
  const btns = document.createElement('div');
  btns.className = 'btn-row';
  if (actions.returnAction) {
    btns.append(
      button({
        label: actions.returnAction.label,
        icon: 'undo',
        size: 'sm',
        variant: 'secondary',
        className: 'frame-return-btn',
        onClick: () => actions.returnAction!.onReturn(),
      })
    );
  }
  btns.append(
    button({ label: S.frameCopy, icon: 'copy', className: 'frame-copy-btn', onClick: () => actions.onCopy(art.text || art.summary) }),
    iconButton({ icon: 'close', label: S.frameClose, className: 'frame-close-btn', onClick: () => actions.onClose() })
  );
  head.append(kindPill(art.kind), title, seekLink(art.timeSec, actions.onSeek), btns);
  box.appendChild(head);
  if (art.summary) {
    const p = document.createElement('p');
    p.className = 'frame-summary';
    p.textContent = art.summary;
    box.appendChild(p);
  }
  mountLocalThumb(box, art);
  box.appendChild(textBlock(art));
  box.classList.remove('hidden');
  scrollBoxIntoView(box);
}

/** The "On screen" list of a Library card: seek link, kind, summary and a remove button per frame. */
export function renderFrameList(
  videoId: string,
  artifacts: FrameArtifact[],
  actions: { onSeek: (sec: number) => void; onRemove: (art: FrameArtifact) => void }
): HTMLElement | null {
  if (artifacts.length === 0) return null;
  const wrap = document.createElement('div');
  wrap.className = 'frame-list';
  const heading = document.createElement('div');
  heading.className = 'field-label';
  heading.textContent = S.framesInLibrary;
  wrap.appendChild(heading);
  artifacts.forEach((art, i) => {
    const ts = formatTimestamp(art.timeSec);
    const row = document.createElement('div');
    row.className = 'frame-row';
    row.dataset.artifactId = art.id;
    const top = document.createElement('div');
    top.className = 'frame-row-top';
    const summary = document.createElement('span');
    summary.className = 'frame-row-summary';
    summary.textContent = art.summary || art.text.split('\n')[0] || '';
    const remove = iconButton({
      icon: 'trash',
      label: S.frameRemove(ts),
      className: 'frame-remove-btn',
      focusKey: `card:${videoId}:frame:${i}:remove`,
      onClick: () => actions.onRemove(art),
    });
    top.append(seekLink(art.timeSec, actions.onSeek), kindPill(art.kind), summary, remove);
    row.append(top);
    mountLocalThumb(row, art, videoId);
    if (art.text) row.appendChild(textBlock(art));
    wrap.appendChild(row);
  });
  return wrap;
}

export interface FrameFailureAction {
  label: string;
  onClick: () => void;
}

/**
 * Snap frame failure card: what happened in one plain paragraph, then the next steps as buttons
 * (Try again, Screenshot the player, Paste image). Focus moves to the first button.
 */
export function renderFrameFailure(
  box: HTMLElement,
  view: { message: string; actions: FrameFailureAction[] },
  onClose: () => void
): void {
  box.textContent = '';
  const head = document.createElement('div');
  head.className = 'frame-head';
  const title = document.createElement('span');
  title.className = 'section-title';
  title.textContent = S.frameCaptureFailed;
  const close = iconButton({ icon: 'close', label: S.frameClose, className: 'frame-close-btn', onClick: () => onClose() });
  const btns = document.createElement('div');
  btns.className = 'btn-row';
  btns.append(close);
  head.append(icon('alert', 15), title, btns);
  const msg = document.createElement('p');
  msg.className = 'frame-failure-text';
  msg.setAttribute('role', 'alert');
  msg.textContent = view.message;
  const actions = document.createElement('div');
  actions.className = 'btn-row frame-failure-actions';
  view.actions.forEach((a, i) => {
    actions.appendChild(
      button({ label: a.label, variant: i === 0 ? 'primary' : 'secondary', className: 'frame-failure-action', onClick: () => a.onClick() })
    );
  });
  box.append(head, msg, actions);
  box.classList.remove('frame-pending');
  box.classList.add('frame-failure');
  box.classList.remove('hidden');
  scrollBoxIntoView(box);
  actions.querySelector<HTMLButtonElement>('button')?.focus();
}

/**
 * Paste zone: a focusable box that takes an image from a paste (Ctrl+V / Cmd+V), a drop or a file
 * pick. The `paste` event carries the clipboard image without any clipboard permission;
 * navigator.clipboard.read() is not used.
 */
export function renderPasteZone(
  box: HTMLElement,
  opts: {
    timeLabel: string;
    modeLabel?: string;
    onFile: (file: File | null) => void;
    onClose: () => void;
  }
): HTMLElement {
  box.textContent = '';
  box.classList.remove('frame-failure');
  const head = document.createElement('div');
  head.className = 'frame-head';
  const title = document.createElement('span');
  title.className = 'section-title';
  title.textContent = opts.modeLabel ?? S.framePasteTitle;
  const btns = document.createElement('div');
  btns.className = 'btn-row';
  btns.append(iconButton({ icon: 'close', label: S.frameClose, className: 'frame-close-btn', onClick: () => opts.onClose() }));
  head.append(icon('paste', 15), title, btns);

  const hint = document.createElement('p');
  hint.className = 'frame-summary';
  hint.textContent = `${S.framePasteHint} ${S.framePasteTime(opts.timeLabel)}`;

  const zone = document.createElement('div');
  zone.className = 'frame-paste-zone';
  zone.id = 'frame-paste-zone';
  zone.tabIndex = 0;
  zone.setAttribute('role', 'group');
  zone.setAttribute('aria-label', S.framePasteZoneLabel);
  zone.textContent = S.framePasteZone;
  zone.addEventListener('paste', (e) => {
    e.preventDefault();
    const item = firstImageItem(e.clipboardData?.items);
    opts.onFile(item ? item.getAsFile() : null);
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    const files = e.dataTransfer?.files;
    opts.onFile(files && files.length > 0 ? files[0]! : null);
  });

  const input = document.createElement('input');
  input.type = 'file';
  input.accept = PASTE_IMAGE_TYPES.join(',');
  input.className = 'sr-only';
  input.id = 'frame-paste-file';
  input.tabIndex = -1;
  input.addEventListener('change', () => {
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (file) opts.onFile(file);
  });
  const actions = document.createElement('div');
  actions.className = 'btn-row frame-failure-actions';
  actions.append(button({ label: S.framePasteChoose, icon: 'upload', className: 'frame-paste-choose', onClick: () => input.click() }));

  box.append(head, hint, zone, actions, input);
  box.classList.remove('frame-pending');
  box.classList.remove('hidden');
  scrollBoxIntoView(box);
  zone.focus();
  return zone;
}
