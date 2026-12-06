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
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-secondary btn-sm';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', close);
  foot.append(cap, closeBtn);
  inner.append(img, foot);
  overlay.append(inner);
  document.body.appendChild(overlay);
  closeBtn.focus();
}
