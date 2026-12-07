/**
 * Hover Frame Preview Popup (YouTube storyboard sprite crop — zero seeking!)
 * and full-size Photo Lightbox for saved Snap Frame thumbnails.
 */
import { formatTimestamp } from '../../shared/chapters';
import { getStoryboardFrameAt, parseStoryboardSpec, type StoryboardTrack } from '../../shared/storyboard';

const POPUP_ID = 'cm-frame-preview-popup';
const LIGHTBOX_ID = 'cm-frame-photo-lightbox';
const PREVIEW_W = 240;
const PREVIEW_H = 135;

let cachedSpec = '';
let cachedDuration = 0;
let cachedTrack: StoryboardTrack | null = null;

function resolveTrack(spec: string | undefined, durationSec: number): StoryboardTrack | null {
  if (!spec) return null;
  if (spec === cachedSpec && durationSec === cachedDuration) return cachedTrack;
  cachedSpec = spec;
  cachedDuration = durationSec;
  cachedTrack = parseStoryboardSpec(spec, durationSec);
  return cachedTrack;
}

function getPopup(): HTMLElement {
  let el = document.getElementById(POPUP_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = POPUP_ID;
    el.className = 'frame-preview-popup hidden';
    el.setAttribute('aria-hidden', 'true');
    const img = document.createElement('div');
    img.className = 'frame-preview-sprite';
    const meta = document.createElement('div');
    meta.className = 'frame-preview-meta';
    const ts = document.createElement('span');
    ts.className = 'frame-preview-ts mono';
    const caption = document.createElement('span');
    caption.className = 'frame-preview-caption';
    meta.append(ts, caption);
    el.append(img, meta);
    document.body.appendChild(el);
  }
  return el;
}

export function hideFramePreview(): void {
  const el = document.getElementById(POPUP_ID);
  if (el) el.classList.add('hidden');
}

export function showFramePreview(opts: {
  spec: string | undefined;
  durationSec: number;
  timeSec: number;
  caption?: string;
  anchorRect: DOMRect;
}): void {
  const track = resolveTrack(opts.spec, opts.durationSec);
  if (!track) {
    hideFramePreview();
    return;
  }
  const frame = getStoryboardFrameAt(track, opts.timeSec);
  const popup = getPopup();
  const sprite = popup.querySelector<HTMLElement>('.frame-preview-sprite');
  const tsEl = popup.querySelector<HTMLElement>('.frame-preview-ts');
  const capEl = popup.querySelector<HTMLElement>('.frame-preview-caption');
  if (!sprite || !tsEl || !capEl) return;

  const displayW = PREVIEW_W;
  const displayH = Math.round((frame.height / frame.width) * displayW) || PREVIEW_H;
  sprite.style.width = `${displayW}px`;
  sprite.style.height = `${displayH}px`;
  sprite.style.backgroundImage = `url("${frame.url}")`;
  sprite.style.backgroundSize = `${frame.cols * displayW}px ${frame.rows * displayH}px`;
  sprite.style.backgroundPosition = `-${frame.col * displayW}px -${frame.row * displayH}px`;

  tsEl.textContent = formatTimestamp(opts.timeSec);
  capEl.textContent = opts.caption ?? '';
  capEl.classList.toggle('hidden', !opts.caption);

  popup.classList.remove('hidden');

  const pad = 8;
  const vw = window.innerWidth || 380;
  const vh = window.innerHeight || 700;
  const popW = displayW + 10;
  const popH = displayH + 34;

  const centerX = opts.anchorRect.left + opts.anchorRect.width / 2;
  const left = Math.max(pad, Math.min(vw - popW - pad, Math.round(centerX - popW / 2)));
  const aboveTop = opts.anchorRect.top - popH - 8;
  const belowTop = opts.anchorRect.bottom + 8;
  const top = aboveTop >= pad ? aboveTop : Math.min(vh - popH - pad, Math.max(pad, belowTop));

  popup.style.left = `${left}px`;
  popup.style.top = `${Math.round(top)}px`;
}

/** Attach hover + focus preview popup to any button/card without seeking the video. */
export function bindHoverFramePreview(
  el: HTMLElement,
  getSpec: () => { spec?: string; durationSec: number; timeSec: number; caption?: string }
): void {
  const show = () => {
    const info = getSpec();
    if (!info.spec) return;
    showFramePreview({
      spec: info.spec,
      durationSec: info.durationSec,
      timeSec: info.timeSec,
      caption: info.caption,
      anchorRect: el.getBoundingClientRect(),
    });
  };
  el.addEventListener('mouseenter', show);
  el.addEventListener('mouseleave', hideFramePreview);
  el.addEventListener('focus', show);
  el.addEventListener('blur', hideFramePreview);
}

/** Open a click-to-zoom lightbox for a locally stored Snap Frame photo. */
export function openPhotoLightbox(dataUrl: string, caption: string): void {
  document.getElementById(LIGHTBOX_ID)?.remove();
  const overlay = document.createElement('div');
  overlay.id = LIGHTBOX_ID;
  overlay.className = 'frame-lightbox';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', caption || 'Captured video frame');

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });

  const inner = document.createElement('div');
  inner.className = 'frame-lightbox-inner';
  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = caption || 'Captured video frame';
  img.className = 'frame-lightbox-img';
  const foot = document.createElement('div');
  foot.className = 'frame-lightbox-foot';
  const cap = document.createElement('span');
  cap.textContent = caption;
  const btns = document.createElement('div');
  btns.className = 'btn-row';
  const openTabBtn = document.createElement('button');
  openTabBtn.type = 'button';
  openTabBtn.className = 'btn btn-secondary btn-sm';
  openTabBtn.textContent = 'Open full size';
  openTabBtn.addEventListener('click', () => {
    try {
      const [header, b64] = dataUrl.split(',');
      const mime = header?.match(/data:([^;]+)/)?.[1] || 'image/webp';
      const bin = atob(b64 || '');
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      window.open(url, '_blank', 'noopener');
    } catch {
      window.open(dataUrl, '_blank', 'noopener');
    }
  });
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-secondary btn-sm';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', close);
  btns.append(openTabBtn, closeBtn);
  foot.append(cap, btns);
  inner.append(img, foot);
  overlay.append(inner);
  document.body.appendChild(overlay);
  closeBtn.focus();
}

export interface StoryboardPreviewItem {
  timeSec: number;
  endSec?: number;
  caption: string;
  quote?: string;
}

/**
 * Click-to-enlarge storyboard frame modal (zero seeking!):
 * Shows a large 16:9 frame preview with -5s / +5s stepping, Prev/Next item paging,
 * spoken quote, Jump here, and optional Snap HD + Read.
 */
export function openStoryboardModal(opts: {
  spec: string | undefined;
  durationSec: number;
  items: StoryboardPreviewItem[];
  startIndex?: number;
  onJump: (timeSec: number) => void;
  onSnap?: (startSec: number, endSec: number) => void;
}): void {
  const track = resolveTrack(opts.spec, opts.durationSec);
  if (!track || opts.items.length === 0) return;

  hideFramePreview();
  document.getElementById(LIGHTBOX_ID)?.remove();

  let itemIdx = Math.max(0, Math.min(opts.items.length - 1, opts.startIndex ?? 0));
  let curSec = opts.items[itemIdx]!.timeSec;

  const overlay = document.createElement('div');
  overlay.id = LIGHTBOX_ID;
  overlay.className = 'frame-lightbox';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Frame preview');

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };

  const inner = document.createElement('div');
  inner.className = 'frame-lightbox-inner frame-sb-modal';

  const head = document.createElement('div');
  head.className = 'frame-sb-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'frame-sb-title';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', close);
  head.append(titleEl, closeBtn);

  const stage = document.createElement('div');
  stage.className = 'frame-sb-stage';
  const sprite = document.createElement('div');
  sprite.className = 'frame-sb-sprite';
  stage.appendChild(sprite);

  const quoteEl = document.createElement('p');
  quoteEl.className = 'frame-sb-quote';

  const stepRow = document.createElement('div');
  stepRow.className = 'frame-sb-controls';

  const prevItemBtn = document.createElement('button');
  prevItemBtn.type = 'button';
  prevItemBtn.className = 'btn btn-secondary btn-sm';
  prevItemBtn.textContent = 'Prev';
  const back5Btn = document.createElement('button');
  back5Btn.type = 'button';
  back5Btn.className = 'btn btn-ghost btn-sm mono';
  back5Btn.textContent = '-5s';
  const tsBadge = document.createElement('span');
  tsBadge.className = 'ts-badge mono';
  const fwd5Btn = document.createElement('button');
  fwd5Btn.type = 'button';
  fwd5Btn.className = 'btn btn-ghost btn-sm mono';
  fwd5Btn.textContent = '+5s';
  const nextItemBtn = document.createElement('button');
  nextItemBtn.type = 'button';
  nextItemBtn.className = 'btn btn-secondary btn-sm';
  nextItemBtn.textContent = 'Next';

  if (opts.items.length > 1) {
    stepRow.append(prevItemBtn, back5Btn, tsBadge, fwd5Btn, nextItemBtn);
  } else {
    stepRow.append(back5Btn, tsBadge, fwd5Btn);
  }

  const actionRow = document.createElement('div');
  actionRow.className = 'frame-sb-actions';
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.className = 'btn btn-primary btn-sm';
  jumpBtn.textContent = 'Jump here';
  jumpBtn.addEventListener('click', () => {
    const t = curSec;
    close();
    opts.onJump(t);
  });
  actionRow.append(jumpBtn);

  if (opts.onSnap) {
    const snapBtn = document.createElement('button');
    snapBtn.type = 'button';
    snapBtn.className = 'btn btn-secondary btn-sm';
    snapBtn.textContent = 'Snap HD + Read';
    snapBtn.addEventListener('click', () => {
      const item = opts.items[itemIdx]!;
      const s = curSec;
      const e = Math.max(s + 2, item.endSec ?? s + 8);
      close();
      opts.onSnap!(s, e);
    });
    actionRow.append(snapBtn);
  }

  const renderFrame = () => {
    const item = opts.items[itemIdx]!;
    const frame = getStoryboardFrameAt(track, curSec);
    const maxW = Math.min(560, Math.max(280, (window.innerWidth || 380) - 48));
    const displayH = Math.round((frame.height / frame.width) * maxW) || Math.round((maxW * 9) / 16);
    sprite.style.width = `${maxW}px`;
    sprite.style.height = `${displayH}px`;
    sprite.style.backgroundImage = `url("${frame.url}")`;
    sprite.style.backgroundSize = `${frame.cols * maxW}px ${frame.rows * displayH}px`;
    sprite.style.backgroundPosition = `-${frame.col * maxW}px -${frame.row * displayH}px`;

    const counter = opts.items.length > 1 ? `(${itemIdx + 1}/${opts.items.length}) ` : '';
    titleEl.textContent = `${counter}${item.caption}`;
    tsBadge.textContent = formatTimestamp(curSec);
    if (item.quote) {
      quoteEl.textContent = `“${item.quote}”`;
      quoteEl.classList.remove('hidden');
    } else {
      quoteEl.textContent = '';
      quoteEl.classList.add('hidden');
    }
    prevItemBtn.disabled = itemIdx <= 0;
    nextItemBtn.disabled = itemIdx >= opts.items.length - 1;
  };

  prevItemBtn.addEventListener('click', () => {
    if (itemIdx > 0) {
      itemIdx -= 1;
      curSec = opts.items[itemIdx]!.timeSec;
      renderFrame();
    }
  });
  nextItemBtn.addEventListener('click', () => {
    if (itemIdx < opts.items.length - 1) {
      itemIdx += 1;
      curSec = opts.items[itemIdx]!.timeSec;
      renderFrame();
    }
  });
  back5Btn.addEventListener('click', () => {
    curSec = Math.max(0, curSec - 5);
    renderFrame();
  });
  fwd5Btn.addEventListener('click', () => {
    const cap = opts.durationSec > 0 ? opts.durationSec : curSec + 5;
    curSec = Math.min(cap, curSec + 5);
    renderFrame();
  });

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') {
      curSec = Math.max(0, curSec - 5);
      renderFrame();
    } else if (e.key === 'ArrowRight') {
      const cap = opts.durationSec > 0 ? opts.durationSec : curSec + 5;
      curSec = Math.min(cap, curSec + 5);
      renderFrame();
    }
  };
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });

  inner.append(head, stage, quoteEl, stepRow, actionRow);
  overlay.append(inner);
  document.body.appendChild(overlay);
  renderFrame();
  jumpBtn.focus();
}
