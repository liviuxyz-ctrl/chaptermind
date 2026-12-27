import { describe, expect, it } from 'vitest';
import {
  FRIENDLY_ACTION_LABELS,
  errorText,
  friendlyError,
  type FriendlyAction,
  type FriendlyErrorKind,
} from '../src/sidepanel/friendly-error';

const labels = { openrouter: 'OpenRouter', gemini: 'Gemini', custom: 'Local' };

// Raw strings are copied from the code paths that produce them (ai-client, openrouter,
// rag-client, background/index.ts, fetch-timeout, Chrome runtime).
const TABLE: Array<[string, FriendlyErrorKind, FriendlyAction | undefined]> = [
  ['No API key configured for openrouter. Add one in Settings or use Subscription mode.', 'no-key', 'open-ai-settings'],
  ['OpenRouter rejected the API key (HTTP 401). Check it at openrouter.ai/keys.', 'auth-ai', 'open-ai-settings'],
  ['OpenRouter rejected this API key (401). Create a new one at openrouter.ai/keys.', 'auth-ai', 'open-ai-settings'],
  ['Gemini API HTTP 403: {"error":{"status":"PERMISSION_DENIED"}}', 'auth-ai', 'open-ai-settings'],
  ['RAG /search HTTP 401: unauthorized', 'auth-search', 'open-search-settings'],
  ['GitHub API 401: Bad credentials', 'auth-github', undefined],
  ['OpenRouter rate limit reached (HTTP 429). {"error":{"message":"Rate limit exceeded: free-models-per-day"}}', 'rate-limit', 'retry'],
  ['Free models allow 20 requests/minute — try again in 12s.', 'rate-limit', 'retry'],
  ['Daily free limit reached (50/50). Resets at 02:00 (00:00 UTC).', 'rate-limit', 'retry'],
  ['OpenRouter rate limit hit — cooling down until 14:05.', 'rate-limit', 'retry'],
  ['AI API request timed out after 150s.', 'timeout', 'retry'],
  ['RAG search timed out after 20s.', 'timeout', 'retry'],
  ['Failed to fetch', 'network', 'retry'],
  ['TypeError: NetworkError when attempting to fetch resource.', 'network', 'retry'],
  [
    'Cloudflare Access login required: open your Worker URL in Brave once to sign in (so Brave stores the CF Access cookie), or add a Bypass rule for this Worker.',
    'cf-access',
    'open-search-settings',
  ],
  ['ChapterMind needs permission for https://rag.example.workers.dev — open Settings → Search index and click Save.', 'permission', 'grant-access'],
  ['Chrome access to that server was not granted (or the URL is not https / localhost).', 'permission', 'grant-access'],
  ['Refused to build cut: Transcript does not match video.', 'transcript-mismatch', 'refresh-transcript'],
  ['Transcript verification failed — refresh captions before cutting.', 'transcript-mismatch', 'refresh-transcript'],
  ['Transcript is empty — cannot run Deep Skip Scan.', 'no-transcript', 'refresh-transcript'],
  ['No captions/transcript available for this video.', 'no-transcript', 'refresh-transcript'],
  ['OpenRouter failed strict JSON validation after 3 model(s) (a, b, c).', 'invalid-json', 'retry'],
  ['Could not parse AI response as JSON: Unexpected token < in JSON at position 0', 'invalid-json', 'retry'],
  ['API returned an empty completion (meta-llama/llama-3.3-70b-instruct:free).', 'invalid-json', 'retry'],
  ['OpenRouter says the account has insufficient credits or a negative balance (HTTP 402).', 'credits', 'open-ai-settings'],
  ['Could not establish connection. Receiving end does not exist.', 'lost-tab', undefined],
];

describe('friendlyError mapping table', () => {
  it.each(TABLE)('%s', (raw, kind, action) => {
    const fe = friendlyError(new Error(raw), { labels });
    expect(fe.kind).toBe(kind);
    expect(fe.action).toBe(action);
    expect(fe.raw).toBe(raw);
    expect(fe.message.length).toBeGreaterThan(0);
    // The friendly message never leaks provider JSON.
    expect(fe.message).not.toMatch(/[{}]/);
  });

  it('names the provider the way the UI does for a missing key', () => {
    const fe = friendlyError('No API key configured for gemini.', { labels });
    expect(fe.message).toBe('No Gemini API key yet. Add one in Settings → AI engine.');
  });

  it('falls back to the provider id when no label is known', () => {
    expect(friendlyError('No API key configured for deepseek.').message).toMatch(/^No deepseek API key/);
  });

  it('passes unknown messages through, capped in length, without an action', () => {
    const fe = friendlyError(new Error('Add at least one category in Settings before auto-categorizing.'));
    expect(fe.kind).toBe('unknown');
    expect(fe.action).toBeUndefined();
    expect(fe.message).toBe('Add at least one category in Settings before auto-categorizing.');
    const long = friendlyError('x'.repeat(500));
    expect(long.message.length).toBeLessThanOrEqual(220);
    expect(long.message.endsWith('…')).toBe(true);
  });

  it('uses the fallback for empty or non-error values', () => {
    expect(friendlyError(undefined, { fallback: 'Analyze failed' }).message).toBe('Analyze failed');
    expect(friendlyError(new Error(''), { fallback: 'X' }).message).toBe('X');
    expect(friendlyError(null).message).toBe('Something went wrong.');
  });

  it('every action has a button label', () => {
    for (const [, , action] of TABLE) {
      if (action) expect(FRIENDLY_ACTION_LABELS[action]).toBeTruthy();
    }
  });
});

describe('errorText', () => {
  it('reads Error, string and message-bearing objects', () => {
    expect(errorText(new Error('a'))).toBe('a');
    expect(errorText('b')).toBe('b');
    expect(errorText({ message: 'c' })).toBe('c');
    expect(errorText(42)).toBe('');
  });
});
