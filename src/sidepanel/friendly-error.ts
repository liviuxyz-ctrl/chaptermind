/**
 * Maps raw error text from the service worker / Chrome APIs to a short, plain message and
 * one recovery action (U-9, U-10, U-13). Pure and DOM-free; tested in
 * tests/friendly-error.test.ts. The raw text stays available (`raw`) for Activity Logs / Details.
 */

export type FriendlyAction =
  | 'open-ai-settings'
  | 'retry'
  | 'open-search-settings'
  | 'grant-access'
  | 'refresh-transcript';

export type FriendlyErrorKind =
  | 'no-key'
  | 'cf-access'
  | 'permission'
  | 'transcript-mismatch'
  | 'no-transcript'
  | 'auth-ai'
  | 'auth-search'
  | 'auth-github'
  | 'credits'
  | 'rate-limit'
  | 'timeout'
  | 'network'
  | 'invalid-json'
  | 'lost-tab'
  | 'search-not-set-up'
  | 'unknown';

export interface FriendlyError {
  kind: FriendlyErrorKind;
  message: string;
  action?: FriendlyAction;
  raw: string;
}

export const FRIENDLY_ACTION_LABELS: Record<FriendlyAction, string> = {
  'open-ai-settings': 'Open AI settings',
  retry: 'Retry',
  'open-search-settings': 'Search index settings',
  'grant-access': 'Grant access',
  'refresh-transcript': 'Refresh transcript',
};

/** Longest raw message passed through unchanged when nothing matches. */
const MAX_PASSTHROUGH = 220;

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return '';
}

const isSearchSource = (s: string) => /\bRAG\b|Cloud ?Sync|search index|Worker\b|D1\b/i.test(s);
const isGithubSource = (s: string) => /\bGitHub\b/i.test(s);

export function friendlyError(
  err: unknown,
  opts: { labels?: Record<string, string>; fallback?: string } = {}
): FriendlyError {
  const raw = errorText(err).trim();
  const fallback = opts.fallback ?? 'Something went wrong.';
  const out = (kind: FriendlyErrorKind, message: string, action?: FriendlyAction): FriendlyError =>
    action ? { kind, message, action, raw } : { kind, message, raw };

  if (!raw) return out('unknown', fallback);

  const noKey = /No API key configured for ([a-z0-9_-]+)/i.exec(raw);
  if (noKey) {
    const label = opts.labels?.[noKey[1]!] ?? noKey[1]!;
    return out(
      'no-key',
      `No ${label} API key yet. Add one in Settings, AI engine, or analyze in a Claude, ChatGPT or Gemini web tab (More, on the Now tab).`,
      'open-ai-settings'
    );
  }

  if (/needs the search index|search index is not set up/i.test(raw)) {
    return out(
      'search-not-set-up',
      'This needs the search index. Set up your Worker in Settings, Search index.',
      'open-search-settings'
    );
  }

  if (/Cloudflare Access login required|cloudflareaccess\.com/i.test(raw)) {
    return out(
      'cf-access',
      'Your search server is behind Cloudflare Access and wants a sign-in. Open the Worker URL once in this browser, or add the Access service token in Settings.',
      'open-search-settings'
    );
  }

  if (/needs permission for|access (to that server )?was not granted|missing host permission/i.test(raw)) {
    return out('permission', 'ChapterMind needs your permission to reach that server.', 'grant-access');
  }

  if (/Refused to build cut|does not match (the )?video|transcript (guard|verification|mismatch)|belong to a different video/i.test(raw)) {
    return out(
      'transcript-mismatch',
      "The captions loaded don't match this video, so nothing was changed. Refresh the transcript and try again.",
      'refresh-transcript'
    );
  }

  if (/Transcript is empty|No (captions\/)?transcript|no captions/i.test(raw)) {
    return out('no-transcript', 'No transcript is loaded for this video yet.', 'refresh-transcript');
  }

  if (/\b429\b|rate limit|too many requests|requests\/minute|(daily|paid) (free )?(limit|cap) reached|cooling down/i.test(raw)) {
    return out(
      'rate-limit',
      'The AI provider is limiting requests right now. Wait a minute and retry, or pick another model.',
      'retry'
    );
  }

  if (/\b40[13]\b|rejected (the|this) (API )?key|unauthori[sz]ed|forbidden|invalid (api )?key|bad credentials/i.test(raw)) {
    if (isSearchSource(raw)) {
      return out(
        'auth-search',
        'Your search server rejected the API key. Check it in Settings, Search index.',
        'open-search-settings'
      );
    }
    if (isGithubSource(raw)) {
      return out('auth-github', 'GitHub rejected the token. Check it in Settings, Library and sync.');
    }
    return out(
      'auth-ai',
      'The AI provider rejected the key. Check or reconnect it in Settings, AI engine.',
      'open-ai-settings'
    );
  }

  if (/\b402\b|insufficient (credits|balance)|negative balance/i.test(raw)) {
    return out(
      'credits',
      'The AI account is out of credits. Top it up, or switch to a free model in Settings, AI engine.',
      'open-ai-settings'
    );
  }

  if (/timed out|timeout|AbortError|deadline exceeded/i.test(raw)) {
    return out(
      'timeout',
      'The request took too long and was stopped. Retry; free models are sometimes slow.',
      'retry'
    );
  }

  if (/Failed to fetch|NetworkError|network error|net::ERR_|ERR_(INTERNET|NAME|CONNECTION)|ECONNREFUSED|Load failed/i.test(raw)) {
    return out("network", "Couldn't reach the server. Check your connection and retry.", 'retry');
  }

  if (/invalid JSON|strict JSON|parse .*JSON|not valid JSON|Unexpected token|JSON\.parse|returned an empty (completion|response)|JSON must be an object/i.test(raw)) {
    return out(
      'invalid-json',
      "The model replied in a format ChapterMind couldn't read. Retry, or pick a different model.",
      'retry'
    );
  }

  if (/Receiving end does not exist|Could not establish connection|message port closed/i.test(raw)) {
    return out('lost-tab', 'Lost contact with the YouTube tab. Reload that tab (F5) and try again.');
  }

  const passthrough = raw.length > MAX_PASSTHROUGH ? `${raw.slice(0, MAX_PASSTHROUGH - 1)}…` : raw;
  return out('unknown', passthrough);
}
