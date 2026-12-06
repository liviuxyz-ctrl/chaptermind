/**
 * Frame -> Artifact (v0.4 Phase 5, preview). Pure helpers shared by the content script (capture),
 * the service worker (validation, storage) and the chunker. No DOM and no chrome.*, so every rule
 * here is unit-tested in tests/frame-artifact.test.ts.
 */

export type FrameArtifactKind = 'code' | 'table' | 'diagram' | 'slide' | 'other';
export const FRAME_ARTIFACT_KINDS: readonly FrameArtifactKind[] = ['code', 'table', 'diagram', 'slide', 'other'];

/** Text extracted from one video frame. The image itself is never stored. */
export interface FrameArtifact {
  id: string;
  /** Video time of the frame, in seconds (one decimal). */
  timeSec: number;
  kind: FrameArtifactKind;
  /** Transcribed on-screen text: code, a Markdown table, a diagram description. */
  text: string;
  summary: string;
  createdAt: number;
}

/** Captured frames are scaled down to at most this width. */
export const FRAME_MAX_WIDTH = 1280;
export const FRAME_WEBP_QUALITY = 0.78;
/** Largest decoded image the extension sends (the Worker enforces the same limit). */
export const FRAME_MAX_IMAGE_BYTES = 1_500_000;
/** Artifacts kept per video; the oldest are dropped first. */
export const FRAME_ARTIFACTS_PER_VIDEO = 20;
export const FRAME_ARTIFACT_TEXT_MAX = 6000;
export const FRAME_ARTIFACT_SUMMARY_MAX = 400;

export type FrameImageMime = 'image/webp' | 'image/png' | 'image/jpeg';
const IMAGE_MIMES: readonly FrameImageMime[] = ['image/webp', 'image/png', 'image/jpeg'];

/** Output size for a frame: same aspect ratio, at most `maxWidth` wide. Null for an empty frame. */
export function capFrameSize(
  width: number,
  height: number,
  maxWidth = FRAME_MAX_WIDTH
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const limit = Math.max(1, Math.floor(maxWidth));
  if (width <= limit) return { width: Math.round(width), height: Math.max(1, Math.round(height)) };
  const scale = limit / width;
  return { width: limit, height: Math.max(1, Math.round(height * scale)) };
}

/** Bytes a base64 string decodes to (ignores whitespace; counts padding). */
export function base64DecodedLength(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

export type ParsedImageDataUrl =
  | { ok: true; mime: FrameImageMime; base64: string; bytes: number }
  | { ok: false; code: 'invalid-image' | 'too-large'; error: string };

const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Leading bytes of each accepted format, checked against the decoded payload. */
function magicMatches(mime: FrameImageMime, head: Uint8Array): boolean {
  const at = (i: number) => head[i] ?? -1;
  if (mime === 'image/png') {
    return at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47;
  }
  if (mime === 'image/jpeg') return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
  // RIFF....WEBP
  return (
    at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  );
}

function decodeHead(b64: string, bytes = 12): Uint8Array {
  // 16 base64 characters decode to 12 bytes.
  const slice = b64.slice(0, Math.ceil(bytes / 3) * 4);
  try {
    const bin = atob(slice);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/**
 * Validates a captured frame: a base64 data URL of WebP, PNG or JPEG whose bytes really are that
 * format, at most `maxBytes` decoded.
 */
export function parseImageDataUrl(dataUrl: unknown, maxBytes = FRAME_MAX_IMAGE_BYTES): ParsedImageDataUrl {
  const invalid = (error: string): ParsedImageDataUrl => ({ ok: false, code: 'invalid-image', error });
  if (typeof dataUrl !== 'string' || !dataUrl) return invalid('No image was captured.');
  // Reject before running the regex over a huge string.
  if (dataUrl.length > Math.ceil((maxBytes * 4) / 3) + 64) {
    return { ok: false, code: 'too-large', error: `The frame is larger than ${Math.round(maxBytes / 1000)} KB.` };
  }
  const m = DATA_URL_RE.exec(dataUrl);
  if (!m) return invalid('The frame is not a base64 image data URL.');
  const mime = m[1] as FrameImageMime;
  if (!IMAGE_MIMES.includes(mime)) return invalid('The frame must be a WebP, PNG or JPEG image.');
  const base64 = m[2]!;
  if (base64.length % 4 !== 0) return invalid('The frame data is not valid base64.');
  const bytes = base64DecodedLength(base64);
  if (bytes > maxBytes) {
    return { ok: false, code: 'too-large', error: `The frame is larger than ${Math.round(maxBytes / 1000)} KB.` };
  }
  if (!magicMatches(mime, decodeHead(base64))) return invalid(`The frame data is not a ${mime} image.`);
  return { ok: true, mime, base64, bytes };
}

/**
 * Why a frame could not be captured. The first six come from drawing the <video> in the page; the
 * rest from the two other ways in: a screenshot of the tab cropped to the player
 * (`needs-permission`, `tab-hidden`, `off-screen`, `screenshot-blank`) and a pasted image
 * (`no-image`, `unreadable-image`).
 */
export type FrameCaptureErrorCode =
  | 'no-video'
  | 'not-ready'
  | 'tainted'
  | 'blank'
  | 'encode-failed'
  | 'too-large'
  | 'needs-permission'
  | 'tab-hidden'
  | 'off-screen'
  | 'screenshot-blank'
  | 'no-image'
  | 'unreadable-image';

export const FRAME_CAPTURE_ERROR_CODES: readonly FrameCaptureErrorCode[] = [
  'no-video',
  'not-ready',
  'tainted',
  'blank',
  'encode-failed',
  'too-large',
  'needs-permission',
  'tab-hidden',
  'off-screen',
  'screenshot-blank',
  'no-image',
  'unreadable-image',
];

export function isFrameCaptureErrorCode(code: unknown): code is FrameCaptureErrorCode {
  return typeof code === 'string' && (FRAME_CAPTURE_ERROR_CODES as readonly string[]).includes(code);
}

export interface CapturedFrame {
  dataUrl: string;
  width: number;
  height: number;
  timeSec: number;
  videoId: string;
}

export type FrameCaptureResult =
  | { ok: true; frame: CapturedFrame }
  | { ok: false; code: FrameCaptureErrorCode; error: string };

const CAPTURE_MESSAGES: Record<FrameCaptureErrorCode, string> = {
  'no-video': 'No playing YouTube video was found on this tab.',
  'not-ready': 'The video has no picture to capture yet. Let it play for a moment, then try again.',
  tainted:
    'The browser blocked reading this video’s picture, so the frame could not be captured directly. Take a screenshot of the player instead, or paste your own screenshot.',
  blank:
    'The frame came out black. This usually means the video is protected (DRM). Take a screenshot of the player instead, or paste your own screenshot.',
  'encode-failed': 'The browser could not turn the frame into an image. Try again, or paste your own screenshot.',
  'too-large':
    'The frame is still too large to send, even after ChapterMind shrank it automatically. Make the player smaller and try again, or paste a cropped screenshot.',
  'needs-permission':
    'Chrome lets ChapterMind screenshot a tab only right after you use ChapterMind’s right-click menu on it. Right-click the page beside the video (not on the player) and choose “ChapterMind: Snap frame (screenshot)”. Or paste your own screenshot.',
  'tab-hidden':
    'A screenshot needs the YouTube tab to be the one showing in its window. Switch to that tab, then try again.',
  'off-screen':
    'Most of the video is off-screen or covered. Scroll so the whole player is visible and nothing is on top of it, then try again.',
  'screenshot-blank':
    'The screenshot of the player is black too: this video is protected (DRM), so Chrome cannot capture its picture. If your own screenshot shows the picture, paste it instead.',
  'no-image':
    'There is no picture to paste. Take a screenshot first (Windows: Win+Shift+S; Mac: Cmd+Ctrl+Shift+4), then paste it here.',
  'unreadable-image': 'That is not a picture ChapterMind can read. Paste or choose a PNG, JPEG, WebP, GIF or BMP image.',
};

/** Plain message for a capture failure code (also used for the screenshot and paste paths). */
export function frameCaptureMessage(code: FrameCaptureErrorCode): string {
  return CAPTURE_MESSAGES[code];
}

export function frameCaptureError(code: FrameCaptureErrorCode): FrameCaptureResult {
  return { ok: false, code, error: CAPTURE_MESSAGES[code] };
}

/** Shapes a finished capture; validates the data URL so the caller never sends a bad frame. */
export function frameCaptureSuccess(frame: CapturedFrame, maxBytes = FRAME_MAX_IMAGE_BYTES): FrameCaptureResult {
  const parsed = parseImageDataUrl(frame.dataUrl, maxBytes);
  if (!parsed.ok) return frameCaptureError(parsed.code === 'too-large' ? 'too-large' : 'encode-failed');
  return {
    ok: true,
    frame: {
      dataUrl: frame.dataUrl,
      width: Math.round(frame.width),
      height: Math.round(frame.height),
      timeSec: roundTime(frame.timeSec),
      videoId: frame.videoId,
    },
  };
}

/** Classifies an exception thrown while drawing or exporting the canvas. */
export function classifyCaptureException(err: unknown): FrameCaptureErrorCode {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
  return name === 'SecurityError' ? 'tainted' : 'encode-failed';
}

/**
 * True when an RGBA sample is (nearly) all black: what a protected (EME/DRM) video draws to a
 * canvas instead of its picture.
 */
export function isBlankFrameSample(rgba: ArrayLike<number>, threshold = 10): boolean {
  if (rgba.length < 4) return true;
  for (let i = 0; i + 2 < rgba.length; i += 4) {
    if ((rgba[i] ?? 0) > threshold || (rgba[i + 1] ?? 0) > threshold || (rgba[i + 2] ?? 0) > threshold) {
      return false;
    }
  }
  return true;
}

export function roundTime(sec: number): number {
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 10) / 10 : 0;
}

export function normalizeFrameArtifactKind(kind: unknown): FrameArtifactKind {
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  return (FRAME_ARTIFACT_KINDS as readonly string[]).includes(k) ? (k as FrameArtifactKind) : 'other';
}

function capText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Reads the Worker's {kind, text, summary} reply strictly. Unknown kinds become 'other'; text and
 * summary are capped. Null when there is nothing usable.
 */
export function normalizeFrameArtifactReply(
  raw: unknown
): { kind: FrameArtifactKind; text: string; summary: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const text = capText(r.text, FRAME_ARTIFACT_TEXT_MAX);
  const summary = capText(r.summary, FRAME_ARTIFACT_SUMMARY_MAX);
  if (!text && !summary) return null;
  return { kind: normalizeFrameArtifactKind(r.kind), text, summary };
}

/**
 * Keeps only well-formed artifacts (a Library import or a cloud pull may carry anything), capped
 * and sorted by time.
 */
export function sanitizeFrameArtifacts(list: unknown, cap = FRAME_ARTIFACTS_PER_VIDEO): FrameArtifact[] {
  if (!Array.isArray(list)) return [];
  const out: FrameArtifact[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const id = typeof a.id === 'string' ? a.id.slice(0, 80) : '';
    const reply = normalizeFrameArtifactReply(a);
    if (!id || seen.has(id) || !reply || typeof a.timeSec !== 'number' || !Number.isFinite(a.timeSec)) continue;
    seen.add(id);
    out.push({
      id,
      timeSec: roundTime(a.timeSec),
      ...reply,
      createdAt: typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : 0,
    });
  }
  return capArtifacts(out, cap);
}

function capArtifacts(list: FrameArtifact[], cap: number): FrameArtifact[] {
  const kept =
    list.length > cap ? [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.max(0, cap)) : list;
  return [...kept].sort((a, b) => a.timeSec - b.timeSec || a.createdAt - b.createdAt);
}

/** Adds (or replaces, by id) an artifact; keeps the newest `cap`, sorted by video time. */
export function addFrameArtifact(
  list: FrameArtifact[] | undefined,
  artifact: FrameArtifact,
  cap = FRAME_ARTIFACTS_PER_VIDEO
): FrameArtifact[] {
  const rest = (list ?? []).filter((a) => a.id !== artifact.id);
  return capArtifacts([...rest, artifact], cap);
}

export function removeFrameArtifact(list: FrameArtifact[] | undefined, id: string): FrameArtifact[] {
  return (list ?? []).filter((a) => a.id !== id);
}

export function newFrameArtifactId(now = Date.now(), rand: () => number = Math.random): string {
  return `fa-${now.toString(36)}-${Math.floor(rand() * 1e8).toString(36)}`;
}
