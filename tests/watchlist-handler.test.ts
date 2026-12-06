import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionSettings, KnowledgeEntry } from '../src/shared/types';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { evaluateSenderPolicy, isMessageAllowed } from '../src/shared/sender-policy';

const h = vi.hoisted(() => ({
  entries: [] as unknown[],
  signature: '0:0',
  getAll: vi.fn(),
  settings: {} as Record<string, unknown>,
}));

vi.mock('../src/shared/kb-storage', () => ({
  getAllEntries: async () => {
    h.getAll();
    return h.entries;
  },
  getLibrarySignature: async () => h.signature,
}));

vi.mock('../src/background/services/settings-store', () => ({
  loadSettings: async () => h.settings,
}));

import { watchlistHandlers, resetWatchlistIndexCache, getWatchlistLibraryIndex } from '../src/background/handlers/watchlist';

function entry(over: Partial<KnowledgeEntry>): KnowledgeEntry {
  return {
    videoId: 'glm00000001',
    url: '',
    title: 'GLM 5.4 Release',
    channelName: 'c',
    channelUrl: '',
    durationSec: 1,
    savedAt: Date.now(),
    updatedAt: Date.now(),
    aiProviderUsed: 't',
    tldr: 'TLDR TEXT',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [{ name: 'GLM 5.4', type: 'model', note: '', timestampSec: 0 }],
    tags: [],
    cleanedTranscript: [{ startSec: 0, endSec: 1, text: 'SECRET TRANSCRIPT' }] as unknown as KnowledgeEntry['cleanedTranscript'],
    ...over,
  };
}

const EXTENSION_CTX = { sender: {}, senderContext: { kind: 'extension' }, fromExtensionPage: true, bridgeProvider: undefined };
const YOUTUBE_CTX = {
  sender: { tab: { id: 7 }, url: 'https://www.youtube.com/' },
  senderContext: { kind: 'youtube' },
  fromExtensionPage: false,
  bridgeProvider: undefined,
};

function score(videos: unknown, ctx: unknown = EXTENSION_CTX) {
  return watchlistHandlers.WATCHLIST_SCORE({ type: 'WATCHLIST_SCORE', videos } as never, ctx as never);
}

beforeEach(() => {
  resetWatchlistIndexCache();
  h.getAll.mockClear();
  h.entries = [entry({})];
  h.signature = '1:100';
  h.settings = {
    ...DEFAULT_SETTINGS,
    topicsCare: ['coding agents'],
    topicsIgnore: ['crypto'],
    githubToken: 'ghp_secret',
    apiKey: 'sk-secret',
  } satisfies ExtensionSettings;
});

describe('WATCHLIST_SCORE handler', () => {
  it('scores a batch and returns only level / topics / reason / related titles', async () => {
    const res = await score([
      { videoId: 'aaaaaaaaaaa', title: 'Top coding agents', channelName: 'x' },
      { videoId: 'bbbbbbbbbbb', title: 'Crypto coding agents' },
      { videoId: 'ccccccccccc', title: 'GLM 5.4 is wrong?' },
      { videoId: 'ddddddddddd', title: 'Pasta' },
    ]);
    expect(res.ok).toBe(true);
    expect(res.enabled).toBe(true);
    expect(res.scores.aaaaaaaaaaa!.level).toBe('match');
    expect(res.scores.bbbbbbbbbbb!.level).toBe('ignored');
    expect(res.scores.ccccccccccc).toEqual({
      level: 'match',
      matchedTopics: [],
      reason: 'May update what you saved: GLM 5.4 Release',
      relatedTitles: ['GLM 5.4 Release'],
      mayUpdate: true,
    });
    expect(res.scores.ddddddddddd!.level).toBe('none');
    const json = JSON.stringify(res);
    for (const leak of ['SECRET TRANSCRIPT', 'TLDR TEXT', 'ghp_secret', 'sk-secret', 'glm00000001']) {
      expect(json).not.toContain(leak);
    }
  });

  it('gives the YouTube content script only generic, non-identifying reasons', async () => {
    h.settings = { ...h.settings, topicsIgnore: ['secret hobby'] };
    const videos = [
      { videoId: 'aaaaaaaaaaa', title: 'Top coding agents', channelName: 'x' },
      { videoId: 'bbbbbbbbbbb', title: 'secret hobby coding agents' },
      { videoId: 'ccccccccccc', title: 'GLM 5.4 is wrong?' },
      { videoId: 'ddddddddddd', title: 'Pasta' },
    ];
    const res = await score(videos, YOUTUBE_CTX);
    expect(res.scores.aaaaaaaaaaa).toEqual({
      level: 'match',
      matchedTopics: [],
      reason: 'Matches your topics',
      relatedTitles: [],
      mayUpdate: false,
    });
    expect(res.scores.bbbbbbbbbbb).toEqual({
      level: 'ignored',
      matchedTopics: [],
      reason: 'Skip topic',
      relatedTitles: [],
      mayUpdate: false,
    });
    expect(res.scores.ccccccccccc).toEqual({
      level: 'match',
      matchedTopics: [],
      reason: 'May update something in your Library',
      relatedTitles: [],
      mayUpdate: true,
    });
    expect(res.scores.ddddddddddd!.level).toBe('none');
    const json = JSON.stringify(res);
    for (const leak of ['GLM 5.4 Release', 'coding agents', 'secret hobby', 'You saved']) {
      expect(json).not.toContain(leak);
    }
    // Missing context is treated as untrusted too.
    const noCtx = await watchlistHandlers.WATCHLIST_SCORE({ type: 'WATCHLIST_SCORE', videos } as never, undefined as never);
    expect(JSON.stringify(noCtx)).not.toContain('GLM 5.4 Release');

    // Extension pages keep the full detail.
    const full = await score(videos);
    expect(full.scores.ccccccccccc!.reason).toBe('May update what you saved: GLM 5.4 Release');
    expect(full.scores.aaaaaaaaaaa!.matchedTopics).toEqual(['coding agents']);
  });

  it('caps the batch at 50 and drops invalid items', async () => {
    const videos = Array.from({ length: 70 }, (_, i) => ({ videoId: `v${String(i).padStart(10, '0')}`, title: 't' }));
    const res = await score([...videos, { videoId: '../../etc', title: 'x' }]);
    expect(Object.keys(res.scores)).toHaveLength(50);
    expect(await score('not an array')).toEqual({ ok: true, enabled: true, scores: {} });
  });

  it('reports enabled:false when the watchlistBadges setting is off', async () => {
    h.settings = { ...h.settings, watchlistBadges: false };
    const res = await score([{ videoId: 'aaaaaaaaaaa', title: 'coding agents' }]);
    expect(res.enabled).toBe(false);
  });

  it('caches the Library index by version stamp and rebuilds when the Library changes', async () => {
    await score([{ videoId: 'aaaaaaaaaaa', title: 'GLM 5.4 talk' }]);
    await score([{ videoId: 'aaaaaaaaaaa', title: 'GLM 5.4 talk' }]);
    expect(h.getAll).toHaveBeenCalledTimes(1);

    h.entries = [];
    h.signature = '0:200';
    const res = await score([{ videoId: 'aaaaaaaaaaa', title: 'GLM 5.4 talk' }]);
    expect(h.getAll).toHaveBeenCalledTimes(2);
    expect(res.scores.aaaaaaaaaaa!.level).toBe('none');
  });

  it('concurrent requests share one index build', async () => {
    await Promise.all([getWatchlistLibraryIndex(), getWatchlistLibraryIndex(), getWatchlistLibraryIndex()]);
    expect(h.getAll).toHaveBeenCalledTimes(1);
  });

  it('does not read the Library for an empty batch', async () => {
    await score([]);
    expect(h.getAll).not.toHaveBeenCalled();
  });
});

describe('WATCHLIST_SCORE sender policy', () => {
  const RID = 'ext';
  const EXT = 'chrome-extension://ext';
  const msg = { type: 'WATCHLIST_SCORE', videos: [] };

  it('is allowed from the YouTube content script and extension pages', () => {
    expect(isMessageAllowed({ kind: 'youtube' }, 'WATCHLIST_SCORE')).toBe(true);
    expect(isMessageAllowed({ kind: 'extension' }, 'WATCHLIST_SCORE')).toBe(true);
    expect(
      evaluateSenderPolicy(msg, { id: RID, url: 'https://www.youtube.com/', origin: 'https://www.youtube.com', tab: { id: 1 } }, RID, EXT)
        .action
    ).toBe('handle');
  });

  it('is rejected from AI-site bridges and unknown origins', () => {
    expect(isMessageAllowed({ kind: 'ai-bridge', provider: 'claude' }, 'WATCHLIST_SCORE')).toBe(false);
    expect(
      evaluateSenderPolicy(msg, { id: RID, url: 'https://evil.example/', origin: 'https://evil.example', tab: { id: 1 } }, RID, EXT)
        .action
    ).toBe('reject');
  });
});
