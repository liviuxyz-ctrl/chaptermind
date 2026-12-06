/**
 * Snap frame (preview), screenshot path: when the page cannot read the <video> picture, take a
 * screenshot of the visible tab with chrome.tabs.captureVisibleTab and crop it to the player.
 *
 * Permission: Chrome documents that captureVisibleTab needs `<all_urls>` or `activeTab`
 * (https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab).
 * ChapterMind declares only `activeTab`, which Chrome grants for a tab when the user picks one of
 * the extension's context-menu items on it (or invokes its action / a commands shortcut), until the
 * tab navigates to another site
 * (https://developer.chrome.com/docs/extensions/develop/concepts/activeTab). A side-panel button
 * click is not in that list, so the panel's "Screenshot the player" may be refused; the reply then
 * says `needs-permission` and the panel explains the right-click menu item.
 *
 * Nothing is stored: the screenshot lives only in this function; the cropped frame goes to the
 * same create path as a page capture.
 */
import type { VideoMetadata } from '../../shared/types';
import {
  frameCaptureError,
  type CapturedFrame,
  type FrameCaptureErrorCode,
  type FrameCaptureResult,
} from '../../shared/frame-artifact';
import {
  encodeFrameWithFallback,
  isBlankRegion,
  isCapturePermissionError,
  screenshotCropRect,
  type Rect,
  type VideoGeometry,
  type VideoGeometryResult,
} from '../../shared/frame-recovery';

export type ScreenshotFrameResult =
  | { ok: true; frame: CapturedFrame; meta?: VideoMetadata }
  | { ok: false; code: FrameCaptureErrorCode; capture: { ok: false; code: FrameCaptureErrorCode; error: string } };

export interface ScreenshotDeps {
  getTab: (tabId: number) => Promise<chrome.tabs.Tab | undefined>;
  getGeometry: (tabId: number) => Promise<VideoGeometryResult | undefined>;
  captureVisibleTab: (windowId: number) => Promise<string>;
  cropAndEncode: (screenshotDataUrl: string, geometry: VideoGeometry) => Promise<FrameCaptureResult>;
}

function failed(code: FrameCaptureErrorCode): ScreenshotFrameResult {
  const capture = frameCaptureError(code) as { ok: false; code: FrameCaptureErrorCode; error: string };
  return { ok: false, code, capture };
}

/** Screenshot the tab, crop to the player, reject a black crop, encode WebP. Never throws. */
export async function captureScreenshotFrame(
  tabId: number,
  deps: ScreenshotDeps = defaultScreenshotDeps
): Promise<ScreenshotFrameResult> {
  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await deps.getTab(tabId);
  } catch {
    tab = undefined;
  }
  if (!tab || typeof tab.windowId !== 'number') return failed('no-video');
  if (!tab.active) return failed('tab-hidden');

  let geo: VideoGeometryResult | undefined;
  try {
    geo = await deps.getGeometry(tabId);
  } catch {
    geo = undefined;
  }
  if (!geo) return failed('no-video');
  if (!geo.ok) return failed(geo.code);

  let shot: string;
  try {
    shot = await deps.captureVisibleTab(tab.windowId);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return failed(isCapturePermissionError(text) ? 'needs-permission' : 'encode-failed');
  }
  if (typeof shot !== 'string' || !shot.startsWith('data:image/')) return failed('encode-failed');

  let result: FrameCaptureResult;
  try {
    result = await deps.cropAndEncode(shot, geo.geometry);
  } catch {
    result = frameCaptureError('encode-failed');
  }
  if (!result.ok) return failed(result.code);
  return geo.meta ? { ok: true, frame: result.frame, meta: geo.meta } : { ok: true, frame: result.frame };
}

// ---- Chrome / OffscreenCanvas glue (not reachable from vitest: no OffscreenCanvas in Node) ------

function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',');
  const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? 'image/png';
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(bin)}`;
}

/** Small copy of the crop for the black-frame check. */
const SAMPLE_W = 64;
const SAMPLE_H = 36;

function sampleIsBlank(bitmap: ImageBitmap, crop: Rect): boolean {
  const canvas = new OffscreenCanvas(SAMPLE_W, SAMPLE_H);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(bitmap, crop.x, crop.y, crop.width, crop.height, 0, 0, SAMPLE_W, SAMPLE_H);
  return isBlankRegion(ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data, SAMPLE_W);
}

export async function cropAndEncodeScreenshot(shotDataUrl: string, g: VideoGeometry): Promise<FrameCaptureResult> {
  const bitmap = await createImageBitmap(dataUrlToBlob(shotDataUrl));
  try {
    const c = screenshotCropRect(g, bitmap.width, bitmap.height);
    if (!c.ok) return frameCaptureError(c.code);
    // A protected (DRM) video is black in screenshots too: say so instead of sending black.
    if (sampleIsBlank(bitmap, c.crop)) return frameCaptureError('screenshot-blank');
    return await encodeFrameWithFallback(
      c.crop.width,
      c.crop.height,
      { timeSec: g.timeSec, videoId: g.videoId },
      async (w, h, quality) => {
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no 2d context');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, c.crop.x, c.crop.y, c.crop.width, c.crop.height, 0, 0, w, h);
        return blobToDataUrl(await canvas.convertToBlob({ type: 'image/webp', quality }));
      }
    );
  } finally {
    bitmap.close();
  }
}

export const defaultScreenshotDeps: ScreenshotDeps = {
  getTab: (tabId) => chrome.tabs.get(tabId),
  getGeometry: (tabId) =>
    chrome.tabs.sendMessage(tabId, { type: 'FRAME_VIDEO_GEOMETRY' }) as Promise<VideoGeometryResult | undefined>,
  captureVisibleTab: (windowId) => chrome.tabs.captureVisibleTab(windowId, { format: 'png' }),
  cropAndEncode: cropAndEncodeScreenshot,
};
