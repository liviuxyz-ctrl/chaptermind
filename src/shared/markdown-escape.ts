/**
 * Escaping for saved (untrusted) text placed inside generated Markdown (F3 digest, F5 collections).
 * Output is always a single line: newlines collapse to spaces, so saved text can never start a new
 * heading, list item, block quote or fence. Every Markdown-significant ASCII punctuation character is
 * backslash-escaped (links, images, emphasis, code, HTML), and bare URL schemes / `www.` are broken
 * so GFM autolinking cannot turn saved text into a link.
 */
/** Control characters, CR/LF/tab and Unicode line/paragraph separators. */

export const CONTROL_CHARS_RE = new RegExp('[\u0000-\u001f\u007f\u2028\u2029]+', 'g');

export function escapeMarkdownInline(raw: unknown, maxLen = 1000): string {
  let s = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  // Control characters (incl. CR/LF/tab) -> space; collapse whitespace.
  s = s.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > maxLen) s = `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
  s = s.replace(/[\\`*_{}[\]()<>#+\-!|~"=]/g, (c) => `\\${c}`);
  // Leading "1." would be an ordered list only at line start; we always prefix, but be safe.
  s = s.replace(/^(\d+)\./, '$1\\.');
  // Break autolinks: "https://x" -> "https\://x", "www.x" -> "www\.x".
  s = s.replace(/([a-z][a-z0-9+.\\-]*):\/\//gi, '$1\\://').replace(/\bwww\./gi, 'www\\.');
  return s;
}
