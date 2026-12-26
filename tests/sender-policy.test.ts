import { describe, expect, it } from 'vitest';
import {
  AI_BRIDGE_ALLOWED,
  classifySender,
  evaluateSenderPolicy,
  isExpectedHeadlessSender,
  isMessageAllowed,
  toBridgeTaskView,
  YOUTUBE_ALLOWED,
} from '../src/shared/sender-policy';
import type { BridgeTask } from '../src/shared/types';

const RUNTIME_ID = 'abcdefghijklmnop';
const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}/`;

const panel = { id: RUNTIME_ID, url: `${EXT_ORIGIN}sidepanel.html` };
const youtube = {
  id: RUNTIME_ID,
  url: 'https://www.youtube.com/watch?v=abc',
  origin: 'https://www.youtube.com',
  tab: { id: 7 },
};
const chatgpt = { id: RUNTIME_ID, url: 'https://chatgpt.com/c/1', origin: 'https://chatgpt.com', tab: { id: 9 } };

describe('classifySender', () => {
  it('treats only chrome-extension:// pages of this extension as extension pages', () => {
    expect(classifySender(panel, EXT_ORIGIN)).toEqual({ kind: 'extension' });
    // The same page opened in a tab is still an extension page (the browser sets url/origin).
    expect(classifySender({ ...panel, tab: { id: 3 } }, EXT_ORIGIN)).toEqual({ kind: 'extension' });
    // A content script reports the web page's origin, so an extension-looking url alone is not enough.
    expect(
      classifySender({ ...panel, origin: 'https://evil.example', tab: { id: 3 } }, EXT_ORIGIN)
    ).toEqual({ kind: 'unknown' });
    // Another extension's page is not ours.
    expect(classifySender({ id: RUNTIME_ID, url: 'chrome-extension://other/x.html' }, EXT_ORIGIN)).toEqual({
      kind: 'unknown',
    });
    // Prefix trick: chrome-extension://<id>evil/ must not match.
    expect(classifySender({ id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}evil/x` }, EXT_ORIGIN)).toEqual({
      kind: 'unknown',
    });
  });

  it('maps content-script origins to youtube / ai-bridge(provider)', () => {
    expect(classifySender(youtube, EXT_ORIGIN)).toEqual({ kind: 'youtube' });
    expect(classifySender(chatgpt, EXT_ORIGIN)).toEqual({ kind: 'ai-bridge', provider: 'chatgpt' });
    expect(classifySender({ id: RUNTIME_ID, url: 'https://claude.ai/new', tab: { id: 1 } }, EXT_ORIGIN)).toEqual({
      kind: 'ai-bridge',
      provider: 'claude',
    });
    expect(
      classifySender({ id: RUNTIME_ID, origin: 'https://gemini.google.com', tab: { id: 1 } }, EXT_ORIGIN)
    ).toEqual({ kind: 'ai-bridge', provider: 'gemini' });
    expect(classifySender({ id: RUNTIME_ID, origin: 'https://evil.example', tab: { id: 1 } }, EXT_ORIGIN)).toEqual({
      kind: 'unknown',
    });
  });
});

describe('isMessageAllowed (S-9)', () => {
  it('blocks the AI bridge from queue and settings writes', () => {
    const bridge = { kind: 'ai-bridge', provider: 'chatgpt' } as const;
    expect(isMessageAllowed(bridge, 'QUEUE_ADD')).toBe(false);
    expect(isMessageAllowed(bridge, 'SETTINGS_SAVE')).toBe(false);
    expect(isMessageAllowed(bridge, 'SETTINGS_GET')).toBe(false);
    expect(isMessageAllowed(bridge, 'GET_BRIDGE_TASK')).toBe(true);
    expect(isMessageAllowed(bridge, 'IMPORT_BRIDGE_RESPONSE')).toBe(true);
  });

  it('blocks YouTube from bridge messages and panel-only messages', () => {
    const yt = { kind: 'youtube' } as const;
    expect(isMessageAllowed(yt, 'GET_BRIDGE_TASK')).toBe(false);
    expect(isMessageAllowed(yt, 'IMPORT_BRIDGE_RESPONSE')).toBe(false);
    expect(isMessageAllowed(yt, 'KB_DELETE')).toBe(false);
    expect(isMessageAllowed(yt, 'KB_LIST')).toBe(false);
    expect(isMessageAllowed(yt, 'QUEUE_ADD')).toBe(true);
    expect(isMessageAllowed(yt, 'HEADLESS_TRANSCRIPT_CAPTURED')).toBe(true);
  });

  it('keeps unsaved analyses (full entry with transcript) extension-page only', () => {
    expect(YOUTUBE_ALLOWED.has('GET_EPHEMERAL')).toBe(false);
    expect(isMessageAllowed({ kind: 'youtube' }, 'GET_EPHEMERAL')).toBe(false);
    expect(isMessageAllowed({ kind: 'extension' }, 'GET_EPHEMERAL')).toBe(true);
    for (const t of ['KEEP_EPHEMERAL', 'DISCARD_EPHEMERAL', 'ANALYZE_EPHEMERAL'] as const) {
      expect(isMessageAllowed({ kind: 'youtube' }, t)).toBe(false);
    }
  });

  it('persisted job messages (#23) are for extension pages only; JOB_UPDATED is a broadcast', () => {
    for (const type of ['JOB_START', 'JOBS_GET', 'CANCEL_JOB'] as const) {
      expect(isMessageAllowed({ kind: 'youtube' }, type)).toBe(false);
      expect(isMessageAllowed({ kind: 'ai-bridge', provider: 'claude' }, type)).toBe(false);
      expect(isMessageAllowed({ kind: 'unknown' }, type)).toBe(false);
      expect(isMessageAllowed({ kind: 'extension' }, type)).toBe(true);
    }
    expect(evaluateSenderPolicy({ type: 'JOB_START', kind: 'rag-index-all' }, youtube, RUNTIME_ID, EXT_ORIGIN).action).toBe(
      'reject'
    );
    expect(evaluateSenderPolicy({ type: 'JOB_UPDATED', job: {} }, panel, RUNTIME_ID, EXT_ORIGIN).action).toBe('ignore');
  });

  it('LIMITS_GET (Limits tab) is for extension pages only', () => {
    expect(YOUTUBE_ALLOWED.has('LIMITS_GET')).toBe(false);
    expect(AI_BRIDGE_ALLOWED.has('LIMITS_GET')).toBe(false);
    expect(isMessageAllowed({ kind: 'youtube' }, 'LIMITS_GET')).toBe(false);
    expect(isMessageAllowed({ kind: 'ai-bridge', provider: 'gemini' }, 'LIMITS_GET')).toBe(false);
    expect(isMessageAllowed({ kind: 'unknown' }, 'LIMITS_GET')).toBe(false);
    expect(isMessageAllowed({ kind: 'extension' }, 'LIMITS_GET')).toBe(true);
    expect(evaluateSenderPolicy({ type: 'LIMITS_GET' }, youtube, RUNTIME_ID, EXT_ORIGIN).action).toBe('reject');
    expect(evaluateSenderPolicy({ type: 'LIMITS_GET' }, chatgpt, RUNTIME_ID, EXT_ORIGIN).action).toBe('reject');
    expect(evaluateSenderPolicy({ type: 'LIMITS_GET' }, panel, RUNTIME_ID, EXT_ORIGIN)).toEqual({
      action: 'handle',
      context: { kind: 'extension' },
    });
  });

  it('allow-lists are disjoint and unknown senders get nothing', () => {
    for (const t of AI_BRIDGE_ALLOWED) expect(YOUTUBE_ALLOWED.has(t)).toBe(false);
    expect(isMessageAllowed({ kind: 'unknown' }, 'SETTINGS_GET')).toBe(false);
    expect(isMessageAllowed({ kind: 'extension' }, 'KB_DELETE')).toBe(true);
  });
});

describe('evaluateSenderPolicy', () => {
  it('ignores foreign extensions, malformed messages and side-panel broadcasts', () => {
    expect(evaluateSenderPolicy({ type: 'KB_LIST' }, { ...panel, id: 'other' }, RUNTIME_ID, EXT_ORIGIN).action).toBe(
      'ignore'
    );
    expect(evaluateSenderPolicy(null, panel, RUNTIME_ID, EXT_ORIGIN).action).toBe('ignore');
    expect(evaluateSenderPolicy({ type: 42 }, panel, RUNTIME_ID, EXT_ORIGIN).action).toBe('ignore');
    expect(evaluateSenderPolicy({ type: 'QUEUE_UPDATED' }, panel, RUNTIME_ID, EXT_ORIGIN).action).toBe('ignore');
  });

  it('rejects panel-only messages from content scripts and handles allowed ones', () => {
    const rejected = evaluateSenderPolicy({ type: 'QUEUE_ADD' }, chatgpt, RUNTIME_ID, EXT_ORIGIN);
    expect(rejected.action).toBe('reject');
    expect(evaluateSenderPolicy({ type: 'KB_DELETE' }, youtube, RUNTIME_ID, EXT_ORIGIN).action).toBe('reject');
    expect(evaluateSenderPolicy({ type: 'QUEUE_ADD' }, youtube, RUNTIME_ID, EXT_ORIGIN)).toEqual({
      action: 'handle',
      context: { kind: 'youtube' },
    });
    expect(evaluateSenderPolicy({ type: 'KB_DELETE' }, panel, RUNTIME_ID, EXT_ORIGIN)).toEqual({
      action: 'handle',
      context: { kind: 'extension' },
    });
  });
});

describe('toBridgeTaskView (S-9)', () => {
  it('drops meta, transcript, tab id and matched ids', () => {
    const task: BridgeTask = {
      id: 'bridge-1',
      chatTabId: 9,
      kind: 'analyze_video',
      provider: 'claude',
      prompt: 'PROMPT',
      createdAt: 5,
      videoId: 'v1',
      tabId: 12,
      meta: {
        videoId: 'v1',
        url: 'https://www.youtube.com/watch?v=v1',
        title: 'Title',
        channelName: 'Chan',
        channelUrl: '',
        durationSec: 10,
        description: 'private description',
      },
      cleanedTranscript: [{ startSec: 0, durationSec: 1, text: 'secret transcript' }],
      sponsorBlockCount: 1,
      sponsorTimeStrippedSec: 3,
      matchedVideoIds: ['a'],
    };
    const view = toBridgeTaskView(task);
    expect(view).toEqual({
      id: 'bridge-1',
      kind: 'analyze_video',
      provider: 'claude',
      prompt: 'PROMPT',
      createdAt: 5,
      title: 'Title',
      meta: { title: 'Title' },
    });
    expect(JSON.stringify(view)).not.toContain('secret transcript');
    expect(toBridgeTaskView(null)).toBeNull();
  });
});

describe('isExpectedHeadlessSender (S-10)', () => {
  it('only accepts the tab opened for the capture', () => {
    expect(isExpectedHeadlessSender(5, 5)).toBe(true);
    expect(isExpectedHeadlessSender(5, 6)).toBe(false);
    expect(isExpectedHeadlessSender(5, undefined)).toBe(false);
    expect(isExpectedHeadlessSender(undefined, 5)).toBe(false);
  });
});
