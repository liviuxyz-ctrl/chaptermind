/**
 * Snap frame (preview) recovery: what to do when the frame cannot be read from the <video>
 * directly (a canvas the browser refuses to read, or a protected video that draws black).
 *
 * Two other ways in, both ending in the same FRAME_ARTIFACT_CREATE path:
 *   - a screenshot of the visible tab (chrome.tabs.captureVisibleTab) cropped to the player;
 *   - an image the user pastes, drops or picks in the side panel.
 *
 * Pure helpers only (no DOM, no chrome.*), unit-tested in tests/frame-recovery.test.ts.
 */
import {
  FRAME_MAX_IMAGE_BYTES,
  FRAME_MAX_WIDTH,
  FRAME_WEBP_QUALITY,
  capFrameSize,
  frameCaptureError,
  frameCaptureSuccess,
  type FrameCaptureErrorCode,
  type FrameCaptureResult,
} from './frame-artifact';

/** Reply of FRAME_ARTIFACT_CREATE / FRAME_SCREENSHOT_CREATE as the panel reads it. */
export type FrameSnapReply =
  | { ok: true; artifact: import('./frame-artifact').FrameArtifact; entry: import('./types').KnowledgeEntry }
  | { ok: false; code?: string; error?: string };

// ---- Failure -> next action ---------------------------------------------------------------------

/** What the Snap failure card offers. `screenshot` and `paste` are the two alternatives. */
export type FrameRecoveryAction = 'retry' | 'screenshot' | 'paste';

/**
 * The buttons shown for each failure, most useful first. `not-ready` and friends retry the same
 * capture; a blocked or black frame offers the two alternatives; a screenshot that is black too
 * (DRM) leaves only pasting the user's own screenshot.
 */
export function frameRecoveryActions(code: FrameCaptureErrorCode): FrameRecoveryAction[] {
  switch (code) {
    case 'no-video':
    case 'not-ready':
      return ['retry'];
    case 'tainted':
    case 'blank':
      return ['screenshot', 'paste'];
    case 'encode-failed':
      return ['retry', 'paste'];
    case 'tab-hidden':
    case 'off-screen':
      return ['screenshot', 'paste'];
    case 'too-large':
    case 'needs-permission':
    case 'screenshot-blank':
    case 'no-image':
    case 'unreadable-image':
      return ['paste'];
  }
}

// ---- Screenshot crop ----------------------------------------------------------------------------

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the content script reports about the playing <video> (CSS pixels unless noted). */
export interface VideoGeometry {
  videoId: string;
  timeSec: number;
  /** video.getBoundingClientRect(). */
  rect: Rect;
  /** window.innerWidth / innerHeight. */
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  /** Intrinsic size of the picture (for letterboxing inside the element). */
  videoWidth: number;
  videoHeight: number;
  /** Something outside the player sits on top of the middle of the video. */
  covered: boolean;
}

export type VideoGeometryResult =
  | { ok: true; geometry: VideoGeometry; meta?: import('./types').VideoMetadata }
  | { ok: false; code: FrameCaptureErrorCode; error: string };

/** Less than this share of the picture on screen is reported as `off-screen`. */
export const MIN_VISIBLE_FRACTION = 0.6;
/** A crop smaller than this (device pixels) is not worth reading. */
export const MIN_CROP_PX = 16;

const finitePositive = (n: number) => Number.isFinite(n) && n > 0;

/**
 * The part of the element the picture actually fills (`object-fit: contain`): YouTube letterboxes
 * a 4:3 video inside a 16:9 element. Without an intrinsic size the element box is used.
 */
export function videoContentBox(rect: Rect, videoWidth: number, videoHeight: number): Rect {
  if (!finitePositive(rect.width) || !finitePositive(rect.height)) return { ...rect, width: 0, height: 0 };
  if (!finitePositive(videoWidth) || !finitePositive(videoHeight)) return { ...rect };
  const scale = Math.min(rect.width / videoWidth, rect.height / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { x: rect.x + (rect.width - width) / 2, y: rect.y + (rect.height - height) / 2, width, height };
}

export type ScreenshotCrop =
  | { ok: true; crop: Rect; visibleFraction: number }
  | { ok: false; code: 'no-video' | 'off-screen' };

/**
 * Where the picture is in a captureVisibleTab image, in that image's pixels. The scale comes from
 * the image itself (image width / viewport width), which already includes devicePixelRatio and page
 * zoom; devicePixelRatio is the fallback when the image size is unknown. The visible part is
 * clipped to the viewport and the image; less than MIN_VISIBLE_FRACTION on screen, or a cover on
 * top, is `off-screen`.
 */
export function screenshotCropRect(g: VideoGeometry, imageWidth: number, imageHeight: number): ScreenshotCrop {
  const box = videoContentBox(g.rect, g.videoWidth, g.videoHeight);
  if (!finitePositive(box.width) || !finitePositive(box.height)) return { ok: false, code: 'no-video' };
  if (!finitePositive(imageWidth) || !finitePositive(imageHeight)) return { ok: false, code: 'no-video' };
  const viewW = finitePositive(g.viewportWidth) ? g.viewportWidth : imageWidth;
  const viewH = finitePositive(g.viewportHeight) ? g.viewportHeight : imageHeight;
  const scale = finitePositive(g.viewportWidth)
    ? imageWidth / g.viewportWidth
    : finitePositive(g.devicePixelRatio)
      ? g.devicePixelRatio
      : 1;

  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(viewW, box.x + box.width);
  const bottom = Math.min(viewH, box.y + box.height);
  const visibleArea = Math.max(0, right - left) * Math.max(0, bottom - top);
  const visibleFraction = visibleArea / (box.width * box.height);
  if (g.covered || visibleFraction < MIN_VISIBLE_FRACTION) return { ok: false, code: 'off-screen' };

  const x = Math.max(0, Math.floor(left * scale));
  const y = Math.max(0, Math.floor(top * scale));
  const x2 = Math.min(imageWidth, Math.ceil(right * scale));
  const y2 = Math.min(imageHeight, Math.ceil(bottom * scale));
  const crop = { x, y, width: x2 - x, height: y2 - y };
  if (crop.width < MIN_CROP_PX || crop.height < MIN_CROP_PX) return { ok: false, code: 'off-screen' };
  return { ok: true, crop, visibleFraction: Math.round(visibleFraction * 1000) / 1000 };
}

// ---- Blank detection ----------------------------------------------------------------------------

/**
 * True when every sampled pixel of `rect` inside an RGBA buffer `imageWidth` wide is (nearly)
 * black. Samples every `step`-th pixel in both directions; the whole image when `rect` is omitted.
 * Same threshold as isBlankFrameSample (what a protected video looks like).
 */
export function isBlankRegion(
  rgba: ArrayLike<number>,
  imageWidth: number,
  rect?: Rect,
  opts: { threshold?: number; step?: number } = {}
): boolean {
  const threshold = opts.threshold ?? 10;
  const step = Math.max(1, Math.floor(opts.step ?? 1));
  if (!finitePositive(imageWidth)) return true;
  const imageHeight = Math.floor(rgba.length / 4 / imageWidth);
  const r = rect ?? { x: 0, y: 0, width: imageWidth, height: imageHeight };
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(imageWidth, Math.floor(r.x + r.width));
  const y1 = Math.min(imageHeight, Math.floor(r.y + r.height));
  if (x1 <= x0 || y1 <= y0) return true;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * imageWidth + x) * 4;
      if ((rgba[i] ?? 0) > threshold || (rgba[i + 1] ?? 0) > threshold || (rgba[i + 2] ?? 0) > threshold) {
        return false;
      }
    }
  }
  return true;
}

// ---- Encoding -----------------------------------------------------------------------------------

/** Tried in order until the encoded frame fits FRAME_MAX_IMAGE_BYTES (same first two as the page capture). */
export const FRAME_ENCODE_ATTEMPTS: ReadonlyArray<{ maxWidth: number; quality: number }> = [
  { maxWidth: FRAME_MAX_WIDTH, quality: FRAME_WEBP_QUALITY },
  { maxWidth: 960, quality: 0.6 },
  { maxWidth: 720, quality: 0.5 },
];

/**
 * Encodes a source image of `width` x `height` with `encode(outWidth, outHeight, quality)` (a WebP
 * data URL), shrinking until it fits; every result goes through frameCaptureSuccess, so a bad or
 * oversized image never reaches the Worker.
 */
export async function encodeFrameWithFallback(
  width: number,
  height: number,
  frame: { timeSec: number; videoId: string },
  encode: (outWidth: number, outHeight: number, quality: number) => Promise<string> | string,
  maxBytes = FRAME_MAX_IMAGE_BYTES
): Promise<FrameCaptureResult> {
  let last: FrameCaptureResult = frameCaptureError('encode-failed');
  for (const attempt of FRAME_ENCODE_ATTEMPTS) {
    const size = capFrameSize(width, height, attempt.maxWidth);
    if (!size) return frameCaptureError('no-image');
    let dataUrl: string;
    try {
      dataUrl = await encode(size.width, size.height, attempt.quality);
    } catch {
      return frameCaptureError('encode-failed');
    }
    last = frameCaptureSuccess({ dataUrl, width: size.width, height: size.height, ...frame }, maxBytes);
    if (last.ok || last.code !== 'too-large') return last;
  }
  return last;
}

// ---- Pasted image -------------------------------------------------------------------------------

/** Image types the side panel decodes from a paste, a drop or a file pick. */
export const PASTE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'];
/** Largest pasted file decoded (a 4K PNG screenshot is well under this); it is shrunk before sending. */
export const PASTE_MAX_INPUT_BYTES = 25_000_000;

/** Checks a pasted / dropped file before decoding it. Null when it may be decoded. */
export function checkPastedImage(file: { type?: string; size?: number } | null | undefined): FrameCaptureErrorCode | null {
  if (!file) return 'no-image';
  const type = (file.type ?? '').toLowerCase();
  if (!PASTE_IMAGE_TYPES.includes(type)) return 'unreadable-image';
  const size = file.size ?? 0;
  if (!Number.isFinite(size) || size <= 0) return 'unreadable-image';
  if (size > PASTE_MAX_INPUT_BYTES) return 'too-large';
  return null;
}

/** Picks the first image out of a clipboard / drop item list (`kind: 'file'`, image type). */
export function firstImageItem<T extends { kind: string; type: string }>(items: ArrayLike<T> | null | undefined): T | null {
  if (!items) return null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it && it.kind === 'file' && it.type.toLowerCase().startsWith('image/')) return it;
  }
  return null;
}

/** Errors thrown by chrome.tabs.captureVisibleTab when the extension may not capture the tab. */
export function isCapturePermissionError(message: string): boolean {
  return /activeTab|<all_urls>|permission|Cannot access|not allowed|Missing host/i.test(message);
}
