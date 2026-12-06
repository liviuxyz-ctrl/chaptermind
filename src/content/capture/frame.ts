/**
 * Frame capture for Frame -> Artifact (v0.4 Phase 5, preview). Draws the playing <video> on a
 * detached canvas, at most FRAME_MAX_WIDTH wide, and exports WebP. Never throws: a video that is
 * not ready, a canvas the browser refuses to read (SecurityError) or a black (protected) frame
 * comes back as `{ ok: false, code, error }`. The size and validation rules live in
 * src/shared/frame-artifact.ts.
 */
import {
  FRAME_MAX_IMAGE_BYTES,
  FRAME_MAX_WIDTH,
  FRAME_WEBP_QUALITY,
  capFrameSize,
  classifyCaptureException,
  frameCaptureError,
  frameCaptureSuccess,
  isBlankFrameSample,
  type FrameCaptureResult,
} from '../../shared/frame-artifact';

/** HTMLMediaElement.HAVE_CURRENT_DATA: a frame is available to draw. */
const HAVE_CURRENT_DATA = 2;
/** Tried in order until the encoded frame fits FRAME_MAX_IMAGE_BYTES. */
const ATTEMPTS: ReadonlyArray<{ maxWidth: number; quality: number }> = [
  { maxWidth: FRAME_MAX_WIDTH, quality: FRAME_WEBP_QUALITY },
  { maxWidth: 960, quality: 0.6 },
];

export function captureCurrentVideoFrame(
  video: HTMLVideoElement | null,
  videoId: string | null,
  doc: Document = document
): FrameCaptureResult {
  if (!video || !videoId) return frameCaptureError('no-video');
  if (video.readyState < HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) {
    return frameCaptureError('not-ready');
  }
  try {
    // A tiny sample first: reading it fails on a tainted canvas and shows a black (protected) frame.
    const probe = doc.createElement('canvas');
    probe.width = 16;
    probe.height = 9;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    if (!pctx) return frameCaptureError('encode-failed');
    pctx.drawImage(video, 0, 0, probe.width, probe.height);
    if (isBlankFrameSample(pctx.getImageData(0, 0, probe.width, probe.height).data)) {
      return frameCaptureError('blank');
    }

    let last: FrameCaptureResult = frameCaptureError('encode-failed');
    for (const attempt of ATTEMPTS) {
      const size = capFrameSize(video.videoWidth, video.videoHeight, attempt.maxWidth);
      if (!size) return frameCaptureError('not-ready');
      const canvas = doc.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return frameCaptureError('encode-failed');
      ctx.drawImage(video, 0, 0, size.width, size.height);
      const dataUrl = canvas.toDataURL('image/webp', attempt.quality);
      last = frameCaptureSuccess(
        { dataUrl, width: size.width, height: size.height, timeSec: video.currentTime, videoId },
        FRAME_MAX_IMAGE_BYTES
      );
      if (last.ok || last.code !== 'too-large') return last;
    }
    return last;
  } catch (err) {
    return frameCaptureError(classifyCaptureException(err));
  }
}
