/**
 * Snap frame (preview) recovery: crop math for the tab screenshot, black-crop detection, the
 * shrink-until-it-fits encoder, pasted-image checks, the screenshot orchestration (with fake
 * Chrome calls) and the failure -> next action mapping shown in the panel.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FRAME_CAPTURE_ERROR_CODES,
  FRAME_MAX_IMAGE_BYTES,
  FRAME_MAX_WIDTH,
  frameCaptureError,
  frameCaptureMessage,
  isFrameCaptureErrorCode,
  parseImageDataUrl,
} from '../src/shared/frame-artifact';
import {
  FRAME_ENCODE_ATTEMPTS,
  MIN_VISIBLE_FRACTION,
  PASTE_MAX_INPUT_BYTES,
  checkPastedImage,
  encodeFrameWithFallback,
  firstImageItem,
  frameRecoveryActions,
  isBlankRegion,
  isCapturePermissionError,
  screenshotCropRect,
  videoContentBox,
  type VideoGeometry,
} from '../src/shared/frame-recovery';
import { captureScreenshotFrame, type ScreenshotDeps } from '../src/background/services/frame-screenshot';
import { SNAP_FRAME_MENU_TITLE, syncSnapFrameMenu, CONTEXT_MENU_SNAP_FRAME_ID } from '../src/background/services/context-menus';
import { encodePastedImage } from '../src/sidepanel/frame-image';
import { S } from '../src/sidepanel/strings';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A data URL that passes parseImageDataUrl's WebP magic check, `totalBytes` long. */
function webp(totalBytes = 400): string {
  const bytes = new Uint8Array(totalBytes);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  return `data:image/webp;base64,${toBase64(bytes)}`;
}

function geometry(o: Partial<VideoGeometry> = {}): VideoGeometry {
  return {
    videoId: 'dQw4w9WgXcQ',
    timeSec: 75.2,
    rect: { x: 100, y: 50, width: 640, height: 360 },
    viewportWidth: 1280,
    viewportHeight: 720,
    devicePixelRatio: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    covered: false,
    ...o,
  };
}

describe('screenshot crop rectangle', () => {
  it('maps CSS pixels to image pixels at devicePixelRatio 1 and 2', () => {
    expect(screenshotCropRect(geometry(), 1280, 720)).toEqual({
      ok: true,
      crop: { x: 100, y: 50, width: 640, height: 360 },
      visibleFraction: 1,
    });
    // A 2x screen: the screenshot is twice the viewport in each direction.
    expect(screenshotCropRect(geometry({ devicePixelRatio: 2 }), 2560, 1440)).toMatchObject({
      ok: true,
      crop: { x: 200, y: 100, width: 1280, height: 720 },
    });
    // Fractional ratio (125% scaling): edges round outwards, stay inside the image.
    const r = screenshotCropRect(geometry({ devicePixelRatio: 1.25, rect: { x: 0.4, y: 0.4, width: 640, height: 360 } }), 1600, 900);
    expect(r).toMatchObject({ ok: true, crop: { x: 0, y: 0, width: 801, height: 451 } });
  });

  it('takes the scale from the screenshot size (page zoom), falling back to devicePixelRatio', () => {
    // Page zoom 150% on a 1x screen: the image is still 1280 wide for a 853 CSS px viewport.
    const zoomed = geometry({ viewportWidth: 853.33, viewportHeight: 480, devicePixelRatio: 1.5, rect: { x: 0, y: 0, width: 426.67, height: 240 } });
    const r = screenshotCropRect(zoomed, 1280, 720);
    // 426.67 * 1.5 = 640.0005: the edge rounds outwards by at most one pixel.
    expect(r.ok && r.crop.width).toBeGreaterThanOrEqual(640);
    expect(r.ok && r.crop.width).toBeLessThanOrEqual(641);
    // No viewport size reported: devicePixelRatio is used.
    const noViewport = screenshotCropRect(geometry({ viewportWidth: 0, viewportHeight: 0, devicePixelRatio: 2 }), 2560, 1440);
    expect(noViewport).toMatchObject({ ok: true, crop: { x: 200, y: 100, width: 1280, height: 720 } });
  });

  it('crops a partly off-screen video to the visible part, and refuses when too little is visible', () => {
    // 100 px of 360 scrolled above the top: 72% visible.
    const partly = screenshotCropRect(geometry({ rect: { x: 100, y: -100, width: 640, height: 360 } }), 1280, 720);
    expect(partly).toMatchObject({ ok: true, crop: { x: 100, y: 0, width: 640, height: 260 } });
    expect(partly.ok && partly.visibleFraction).toBeCloseTo(260 / 360, 3);
    // Mostly below the fold.
    const mostlyHidden = screenshotCropRect(geometry({ rect: { x: 100, y: 600, width: 640, height: 360 } }), 1280, 720);
    expect(mostlyHidden).toEqual({ ok: false, code: 'off-screen' });
    expect(MIN_VISIBLE_FRACTION).toBeGreaterThan(0.5);
    // Entirely to the right of the viewport.
    expect(screenshotCropRect(geometry({ rect: { x: 1300, y: 0, width: 640, height: 360 } }), 1280, 720)).toEqual({ ok: false, code: 'off-screen' });
  });

  it('refuses zero-size videos and screenshots, and a covered player', () => {
    expect(screenshotCropRect(geometry({ rect: { x: 0, y: 0, width: 0, height: 360 } }), 1280, 720)).toEqual({ ok: false, code: 'no-video' });
    expect(screenshotCropRect(geometry({ rect: { x: 0, y: 0, width: 640, height: 0 } }), 1280, 720)).toEqual({ ok: false, code: 'no-video' });
    expect(screenshotCropRect(geometry(), 0, 0)).toEqual({ ok: false, code: 'no-video' });
    expect(screenshotCropRect(geometry({ rect: { x: 0, y: 0, width: Number.NaN, height: 360 } }), 1280, 720)).toEqual({ ok: false, code: 'no-video' });
    expect(screenshotCropRect(geometry({ covered: true }), 1280, 720)).toEqual({ ok: false, code: 'off-screen' });
  });

  it('crops away letterbox bars (object-fit: contain)', () => {
    // A 4:3 video in a 16:9 element: pillarboxed, 480 wide, centred.
    expect(videoContentBox({ x: 0, y: 0, width: 640, height: 360 }, 640, 480)).toEqual({ x: 80, y: 0, width: 480, height: 360 });
    // Unknown intrinsic size: the element box.
    expect(videoContentBox({ x: 5, y: 6, width: 640, height: 360 }, 0, 0)).toEqual({ x: 5, y: 6, width: 640, height: 360 });
    const r = screenshotCropRect(geometry({ rect: { x: 0, y: 0, width: 640, height: 360 }, videoWidth: 640, videoHeight: 480 }), 1280, 720);
    expect(r).toMatchObject({ ok: true, crop: { x: 80, y: 0, width: 480, height: 360 } });
  });
});

describe('black crop detection', () => {
  /** A white 40x20 "screenshot" with a black 20x10 "player" at (10, 5). */
  function screenshot(fillPlayer: (x: number, y: number) => number = () => 0) {
    const w = 40;
    const h = 20;
    const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let y = 5; y < 15; y++) {
      for (let x = 10; x < 30; x++) {
        const i = (y * w + x) * 4;
        const v = fillPlayer(x, y);
        rgba[i] = v;
        rgba[i + 1] = v;
        rgba[i + 2] = v;
      }
    }
    return { rgba, w };
  }
  const player = { x: 10, y: 5, width: 20, height: 10 };

  it('a black player inside a bright page is blank; the whole page is not', () => {
    const { rgba, w } = screenshot();
    expect(isBlankRegion(rgba, w, player)).toBe(true);
    expect(isBlankRegion(rgba, w)).toBe(false);
    // One pixel past the player edge sees the white page.
    expect(isBlankRegion(rgba, w, { ...player, width: 21 })).toBe(false);
  });

  it('near-black noise counts as blank; one visible pixel does not', () => {
    expect(isBlankRegion(screenshot(() => 8).rgba, 40, player)).toBe(true);
    const oneLit = screenshot((x, y) => (x === 29 && y === 14 ? 200 : 0));
    expect(isBlankRegion(oneLit.rgba, 40, player)).toBe(false);
    // Sampling every 2nd pixel may skip it; every pixel never does.
    expect(isBlankRegion(oneLit.rgba, 40, player, { step: 1 })).toBe(false);
  });

  it('an empty or out-of-bounds region is blank (nothing to read)', () => {
    const { rgba, w } = screenshot();
    expect(isBlankRegion(rgba, w, { x: 50, y: 50, width: 5, height: 5 })).toBe(true);
    expect(isBlankRegion(rgba, 0)).toBe(true);
  });
});

describe('encodeFrameWithFallback', () => {
  const meta = { timeSec: 12.34, videoId: 'dQw4w9WgXcQ' };

  it('caps the size to FRAME_MAX_WIDTH and returns a validated frame', async () => {
    const calls: Array<[number, number, number]> = [];
    const r = await encodeFrameWithFallback(2560, 1440, meta, (w, h, q) => {
      calls.push([w, h, q]);
      return webp();
    });
    expect(calls).toEqual([[FRAME_MAX_WIDTH, 720, FRAME_ENCODE_ATTEMPTS[0]!.quality]]);
    expect(r).toMatchObject({ ok: true, frame: { width: 1280, height: 720, timeSec: 12.3, videoId: meta.videoId } });
  });

  it('shrinks until the frame fits and reports too-large only after the last attempt', async () => {
    const sizes: number[] = [];
    const fits = await encodeFrameWithFallback(1920, 1080, meta, (w) => {
      sizes.push(w);
      return w > 960 ? webp(FRAME_MAX_IMAGE_BYTES + 10) : webp();
    });
    expect(sizes).toEqual([1280, 960]);
    expect(fits.ok).toBe(true);
    const never = await encodeFrameWithFallback(1920, 1080, meta, () => webp(FRAME_MAX_IMAGE_BYTES + 10));
    expect(never).toMatchObject({ ok: false, code: 'too-large' });
  });

  it('an encoder error or a non-image result never reaches the Worker', async () => {
    expect(await encodeFrameWithFallback(100, 100, meta, () => { throw new Error('boom'); })).toMatchObject({ ok: false, code: 'encode-failed' });
    expect(await encodeFrameWithFallback(100, 100, meta, () => 'data:image/webp;base64,AAAA')).toMatchObject({ ok: false, code: 'encode-failed' });
    expect(await encodeFrameWithFallback(0, 100, meta, () => webp())).toMatchObject({ ok: false, code: 'no-image' });
  });
});

describe('pasted image', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts common image types within the input limit', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'IMAGE/PNG']) {
      expect(checkPastedImage({ type, size: 1000 })).toBeNull();
    }
    expect(checkPastedImage(null)).toBe('no-image');
    expect(checkPastedImage({ type: 'text/plain', size: 10 })).toBe('unreadable-image');
    expect(checkPastedImage({ type: 'image/svg+xml', size: 10 })).toBe('unreadable-image');
    expect(checkPastedImage({ type: 'image/png', size: 0 })).toBe('unreadable-image');
    expect(checkPastedImage({ type: 'image/png', size: PASTE_MAX_INPUT_BYTES + 1 })).toBe('too-large');
  });

  it('picks the first image file from clipboard items and ignores text', () => {
    const items = [
      { kind: 'string', type: 'text/plain' },
      { kind: 'file', type: 'application/pdf' },
      { kind: 'file', type: 'image/png', id: 'png' },
      { kind: 'file', type: 'image/jpeg' },
    ];
    expect(firstImageItem(items)).toMatchObject({ id: 'png' });
    expect(firstImageItem([{ kind: 'string', type: 'text/html' }])).toBeNull();
    expect(firstImageItem(null)).toBeNull();
  });

  it('downsizes to FRAME_MAX_WIDTH, encodes WebP, validates with parseImageDataUrl, keeps video id and time', async () => {
    const closed: number[] = [];
    vi.stubGlobal('createImageBitmap', async () => ({ width: 2560, height: 1600, close: () => closed.push(1) }));
    const canvases: Array<{ width: number; height: number; type?: string; quality?: number }> = [];
    const doc = {
      createElement: () => {
        const c = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: () => {}, imageSmoothingQuality: 'low' }),
          toDataURL: (type: string, quality: number) => {
            canvases.push({ width: c.width, height: c.height, type, quality });
            return webp();
          },
        };
        return c;
      },
    } as unknown as Document;
    const file = new Blob([new Uint8Array(100)], { type: 'image/png' });
    const r = await encodePastedImage(file, { timeSec: 75.24, videoId: 'dQw4w9WgXcQ' }, doc);
    expect(r).toMatchObject({ ok: true, frame: { width: 1280, height: 800, timeSec: 75.2, videoId: 'dQw4w9WgXcQ' } });
    expect(canvases).toEqual([{ width: 1280, height: 800, type: 'image/webp', quality: FRAME_ENCODE_ATTEMPTS[0]!.quality }]);
    expect(r.ok && parseImageDataUrl(r.frame.dataUrl).ok).toBe(true);
    expect(closed).toEqual([1]);
  });

  it('refuses before decoding: nothing pasted, not an image, undecodable bytes', async () => {
    const decode = vi.fn(async () => {
      throw new Error('bad image');
    });
    vi.stubGlobal('createImageBitmap', decode);
    expect(await encodePastedImage(null, { timeSec: 1, videoId: 'dQw4w9WgXcQ' })).toMatchObject({ ok: false, code: 'no-image' });
    expect(await encodePastedImage(new Blob(['hi'], { type: 'text/plain' }), { timeSec: 1, videoId: 'dQw4w9WgXcQ' })).toMatchObject({ ok: false, code: 'unreadable-image' });
    expect(decode).not.toHaveBeenCalled();
    expect(await encodePastedImage(new Blob(['xx'], { type: 'image/png' }), { timeSec: 1, videoId: 'dQw4w9WgXcQ' })).toMatchObject({ ok: false, code: 'unreadable-image' });
  });
});

describe('captureScreenshotFrame (fake Chrome calls)', () => {
  function deps(o: Partial<ScreenshotDeps> = {}): ScreenshotDeps & { captured: number[] } {
    const captured: number[] = [];
    return {
      captured,
      getTab: async () => ({ id: 7, windowId: 3, active: true }) as chrome.tabs.Tab,
      getGeometry: async () => ({ ok: true, geometry: geometry() }),
      captureVisibleTab: async (windowId) => {
        captured.push(windowId);
        return 'data:image/png;base64,iVBORw0KGgo=';
      },
      cropAndEncode: async (_shot, g) => ({
        ok: true,
        frame: { dataUrl: webp(), width: 640, height: 360, timeSec: g.timeSec, videoId: g.videoId },
      }),
      ...o,
    };
  }

  it('captures the tab window and returns the cropped frame with the page meta', async () => {
    const d = deps({
      getGeometry: async () => ({ ok: true, geometry: geometry(), meta: { videoId: 'dQw4w9WgXcQ', title: 'T' } as never }),
    });
    const r = await captureScreenshotFrame(7, d);
    expect(r).toMatchObject({ ok: true, frame: { videoId: 'dQw4w9WgXcQ', timeSec: 75.2 }, meta: { title: 'T' } });
    expect(d.captured).toEqual([3]);
  });

  it('maps Chrome permission errors to needs-permission and other errors to encode-failed', async () => {
    for (const msg of [
      "Either the '<all_urls>' or 'activeTab' permission is required.",
      'Missing activeTab permission',
      'Cannot access contents of url "https://www.youtube.com/". Extension manifest must request permission to access this host.',
    ]) {
      expect(isCapturePermissionError(msg)).toBe(true);
      const r = await captureScreenshotFrame(7, deps({ captureVisibleTab: async () => { throw new Error(msg); } }));
      expect(r).toMatchObject({ ok: false, code: 'needs-permission' });
    }
    const other = await captureScreenshotFrame(7, deps({ captureVisibleTab: async () => { throw new Error('Failed to capture tab: unknown error'); } }));
    expect(other).toMatchObject({ ok: false, code: 'encode-failed' });
  });

  it('a hidden tab, no content script, a blank crop are reported honestly', async () => {
    expect(await captureScreenshotFrame(7, deps({ getTab: async () => ({ id: 7, windowId: 3, active: false }) as chrome.tabs.Tab }))).toMatchObject({ code: 'tab-hidden' });
    expect(await captureScreenshotFrame(7, deps({ getTab: async () => { throw new Error('No tab with id: 7'); } }))).toMatchObject({ code: 'no-video' });
    expect(await captureScreenshotFrame(7, deps({ getGeometry: async () => { throw new Error('Receiving end does not exist.'); } }))).toMatchObject({ code: 'no-video' });
    expect(await captureScreenshotFrame(7, deps({ cropAndEncode: async () => frameCaptureError('screenshot-blank') }))).toMatchObject({
      ok: false,
      code: 'screenshot-blank',
      capture: { error: expect.stringMatching(/protected \(DRM\)/) },
    });
  });
});

describe('failure message -> next action', () => {
  it('every capture code has a plain message and at least one action with a label', () => {
    for (const code of FRAME_CAPTURE_ERROR_CODES) {
      expect(isFrameCaptureErrorCode(code)).toBe(true);
      expect(frameCaptureMessage(code).length).toBeGreaterThan(30);
      const actions = frameRecoveryActions(code);
      expect(actions.length).toBeGreaterThan(0);
      for (const a of actions) expect(S.frameActionLabels[a]).toBeTruthy();
    }
    expect(isFrameCaptureErrorCode('worker-error')).toBe(false);
    expect(isFrameCaptureErrorCode(undefined)).toBe(false);
  });

  it('maps each failure to the right next step', () => {
    expect(frameRecoveryActions('not-ready')).toEqual(['retry']);
    expect(S.frameActionLabels.retry).toBe('Try again');
    expect(frameRecoveryActions('tainted')).toEqual(['screenshot', 'paste']);
    expect(frameRecoveryActions('blank')).toEqual(['screenshot', 'paste']);
    expect(frameRecoveryActions('too-large')).toEqual(['paste']);
    expect(frameRecoveryActions('needs-permission')).toEqual(['paste']);
    expect(frameRecoveryActions('screenshot-blank')).toEqual(['paste']);
    expect(frameRecoveryActions('off-screen')).toEqual(['screenshot', 'paste']);
    expect(frameRecoveryActions('no-image')).toEqual(['paste']);
  });

  it('the messages say what happened and what to do', () => {
    expect(frameCaptureMessage('blank')).toMatch(/protected \(DRM\)/);
    expect(frameCaptureMessage('blank')).toMatch(/screenshot of the player.*paste/i);
    expect(frameCaptureMessage('tainted')).toMatch(/blocked/);
    expect(frameCaptureMessage('too-large')).toMatch(/shrank it automatically/);
    expect(frameCaptureMessage('needs-permission')).toContain(SNAP_FRAME_MENU_TITLE);
    expect(frameCaptureMessage('needs-permission')).toMatch(/not on the player/);
    expect(frameCaptureMessage('no-image')).toMatch(/Win\+Shift\+S/);
    expect(frameCaptureMessage('screenshot-blank')).toMatch(/black too/);
  });
});

describe('Snap frame right-click item', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is created only on YouTube watch pages while the preview is on, and removed when it is off', () => {
    const created: chrome.contextMenus.CreateProperties[] = [];
    const removed: unknown[] = [];
    vi.stubGlobal('chrome', {
      runtime: { lastError: undefined },
      contextMenus: {
        create: (p: chrome.contextMenus.CreateProperties, cb?: () => void) => {
          created.push(p);
          cb?.();
        },
        remove: (id: unknown, cb?: () => void) => {
          removed.push(id);
          cb?.();
        },
      },
    });
    syncSnapFrameMenu(true);
    expect(created).toEqual([
      {
        id: CONTEXT_MENU_SNAP_FRAME_ID,
        title: SNAP_FRAME_MENU_TITLE,
        contexts: ['page', 'video'],
        documentUrlPatterns: ['https://www.youtube.com/watch*'],
      },
    ]);
    syncSnapFrameMenu(false);
    expect(removed).toEqual([CONTEXT_MENU_SNAP_FRAME_ID]);
  });
});
