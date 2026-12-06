/**
 * Helpers for extracting canonical YouTube video IDs from watch, shorts, share,
 * embed, and live URLs.
 */
export function extractYouTubeVideoId(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl, 'https://www.youtube.com');
    const host = url.hostname.toLowerCase();

    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const id = url.pathname.replace(/^\/+/, '').split('/')[0];
      return isValidVideoId(id) ? id : null;
    }

    if (host.includes('youtube.com') || host.includes('youtube-nocookie.com')) {
      const v = url.searchParams.get('v');
      if (isValidVideoId(v)) return v;

      const match = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
      if (match && isValidVideoId(match[1])) {
        return match[1];
      }
    }
  } catch {
    const rawMatch = rawUrl.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
    if (rawMatch && isValidVideoId(rawMatch[1])) return rawMatch[1];
  }
  return null;
}

function isValidVideoId(id: string | null | undefined): id is string {
  return Boolean(id && /^[A-Za-z0-9_-]{11}$/.test(id));
}

/**
 * Canonical timestamped watch URL (`https://www.youtube.com/watch?v=<id>&t=<sec>s`) built only from a
 * validated 11-char video ID, so saved data can never steer the link elsewhere. Returns '' for an
 * invalid ID. Seconds are floored and clamped to >= 0; 0 omits `&t=`.
 */
export function buildYouTubeTimestampUrl(videoId: string, seconds = 0): string {
  if (!isValidVideoId(videoId)) return '';
  const sec = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `https://www.youtube.com/watch?v=${videoId}${sec > 0 ? `&t=${sec}s` : ''}`;
}

/** `h:mm:ss` / `m:ss` label for a position in seconds. */
export function formatTimestampLabel(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * Extracts unique canonical 11-char YouTube video IDs from whitespace/comma/newline separated
 * URLs or raw video IDs, preserving input order.
 */
export function extractAllYouTubeVideoIds(input: string): string[] {
  if (!input) return [];
  const tokens = input
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    const id = isValidVideoId(token) ? token : extractYouTubeVideoId(token);
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}
