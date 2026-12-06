/**
 * Snap frame (preview), paste path: turns an image the user pasted, dropped or picked into a frame
 * the service worker accepts (WebP, at most FRAME_MAX_WIDTH wide, at most FRAME_MAX_IMAGE_BYTES,
 * checked with parseImageDataUrl through encodeFrameWithFallback). Runs in the side panel; the
 * picture is never stored, only the text the Worker reads from it.
 */
import { frameCaptureError, type FrameCaptureResult } from '../shared/frame-artifact';
import { checkPastedImage, encodeFrameWithFallback } from '../shared/frame-recovery';

export async function encodePastedImage(
  file: Blob | null | undefined,
  frame: { timeSec: number; videoId: string },
  doc?: Document
): Promise<FrameCaptureResult> {
  const bad = checkPastedImage(file);
  if (bad) return frameCaptureError(bad);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file!);
  } catch {
    return frameCaptureError('unreadable-image');
  }
  try {
    return await encodeFrameWithFallback(bitmap.width, bitmap.height, frame, (w, h, quality) => {
      const canvas = (doc ?? document).createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, w, h);
      return canvas.toDataURL('image/webp', quality);
    });
  } finally {
    bitmap.close();
  }
}
