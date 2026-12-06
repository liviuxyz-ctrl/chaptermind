/**
 * Pure, DOM-free helpers for the side panel. Kept separate from main.ts so they
 * can be unit-tested with vitest (see tests/sidepanel-ui-logic.test.ts).
 */

import type { ExtensionSettings } from '../shared/types';

// ---------------------------------------------------------------------------
// WCAG contrast
// ---------------------------------------------------------------------------

/** Parses `#rgb` / `#rrggbb` into 0-255 channels. Returns null for anything else. */
export function parseHexColor(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG 2.x relative luminance of an sRGB hex colour. */
export function relativeLuminance(hex: string): number {
  const rgb = parseHexColor(hex);
  if (!rgb) throw new Error(`Invalid hex colour: ${hex}`);
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two hex colours (1..21). */
export function contrastRatio(fg: string, bg: string): number {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

// ---------------------------------------------------------------------------
// Tablist roving focus
// ---------------------------------------------------------------------------

/**
 * Next tab index for a WAI-ARIA tablist key press (wraps at both ends).
 * Returns null when the key is not a tablist navigation key.
 */
export function nextTabIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  const cur = Math.min(Math.max(current, 0), count - 1);
  switch (key) {
    case 'ArrowRight':
      return (cur + 1) % count;
    case 'ArrowLeft':
      return (cur - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Transcript list
// ---------------------------------------------------------------------------

export const TRANSCRIPT_RENDER_LIMIT = 600;

/** How many cues to render and how many are left behind the "Show remaining" control. */
export function transcriptWindow(
  total: number,
  showAll: boolean,
  limit = TRANSCRIPT_RENDER_LIMIT
): { renderCount: number; remaining: number } {
  const safeTotal = Math.max(0, Math.floor(total));
  if (showAll || safeTotal <= limit) return { renderCount: safeTotal, remaining: 0 };
  return { renderCount: limit, remaining: safeTotal - limit };
}

/** Status text for the Transcript tab when there are no cues to show (U-11). */
export function emptyTranscriptStatus(
  status: string | undefined,
  error: string | undefined
): string {
  if (status === 'loading') return 'Loading transcript…';
  return error || 'Transcript unavailable for this video.';
}

// ---------------------------------------------------------------------------
// Analyze button
// ---------------------------------------------------------------------------

export type AnalyzeButtonMode = 'analyzing' | 'setup' | 'ready';

/**
 * True when the selected AI engine has what it needs to run. Local / Custom needs no key and
 * falls back to http://localhost:11434/v1 when no base URL is set (see ai-client.ts).
 */
export function isAiEngineConfigured(
  s: Pick<ExtensionSettings, 'apiProvider' | 'apiKey' | 'providerKeys' | 'customBaseUrl'>
): boolean {
  if (s.apiProvider === 'custom') return true;
  const key = s.providerKeys?.[s.apiProvider] ?? s.apiKey ?? '';
  return Boolean(key.trim());
}

export function analyzeButtonState(
  s: Pick<ExtensionSettings, 'apiProvider' | 'apiKey' | 'providerKeys' | 'customBaseUrl'>,
  isAnalyzing: boolean
): { mode: AnalyzeButtonMode; label: string; disabled: boolean } {
  if (isAnalyzing) return { mode: 'analyzing', label: 'Analyzing...', disabled: true };
  if (!isAiEngineConfigured(s)) return { mode: 'setup', label: 'Set up AI →', disabled: false };
  return { mode: 'ready', label: 'Analyze', disabled: false };
}

/**
 * Rewrites the background's "No API key configured for <id>" error so it names the
 * provider the way the UI does (U-22). Other messages pass through unchanged.
 */
export function friendlyAiError(message: string, labels: Record<string, string>): string {
  const m = /No API key configured for ([a-z0-9_-]+)/i.exec(message);
  if (!m) return message;
  const label = labels[m[1]!] ?? m[1]!;
  return `No ${label} API key yet. Add one in Settings → AI Engine, or use the Claude / ChatGPT / Gemini buttons beside Analyze.`;
}

// ---------------------------------------------------------------------------
// Host permission origins
// ---------------------------------------------------------------------------

/** Must mirror the http:// entries in manifest.json optional_host_permissions. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Match pattern to pass to chrome.permissions for a user-configured endpoint, or null
 * when the URL is invalid / not allowed (http is only accepted for loopback hosts).
 * The port is dropped: Chrome match patterns without a port match every port, and the
 * request must be a subset of the manifest's optional_host_permissions.
 */
export function originPatternForUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol === 'https:') return `https://${u.hostname}/*`;
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return `http://${u.hostname}/*`;
  return null;
}

// ---------------------------------------------------------------------------
// Accessible names
// ---------------------------------------------------------------------------

/** True when visible text has no letters or digits (e.g. "✕", "★", "↻", "🗑"). */
export function isGlyphOnlyLabel(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return !/[\p{L}\p{N}]/u.test(t);
}
