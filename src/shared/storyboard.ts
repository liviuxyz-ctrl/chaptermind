/**
 * YouTube storyboard sprite-sheet parser (zero seeking, zero AI cost).
 * Parses `playerResponse.storyboards.playerStoryboardSpecRenderer.spec` so the side panel can
 * show an instant hover frame preview for any peak, chapter, segment, or timeline position
 * without moving the video's playhead.
 */

export interface StoryboardLevel {
  levelIndex: number;
  width: number;
  height: number;
  frameCount: number;
  cols: number;
  rows: number;
  intervalMs: number;
  nameTemplate: string;
  sigh: string;
}

export interface StoryboardTrack {
  baseUrl: string;
  level: StoryboardLevel;
}

export interface StoryboardFrame {
  url: string;
  width: number;
  height: number;
  col: number;
  row: number;
  cols: number;
  rows: number;
  timeSec: number;
}

const ALLOWED_HOST_RE = /^https:\/\/i\d?\.ytimg\.com\/sb\//i;
export const MAX_STORYBOARD_SPEC_CHARS = 4096;

export function isAllowedStoryboardSpec(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= MAX_STORYBOARD_SPEC_CHARS &&
    ALLOWED_HOST_RE.test(raw)
  );
}

/**
 * Extract the raw storyboard spec string from a YouTube `playerResponse` object, if present.
 */
export function extractStoryboardSpecFromPlayerResponse(playerResponse: unknown): string | undefined {
  if (!playerResponse || typeof playerResponse !== 'object') return undefined;
  const pr = playerResponse as Record<string, unknown>;
  const sb = pr.storyboards as Record<string, unknown> | undefined;
  const renderer = sb?.playerStoryboardSpecRenderer as Record<string, unknown> | undefined;
  const spec = renderer?.spec;
  return isAllowedStoryboardSpec(spec) ? spec : undefined;
}

/**
 * Parse a YouTube storyboard spec and pick the sharpest available sprite level (typically 160x90 or 320x180).
 */
export function parseStoryboardSpec(spec: string | null | undefined, durationSec = 0): StoryboardTrack | null {
  if (!isAllowedStoryboardSpec(spec)) return null;
  const parts = spec.split('|');
  if (parts.length < 2) return null;
  const baseUrl = parts[0]!;
  if (!ALLOWED_HOST_RE.test(baseUrl)) return null;

  const levels: StoryboardLevel[] = [];
  for (let i = 1; i < parts.length; i++) {
    const fields = parts[i]!.split('#');
    if (fields.length < 8) continue;
    const width = Number(fields[0]);
    const height = Number(fields[1]);
    const frameCount = Number(fields[2]);
    const cols = Number(fields[3]);
    const rows = Number(fields[4]);
    let intervalMs = Number(fields[5]);
    const nameTemplate = fields[6] || 'M$M';
    const sigh = fields[7] || '';

    if (
      !Number.isFinite(width) || width < 32 || width > 640 ||
      !Number.isFinite(height) || height < 18 || height > 360 ||
      !Number.isFinite(frameCount) || frameCount <= 0 ||
      !Number.isFinite(cols) || cols <= 0 ||
      !Number.isFinite(rows) || rows <= 0
    ) {
      continue;
    }
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      intervalMs = durationSec > 0 ? Math.max(500, Math.round((durationSec * 1000) / frameCount)) : 5000;
    }
    levels.push({
      levelIndex: i - 1,
      width,
      height,
      frameCount,
      cols,
      rows,
      intervalMs,
      nameTemplate,
      sigh,
    });
  }

  if (levels.length === 0) return null;
  // Prefer the sharpest level (highest width, breaking ties by higher levelIndex)
  levels.sort((a, b) => b.width - a.width || b.levelIndex - a.levelIndex);
  return { baseUrl, level: levels[0]! };
}

/**
 * Compute the sprite sheet URL and tile coordinates for `timeSec` without seeking the player.
 */
export function getStoryboardFrameAt(track: StoryboardTrack, timeSec: number): StoryboardFrame {
  const { level } = track;
  const clampedSec = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
  const rawIndex = Math.floor((clampedSec * 1000) / level.intervalMs);
  const frameIndex = Math.max(0, Math.min(level.frameCount - 1, rawIndex));
  const perSheet = Math.max(1, level.cols * level.rows);
  const sheetIndex = Math.floor(frameIndex / perSheet);
  const inSheet = frameIndex % perSheet;
  const row = Math.floor(inSheet / level.cols);
  const col = inSheet % level.cols;

  const sheetName = level.nameTemplate.replace('$M', String(sheetIndex));
  let url = track.baseUrl.replace('$L', String(level.levelIndex)).replace('$N', sheetName);
  if (level.sigh) {
    url += `${url.includes('?') ? '&' : '?'}sigh=${encodeURIComponent(level.sigh)}`;
  }

  return {
    url,
    width: level.width,
    height: level.height,
    col,
    row,
    cols: level.cols,
    rows: level.rows,
    timeSec: clampedSec,
  };
}
