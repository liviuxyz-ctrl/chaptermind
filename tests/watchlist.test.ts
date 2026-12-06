import { describe, expect, it } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { matchTopics } from '../src/shared/interests';
import {
  WATCHLIST_BATCH_MAX,
  WATCHLIST_LIMITS,
  buildWatchlistLibraryIndex,
  describeWatchlistBadge,
  normalizeForMatch,
  sanitizeWatchlistRequest,
  scoreVideoForWatchlist,
  toPageSafeWatchlistView,
  toWatchlistScoreView,
  type WatchlistOptions,
} from '../src/shared/watchlist';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function entry(over: Partial<KnowledgeEntry>): KnowledgeEntry {
  return {
    videoId: 'aaaaaaaaaaa',
    url: '',
    title: 'Saved video',
    channelName: 'Chan',
    channelUrl: '',
    durationSec: 600,
    savedAt: NOW - DAY,
    updatedAt: NOW - DAY,
    aiProviderUsed: 'test',
    tldr: 'tldr',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [{ startSec: 0, endSec: 1, text: 'SECRET TRANSCRIPT TEXT' }] as unknown as KnowledgeEntry['cleanedTranscript'],
    ...over,
  };
}

const glmEntry = entry({
  videoId: 'glm00000001',
  title: 'GLM 5.4 Release',
  savedAt: NOW - 3 * DAY,
  entities: [{ name: 'GLM 5.4', type: 'model', note: '', timestampSec: 0 }],
  tags: ['open-weights', 'chinese-labs'],
});
const glmEntry2 = entry({
  videoId: 'glm00000002',
  title: 'GLM 5.4 coding test',
  savedAt: NOW - 10 * DAY,
  entities: [{ name: 'GLM 5.4', type: 'model', note: '', timestampSec: 0 }],
});

function opts(over: Partial<WatchlistOptions> = {}): WatchlistOptions {
  return {
    topicsCare: ['coding agents', 'reasoning models'],
    topicsIgnore: ['crypto', 'image models'],
    libraryIndex: buildWatchlistLibraryIndex([glmEntry, glmEntry2], 'v1'),
    now: NOW,
    ...over,
  };
}

describe('matchTopics (interests.ts)', () => {
  it('returns every matching topic once, with aliases', () => {
    expect(matchTopics('midjourney v7 vs flux for coding agents', ['image models', 'coding agents', 'crypto'])).toEqual([
      'image models',
      'coding agents',
    ]);
    expect(matchTopics('anything', ['', '  '])).toEqual([]);
    expect(matchTopics('crypto news', ['Crypto', 'crypto'])).toEqual(['Crypto']);
  });
});

describe('scoreVideoForWatchlist: topics', () => {
  it('matches a care topic in the title', () => {
    const s = scoreVideoForWatchlist({ title: 'The best coding agents in 2026', channelName: 'X' }, opts());
    expect(s.level).toBe('match');
    expect(s.matchedTopics).toEqual(['coding agents']);
    expect(s.reason).toContain('Matches: coding agents');
  });

  it('matches a care topic through its singular form (alias expansion)', () => {
    const s = scoreVideoForWatchlist({ title: 'My favourite coding agent' }, opts());
    expect(s.level).toBe('match');
  });

  it('matches through semantic aliases (image models -> midjourney)', () => {
    const s = scoreVideoForWatchlist(
      { title: 'Midjourney v8 hands-on' },
      opts({ topicsCare: ['image models'], topicsIgnore: [] })
    );
    expect(s.level).toBe('match');
    expect(s.matchedTopics).toEqual(['image models']);
  });

  it('rule: an ignored topic wins over a care topic when both match, and the reason names both', () => {
    const s = scoreVideoForWatchlist({ title: 'Coding agents that trade crypto' }, opts());
    expect(s.level).toBe('ignored');
    expect(s.matchedTopics).toEqual(['crypto']);
    expect(s.reason).toBe('Skip topic: crypto; also matches coding agents');
  });

  it('ignored also wins over a Library match', () => {
    const s = scoreVideoForWatchlist({ title: 'GLM 5.4 makes crypto bots' }, opts());
    expect(s.level).toBe('ignored');
  });

  it('a care topic only in the description is a "maybe" (Mentions)', () => {
    const s = scoreVideoForWatchlist(
      { title: 'Weekly show #42', description: 'Today we talk about reasoning models and more' },
      opts({ libraryIndex: null })
    );
    expect(s.level).toBe('maybe');
    expect(s.reason).toBe('Mentions: reasoning models');
  });

  it('an ignored topic only in the description does not mute the video', () => {
    const s = scoreVideoForWatchlist(
      { title: 'Weekly show #42', description: 'sponsored by a crypto exchange' },
      opts({ libraryIndex: null })
    );
    expect(s.level).toBe('none');
  });

  it('chapter titles count as primary text', () => {
    const s = scoreVideoForWatchlist(
      { title: 'Weekly show #42', chapterTitles: ['Intro', 'Coding agents roundup'] },
      opts({ libraryIndex: null })
    );
    expect(s.level).toBe('match');
  });

  it('none when nothing matches', () => {
    const s = scoreVideoForWatchlist({ title: 'Cooking pasta at home', channelName: 'Chef' }, opts());
    expect(s).toEqual({ level: 'none', matchedTopics: [], relatedEntries: [], reason: '', mayUpdate: false });
  });
});

describe('scoreVideoForWatchlist: Library', () => {
  it('empty Library / null index: only topics count', () => {
    for (const libraryIndex of [null, buildWatchlistLibraryIndex([], 'empty')]) {
      const s = scoreVideoForWatchlist({ title: 'GLM 5.4 deep dive' }, opts({ libraryIndex }));
      expect(s.level).toBe('none');
      expect(s.relatedEntries).toEqual([]);
    }
  });

  it('a shared entity makes it "maybe" with a recency note counting saved videos', () => {
    const s = scoreVideoForWatchlist({ title: 'GLM 5.4 deep dive' }, opts());
    expect(s.level).toBe('maybe');
    expect(s.reason).toBe('You saved 2 videos about Glm 5.4 (latest 3 days ago)');
    expect(s.relatedEntries.map((r) => r.videoId)).toEqual(['glm00000001', 'glm00000002']);
    expect(s.relatedEntries[0]!.reason).toBe('Shares Glm 5.4');
    expect(s.mayUpdate).toBe(false);
  });

  it('update cue + entity in the title -> "may update what you saved", never "contradicts"', () => {
    const s = scoreVideoForWatchlist({ title: 'GLM 5.4 was WRONG about coding?' }, opts({ topicsCare: [] }));
    expect(s.level).toBe('match');
    expect(s.mayUpdate).toBe(true);
    expect(s.reason).toBe('May update what you saved: GLM 5.4 Release');
    expect(s.relatedEntries[0]!.reason).toMatch(/^May update: shares/);
    expect(JSON.stringify(s).toLowerCase()).not.toContain('contradict');
  });

  it('update cue without a shared entity in the title stays conservative', () => {
    const s = scoreVideoForWatchlist(
      { title: 'New update: everything changed', description: 'mentions GLM 5.4 briefly' },
      opts({ topicsCare: [] })
    );
    expect(s.mayUpdate).toBe(false);
    expect(s.level).toBe('maybe');
  });

  it('care match plus update cue mentions both', () => {
    const s = scoreVideoForWatchlist({ title: 'GLM 5.4 vs Claude for coding agents' }, opts());
    expect(s.level).toBe('match');
    expect(s.reason).toBe('Matches: coding agents · may update what you saved: GLM 5.4 Release');
  });

  it('entity matches need word boundaries ("glm 5.4" does not match "glm 5.45")', () => {
    const s = scoreVideoForWatchlist({ title: 'GLM 5.45 preview' }, opts({ topicsCare: [] }));
    expect(s.level).toBe('none');
  });

  it('two shared non-generic tags make an entry related; one tag or generic tags do not', () => {
    const idx = buildWatchlistLibraryIndex(
      [entry({ videoId: 'tag00000001', title: 'Tagged', tags: ['open-weights', 'chinese-labs', 'ai', 'llms'] })],
      'v'
    );
    expect(scoreVideoForWatchlist({ title: 'Open weights from chinese labs' }, opts({ libraryIndex: idx })).level).toBe(
      'maybe'
    );
    expect(scoreVideoForWatchlist({ title: 'Open weights explained' }, opts({ libraryIndex: idx })).level).toBe('none');
    expect(scoreVideoForWatchlist({ title: 'AI and LLMs today' }, opts({ libraryIndex: idx, topicsCare: [] })).level).toBe(
      'none'
    );
  });

  it('never reports the same video as related to itself', () => {
    const s = scoreVideoForWatchlist({ videoId: 'glm00000001', title: 'GLM 5.4 Release' }, opts());
    expect(s.relatedEntries.map((r) => r.videoId)).toEqual(['glm00000002']);
  });

  it('caps related entries at 3, strongest then newest first', () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      entry({
        videoId: `glm0000010${i}`,
        title: `GLM ${i}`,
        savedAt: NOW - i * DAY,
        entities: [{ name: 'GLM 5.4', type: 'model', note: '', timestampSec: 0 }],
      })
    );
    const s = scoreVideoForWatchlist({ title: 'GLM 5.4 test' }, opts({ libraryIndex: buildWatchlistLibraryIndex(many, 'v') }));
    expect(s.relatedEntries).toHaveLength(WATCHLIST_LIMITS.relatedEntries);
    expect(s.relatedEntries[0]!.videoId).toBe('glm00000100');
    expect(s.reason).toContain('You saved 6 videos about');
    expect(s.reason).toContain('latest today');
  });
});

describe('buildWatchlistLibraryIndex', () => {
  it('skips trashed entries, keeps only compact terms (no transcript / tldr)', () => {
    const idx = buildWatchlistLibraryIndex(
      [
        glmEntry,
        entry({ videoId: 'trash000001', trashedAt: NOW, entities: [{ name: 'Qwen', type: 'model', note: '', timestampSec: 0 }] }),
      ],
      'sig'
    );
    expect(idx.version).toBe('sig');
    expect(idx.items.map((i) => i.videoId)).toEqual(['glm00000001']);
    expect(JSON.stringify(idx)).not.toContain('SECRET TRANSCRIPT');
    expect(idx.items[0]!.tags).toEqual(['open weights', 'chinese labs']);
  });

  it('pulls model-like names out of key takeaways, ignoring "In 2024"-style phrases', () => {
    const idx = buildWatchlistLibraryIndex(
      [entry({ keyTakeaways: [{ text: 'In 2024 Qwen3 beat GPT-5 on SWE-bench, Step 3 matters', timestampSec: 0 }] })],
      'v'
    );
    expect(idx.items[0]!.entities).toEqual(['qwen3', 'gpt 5']);
  });

  it('is bounded: entry count and terms per entry', () => {
    const big = Array.from({ length: 700 }, (_, i) =>
      entry({
        videoId: `big${String(i).padStart(8, '0')}`,
        savedAt: i,
        entities: Array.from({ length: 60 }, (_, j) => ({ name: `Entity${j}x`, type: 'tool' as const, note: '', timestampSec: 0 })),
      })
    );
    const idx = buildWatchlistLibraryIndex(big, 'v');
    expect(idx.items).toHaveLength(WATCHLIST_LIMITS.indexEntries);
    expect(idx.items[0]!.savedAt).toBe(699);
    expect(idx.items[0]!.entities).toHaveLength(WATCHLIST_LIMITS.termsPerEntry);
  });
});

describe('bounds and determinism', () => {
  it('long inputs are truncated and the reason is capped', () => {
    const huge = 'word '.repeat(200_000);
    const s = scoreVideoForWatchlist(
      {
        title: `${'x'.repeat(10_000)} coding agents`,
        channelName: huge,
        description: `${huge} reasoning models`,
        chapterTitles: Array.from({ length: 10_000 }, () => huge),
        transcriptSample: huge,
      },
      opts({ topicsCare: Array.from({ length: 5000 }, (_, i) => `topic number ${i} with words`) })
    );
    // The care topic sits past the title bound, and the description match past its bound.
    expect(s.level).toBe('none');
    expect(s.reason.length).toBeLessThanOrEqual(WATCHLIST_LIMITS.reason);
  });

  it('caps matchedTopics and the reason length', () => {
    const topics = Array.from({ length: 20 }, (_, i) => `topic${i}`);
    const s = scoreVideoForWatchlist({ title: topics.join(' ') }, opts({ topicsCare: topics, topicsIgnore: [] }));
    expect(s.matchedTopics).toHaveLength(WATCHLIST_LIMITS.matchedTopics);
    expect(s.reason.length).toBeLessThanOrEqual(WATCHLIST_LIMITS.reason);
  });

  it('same input -> same output', () => {
    const a = scoreVideoForWatchlist({ title: 'GLM 5.4 vs coding agents' }, opts());
    const b = scoreVideoForWatchlist({ title: 'GLM 5.4 vs coding agents' }, opts());
    expect(a).toEqual(b);
  });

  it('normalizeForMatch keeps versions and pads with spaces', () => {
    expect(normalizeForMatch('GPT-5.1, Claude!')).toBe(' gpt 5.1 claude ');
    expect(normalizeForMatch('')).toBe(' ');
  });
});

describe('views, badges and request sanitising', () => {
  it('toWatchlistScoreView exposes only level, topics, reason, titles', () => {
    const view = toWatchlistScoreView(scoreVideoForWatchlist({ title: 'GLM 5.4 deep dive' }, opts()));
    expect(Object.keys(view).sort()).toEqual(['level', 'matchedTopics', 'mayUpdate', 'reason', 'relatedTitles']);
    expect(view.relatedTitles).toEqual(['GLM 5.4 Release', 'GLM 5.4 coding test']);
  });

  it('describeWatchlistBadge maps each level to a label, tone and explanatory title', () => {
    const base = { matchedTopics: [], relatedTitles: [], mayUpdate: false };
    expect(describeWatchlistBadge(null)).toBeNull();
    expect(describeWatchlistBadge({ ...base, level: 'none', reason: '' })).toBeNull();
    expect(
      describeWatchlistBadge({ ...base, level: 'match', matchedTopics: ['coding agents'], reason: 'Matches: coding agents' })
    ).toEqual({ label: '★ coding agents', tone: 'match', title: 'ChapterMind: Matches: coding agents' });
    expect(
      describeWatchlistBadge({ ...base, level: 'match', mayUpdate: true, reason: 'May update what you saved: GLM 5.4 Release' })
    ).toEqual({ label: 'May update', tone: 'update', title: 'ChapterMind: May update what you saved: GLM 5.4 Release' });
    expect(describeWatchlistBadge({ ...base, level: 'maybe', reason: '' })?.tone).toBe('maybe');
    expect(describeWatchlistBadge({ ...base, level: 'ignored', reason: 'Skip topic: crypto' })).toEqual({
      label: 'Skip topic',
      tone: 'ignored',
      title: 'ChapterMind: Skip topic: crypto',
    });
    expect(
      describeWatchlistBadge({ ...base, level: 'match', matchedTopics: ['a very long topic name indeed'], reason: 'x' })!.label
        .length
    ).toBeLessThanOrEqual(20);
  });

  it('toPageSafeWatchlistView strips topics, titles and Library detail; the badge still reads right', () => {
    const topicMatch = toWatchlistScoreView(scoreVideoForWatchlist({ title: 'coding agents GLM 5.4' }, opts()));
    expect(topicMatch.level).toBe('match');
    const safe = toPageSafeWatchlistView(topicMatch);
    expect(safe.matchedTopics).toEqual([]);
    expect(safe.relatedTitles).toEqual([]);
    expect(safe.reason).toMatch(/^(Matches your topics|May update something in your Library)$/);
    expect(JSON.stringify(safe)).not.toContain('GLM 5.4 Release');
    const base = { level: 'match' as const, matchedTopics: ['secret'], reason: 'Matches: secret', relatedTitles: ['T'] };
    expect(describeWatchlistBadge(toPageSafeWatchlistView({ ...base, mayUpdate: false }))).toEqual({
      label: '★ Your topic',
      tone: 'match',
      title: 'ChapterMind: Matches your topics',
    });
    expect(describeWatchlistBadge(toPageSafeWatchlistView({ ...base, mayUpdate: true }))?.label).toBe('May update');
    expect(toPageSafeWatchlistView({ ...base, level: 'ignored', mayUpdate: false }).reason).toBe('Skip topic');
    expect(toPageSafeWatchlistView({ ...base, level: 'maybe', mayUpdate: false }).reason).toBe('Related to your Library');
    expect(toPageSafeWatchlistView({ ...base, level: 'none', reason: '', mayUpdate: false }).reason).toBe('');
  });

  it('sanitizeWatchlistRequest validates ids, dedupes, trims and caps at 50', () => {
    expect(sanitizeWatchlistRequest('nope')).toEqual([]);
    const input = [
      { videoId: 'dQw4w9WgXcQ', title: '  Hello ', channelName: ' Rick ' },
      { videoId: 'dQw4w9WgXcQ', title: 'dup' },
      { videoId: 'bad id', title: 'x' },
      { videoId: 'abcdefghijk', title: '' },
      null,
      { videoId: 'abcdefghij1', title: 'y'.repeat(1000), channelName: 5 },
    ];
    const out = sanitizeWatchlistRequest(input);
    expect(out).toEqual([
      { videoId: 'dQw4w9WgXcQ', title: 'Hello', channelName: 'Rick' },
      { videoId: 'abcdefghij1', title: 'y'.repeat(WATCHLIST_LIMITS.title) },
    ]);
    const many = Array.from({ length: 80 }, (_, i) => ({ videoId: `vid${String(i).padStart(8, '0')}`, title: 't' }));
    expect(sanitizeWatchlistRequest(many)).toHaveLength(WATCHLIST_BATCH_MAX);
  });
});
