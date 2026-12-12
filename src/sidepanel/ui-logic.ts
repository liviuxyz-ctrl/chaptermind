/**
 * Pure, DOM-free helpers for the side panel. Kept separate from main.ts so they
 * can be unit-tested with vitest (see tests/sidepanel-ui-logic.test.ts).
 */

import type { ExtensionSettings } from '../shared/types';
import { requireLoopback } from '../shared/ai-client';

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
  s: Pick<ExtensionSettings, 'apiProvider' | 'apiKey' | 'providerKeys' | 'customBaseUrl' | 'aiRouting' | 'aiLocalOnly'>
): boolean {
  if (s.aiLocalOnly) {
    const route = s.aiRouting?.routes?.chapters;
    const node = s.aiRouting?.customNodes?.find(n => n.id === route?.nodeId && n.enabled !== false);
    if (!route?.nodeId && (route?.provider ?? s.apiProvider) !== 'custom') return false;
    try {
      requireLoopback(route?.nodeId ? node?.baseUrl ?? '' : s.customBaseUrl);
      return true;
    } catch { return false; }
  }
  if (s.apiProvider === 'custom') return true;
  const key = s.providerKeys?.[s.apiProvider] ?? s.apiKey ?? '';
  return Boolean(key.trim());
}

export function analyzeButtonState(
  s: Pick<ExtensionSettings, 'apiProvider' | 'apiKey' | 'providerKeys' | 'customBaseUrl' | 'aiRouting' | 'aiLocalOnly'>,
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
  return `No ${label} API key yet. Add one in Settings, AI engine, or analyze in a Claude, ChatGPT or Gemini web tab (More, on the Now tab).`;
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

// ---------------------------------------------------------------------------
// First-run setup card (U-1)
// ---------------------------------------------------------------------------

/** chrome.storage.local key that remembers the user closed the setup card. */
export const SETUP_CARD_DISMISSED_KEY = 'cmSetupCardDismissed';

export interface SetupCardInput {
  engineConfigured: boolean;
  videoDetected: boolean;
  libraryCount: number;
  dismissed: boolean;
}

export interface SetupCardState {
  visible: boolean;
  engineDone: boolean;
  videoDone: boolean;
}

/**
 * The card is for a fresh install: it shows while the Library is empty and the user has
 * not dismissed it, and goes away by itself once both required steps are done (the normal
 * Analyze button then takes over).
 */
export function setupCardState(i: SetupCardInput): SetupCardState {
  const engineDone = i.engineConfigured;
  const videoDone = i.videoDetected;
  const visible = !i.dismissed && i.libraryCount === 0 && !(engineDone && videoDone);
  return { visible, engineDone, videoDone };
}

/**
 * One-line disclosure of what leaves the browser. Matches the code paths: the analysis
 * prompt carries the transcript plus title, channel name and the user's topic lists
 * (shared/prompts.ts); SponsorBlock gets the video id or a hash prefix of it
 * (shared/sponsorblock.ts); GitHub / Cloudflare only receive data once configured.
 */
export const DATA_DISCLOSURE =
  'What leaves your browser: the transcript, title, channel and your topic lists go to the AI engine you pick; ' +
  'SponsorBlock gets the video ID (or a hash prefix). Library sync to GitHub or Cloudflare only if you set it up.';

// ---------------------------------------------------------------------------
// Long-job row (U-8, K11)
// ---------------------------------------------------------------------------

/** "7s", "1m 05s", "1h 02m" for the elapsed counter of a running job. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

// ---------------------------------------------------------------------------
// "Watch in" presets scaled to the video (G-6, K6)
// ---------------------------------------------------------------------------

export const WATCH_PRESET_PERCENTS = [25, 40, 60] as const;
/** Used when the duration is not known yet (matches the old fixed buttons). */
export const WATCH_PRESET_FALLBACK_MINUTES = [8, 12, 18] as const;

export interface WatchPreset {
  minutes: number;
  /** Share of the video's duration, or null for the fallback presets. */
  percent: number | null;
  label: string;
  title: string;
}

/** Below 15 min: whole minutes. From 15 min: nearest 5. Never below 1 minute. */
export function roundPresetMinutes(rawMinutes: number): number {
  if (!Number.isFinite(rawMinutes) || rawMinutes <= 0) return 1;
  const rounded = rawMinutes < 15 ? Math.round(rawMinutes) : Math.round(rawMinutes / 5) * 5;
  return Math.max(1, rounded);
}

/**
 * Duration-scaled presets (about 25 / 40 / 60 % of the video). Duplicates that rounding
 * produces on short videos are dropped, so a 2-minute video may get fewer buttons.
 */
export function watchInPresets(
  durationSec: number,
  percents: readonly number[] = WATCH_PRESET_PERCENTS
): WatchPreset[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return WATCH_PRESET_FALLBACK_MINUTES.map((m) => ({
      minutes: m,
      percent: null,
      label: `${m}m`,
      title: `Watch in about ${m} minutes`,
    }));
  }
  const out: WatchPreset[] = [];
  for (const pct of percents) {
    const minutes = roundPresetMinutes(((durationSec / 60) * pct) / 100);
    if (out.some((p) => p.minutes === minutes)) continue;
    out.push({
      minutes,
      percent: pct,
      label: `${minutes}m`,
      title: `Watch in about ${minutes} minutes (${pct}% of the video)`,
    });
  }
  return out;
}

/** The preset selected by default when a new video loads: the middle one (about 40 %). */
export function defaultWatchPreset(presets: WatchPreset[]): WatchPreset | null {
  if (presets.length === 0) return null;
  return presets[Math.floor((presets.length - 1) / 2)] ?? presets[0]!;
}

// ---------------------------------------------------------------------------
// Roving tabindex for vertical lists (transcript cues)
// ---------------------------------------------------------------------------

/**
 * Next row for ArrowUp / ArrowDown / Home / End in a vertical list (no wrap).
 * Returns null for other keys.
 */
export function nextRovingIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  const cur = Math.min(Math.max(current, 0), count - 1);
  switch (key) {
    case 'ArrowDown':
      return Math.min(cur + 1, count - 1);
    case 'ArrowUp':
      return Math.max(cur - 1, 0);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

export type ConfirmDialogKeyAction = 'cancel' | 'next' | 'prev' | 'none';

/** Confirm dialog keys, handled at document level while it is open: Esc cancels, Tab cycles. */
export function confirmDialogKeyAction(key: string, shiftKey: boolean): ConfirmDialogKeyAction {
  if (key === 'Escape') return 'cancel';
  if (key === 'Tab') return shiftKey ? 'prev' : 'next';
  return 'none';
}

/**
 * Next control in the dialog's focus cycle. `current` is -1 when focus is not on one of its
 * controls (e.g. on the dialog itself after a click on its text): Tab goes to the first, Shift+Tab
 * to the last.
 */
export function nextTrapIndex(current: number, count: number, dir: 'next' | 'prev'): number {
  if (count <= 0) return 0;
  if (current < 0 || current >= count) return dir === 'next' ? 0 : count - 1;
  return (current + (dir === 'next' ? 1 : -1) + count) % count;
}

// ---------------------------------------------------------------------------
// Menus (components/menu.ts)
// ---------------------------------------------------------------------------

/**
 * Item to focus for a key pressed inside an open menu: Up / Down wrap, Home / End jump.
 * `current` is -1 when no item has focus. Returns null for other keys.
 */
export function menuKeyTarget(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowDown':
      return current < 0 ? 0 : (current + 1) % count;
    case 'ArrowUp':
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** First-letter type-ahead: next label after `current` that starts with `char` (wraps). */
export function typeaheadIndex(labels: string[], current: number, char: string): number | null {
  const c = char.toLowerCase();
  const n = labels.length;
  for (let step = 1; step <= n; step++) {
    const i = (Math.max(current, -1) + step + n) % n;
    if ((labels[i] ?? '').trim().toLowerCase().startsWith(c)) return i;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Theme (theme.ts)
// ---------------------------------------------------------------------------

export type ThemePreference = 'system' | 'light' | 'dark';

export function parseThemePreference(raw: unknown): ThemePreference {
  return raw === 'light' || raw === 'dark' ? raw : 'system';
}

/** The theme to render for a stored preference and the OS colour scheme. */
export function resolveTheme(pref: ThemePreference, systemPrefersLight: boolean): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref;
  return systemPrefersLight ? 'light' : 'dark';
}

// ---------------------------------------------------------------------------
// Settings search (tabs/settings.ts)
// ---------------------------------------------------------------------------

/** True when every word of `query` occurs in `text` (case-insensitive). Empty query matches. */
export function matchesSettingsQuery(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

// ---------------------------------------------------------------------------
// Transcript follow-playback (tabs/transcript.ts)
// ---------------------------------------------------------------------------

/**
 * Index of the cue playing at `timeSec` in cues sorted by start time: the last cue that started
 * at or before it. -1 before the first cue or for an empty list.
 */
export function currentCueIndex(starts: number[], timeSec: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((starts[mid] ?? Infinity) <= timeSec) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** "1 chapter" / "3 chapters". */
export function countLabel(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * scroll-margin-top (px) that keeps an element scrolled into view clear of a sticky bar whose
 * bottom edge is at `stickyBottom` px from the top of the view (plus a small gap).
 */
export function stickyScrollMargin(stickyBottom: number, gap = 8): number {
  return Number.isFinite(stickyBottom) && stickyBottom > 0 ? Math.ceil(stickyBottom) + gap : 0;
}
