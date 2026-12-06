import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RagSearchHit } from '../src/shared/rag-client';
import type { TranscriptCue } from '../src/shared/types';
import {
  NOVELTY_RAG_DEFAULTS,
  NoveltyDeadlineError,
  bestForeignHit,
  buildNoveltyWindows,
  buildRagNoveltyReport,
  capQuery,
  classifyNoveltyWindows,
  hitsLackSimilarity,
  mergeNoveltySpans,
  runBoundedSearches,
  searchableWindows,
  type NoveltyWindow,
} from '../src/shared/novelty-rag';

const T = NOVELTY_RAG_DEFAULTS.knownThreshold;
const M = NOVELTY_RAG_DEFAULTS.margin;

function cues(n: number, step = 10, dur = 8.5): TranscriptCue[] {
  return Array.from({ length: n }, (_, i) => ({
    startSec: 3.2 + i * step,
    durationSec: dur,
    text: `sentence number ${i} talks about something rather specific and long enough`,
  }));
}

function hit(videoId: string, similarity: number | null, extra: Partial<RagSearchHit['chunk']> = {}, score = 0.01): RagSearchHit {
  return {
    score,
    vectorRank: 1,
    keywordRank: null,
    similarity,
    chunk: {
      id: `${videoId}:tx:${extra.startSec ?? 0}`,
      videoId,
      title: `Kept ${videoId}`,
      channelName: 'c',
      kind: 'transcript',
      startSec: 42.5,
      endSec: 100,
      category: '',
      tags: [],
      text: `kept text from ${videoId}`,
      ...extra,
    },
  };
}

function win(index: number, startSec: number, endSec: number): NoveltyWindow {
  return { index, startSec, endSec, text: `w${index}`, query: `w${index}` };
}

describe('buildNoveltyWindows', () => {
  it('uses exact cue boundaries and never overlaps', () => {
    const w = buildNoveltyWindows(cues(18)); // 3.2 .. 181.7
    expect(w.length).toBe(3);
    expect(w[0]!.startSec).toBe(3.2);
    expect(w[0]!.endSec).toBeCloseTo(3.2 + 50 + 8.5, 6); // cues 0..5
    expect(w[1]!.startSec).toBeCloseTo(63.2, 6);
    expect(w[2]!.endSec).toBeCloseTo(3.2 + 170 + 8.5, 6);
    for (let i = 1; i < w.length; i++) expect(w[i]!.startSec).toBeGreaterThanOrEqual(w[i - 1]!.startSec);
  });

  it('caps the window count at maxQueries by growing the window', () => {
    const w = buildNoveltyWindows(cues(600), { maxQueries: 10 }); // ~100 minutes
    expect(w.length).toBeLessThanOrEqual(10);
    expect(w[w.length - 1]!.endSec).toBeCloseTo(3.2 + 5990 + 8.5, 6);
  });

  it('caps query length at a word boundary', () => {
    const w = buildNoveltyWindows(cues(6), { maxQueryChars: 100 });
    expect(w[0]!.query.length).toBeLessThanOrEqual(100);
    expect(w[0]!.text.length).toBeGreaterThan(100);
    expect(capQuery('aaa bbb ccc', 7)).toBe('aaa bbb');
  });

  it('returns nothing for an empty transcript and filters tiny windows from search', () => {
    expect(buildNoveltyWindows([])).toEqual([]);
    const ws = [win(0, 0, 5), { ...win(1, 5, 10), query: 'x'.repeat(50) }];
    expect(searchableWindows(ws).map((w) => w.index)).toEqual([1]);
  });
});

describe('classifyNoveltyWindows', () => {
  it('excludes hits from the same video', () => {
    const out = classifyNoveltyWindows([win(0, 0, 60)], [[hit('cur', 0.99), hit('other', 0.5)]], 'cur');
    expect(out[0]!.verdict).toBe('new');
    expect(out[0]!.similarity).toBe(0.5);
    expect(bestForeignHit([hit('cur', 0.99)], 'cur')).toBeNull();
  });

  it('threshold edge: exactly the threshold is known, just below is new', () => {
    const out = classifyNoveltyWindows(
      [win(0, 0, 60), win(1, 200, 260)],
      [[hit('a', T)], [hit('b', T - 0.0001)]],
      'cur'
    );
    expect(out[0]!.verdict).toBe('known');
    expect(out[0]!.knownFrom).toEqual({ videoId: 'a', title: 'Kept a', startSec: 42.5 });
    expect(out[1]!.verdict).toBe('new');
    expect(out[1]!.knownFrom).toBeUndefined();
  });

  it('margin: a borderline window is known only next to a strong window from the same video', () => {
    const border = T - M / 2;
    const ws = [win(0, 0, 60), win(1, 60, 120), win(2, 120, 180), win(3, 180, 240)];
    const out = classifyNoveltyWindows(
      ws,
      [[hit('a', 0.9)], [hit('a', border)], [hit('b', border)], [hit('c', T - M - 0.01)]],
      'cur'
    );
    expect(out.map((w) => w.verdict)).toEqual(['known', 'known', 'new', 'new']);
  });

  it('treats keyword-only hits (null similarity) and missing hits as new', () => {
    const out = classifyNoveltyWindows([win(0, 0, 60), win(1, 60, 120)], [[hit('a', null)], undefined], 'cur');
    expect(out.map((w) => w.verdict)).toEqual(['new', 'new']);
    expect(out[1]!.similarity).toBe(0);
  });

  it('prefers transcript chunks on equal similarity for exact timestamps', () => {
    const best = bestForeignHit(
      [hit('a', 0.9, { kind: 'overview', startSec: 0, id: 'a:ov' }), hit('a', 0.9, { kind: 'transcript', startSec: 77, id: 'a:tx' })],
      'cur'
    );
    expect(best?.chunk.startSec).toBe(77);
  });
});

describe('hitsLackSimilarity (older Worker detection)', () => {
  it('is true when there are hits but none has a numeric similarity', () => {
    const { similarity: _s, ...noField } = hit('a', 0.9);
    void _s;
    expect(hitsLackSimilarity([[noField as RagSearchHit], undefined, []])).toBe(true);
    expect(hitsLackSimilarity([[hit('a', null)], [noField as RagSearchHit]])).toBe(true);
  });

  it('is false when any hit has a numeric similarity, or when there are no hits', () => {
    expect(hitsLackSimilarity([[hit('a', null)], [hit('b', 0.2)]])).toBe(false);
    expect(hitsLackSimilarity([[], undefined])).toBe(false);
    expect(hitsLackSimilarity([])).toBe(false);
  });
});

describe('mergeNoveltySpans + report', () => {
  it('merges adjacent windows with exact start/end and splits on source video', () => {
    const ws = [win(0, 3.2, 61.7), win(1, 63.2, 121.7), win(2, 123.2, 181.7), win(3, 183.2, 241.7), win(4, 243.2, 300.4)];
    const classified = classifyNoveltyWindows(
      ws,
      [[hit('a', 0.9, { startSec: 50 })], [hit('a', 0.95, { startSec: 30 })], [hit('b', 0.85)], [], []],
      'cur'
    );
    const spans = mergeNoveltySpans(classified);
    expect(spans.map((s) => [s.verdict, s.startSec, s.endSec, s.windowCount])).toEqual([
      ['known', 3.2, 121.7, 2],
      ['known', 123.2, 181.7, 1],
      ['new', 183.2, 300.4, 2],
    ]);
    expect(spans[0]!.knownFrom?.startSec).toBe(30); // earliest kept timestamp
    expect(spans[0]!.similarity).toBe(0.95);

    const report = buildRagNoveltyReport({
      meta: { videoId: 'cur', title: 'Cur', durationSec: 301 },
      spans,
      comparedCount: 7,
    });
    expect(report.method).toBe('search-index');
    expect(report.comparedCount).toBe(7);
    expect(report.matchedVideos.map((v) => v.videoId)).toEqual(['a', 'b']);
    expect(report.items[0]).toMatchObject({
      kind: 'already_covered',
      timestampSec: 3.2,
      endSec: 121.7,
      kbVideoId: 'a',
      kbTimestampSec: 30,
      knownFrom: { videoId: 'a', startSec: 30 },
    });
    expect(report.items[2]!.kind).toBe('new_insight');
    const total = 121.7 - 3.2 + (181.7 - 123.2) + (300.4 - 183.2);
    expect(report.noveltyScore).toBe(Math.round(((300.4 - 183.2) / total) * 100));
  });

  it('empty spans → 100% new', () => {
    const r = buildRagNoveltyReport({ meta: { videoId: 'x', title: 't', durationSec: 0 }, spans: [], comparedCount: 0 });
    expect(r.noveltyScore).toBe(100);
    expect(r.items).toEqual([]);
  });
});

describe('runBoundedSearches', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps at most N in flight and preserves order', async () => {
    let inFlight = 0;
    let peak = 0;
    const res = await runBoundedSearches(
      Array.from({ length: 10 }, (_, i) => `q${i}`),
      async (q) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight -= 1;
        return q.toUpperCase();
      },
      { concurrency: 4, deadlineMs: 5000 }
    );
    expect(peak).toBe(4);
    expect(res).toEqual(Array.from({ length: 10 }, (_, i) => `Q${i}`));
  });

  it('rejects on the first error', async () => {
    await expect(
      runBoundedSearches(['a', 'b'], async (q) => {
        if (q === 'b') throw new Error('boom');
        return q;
      }, { concurrency: 2, deadlineMs: 1000 })
    ).rejects.toThrow('boom');
  });

  it('rejects with NoveltyDeadlineError when the deadline passes', async () => {
    vi.useFakeTimers();
    const p = runBoundedSearches(['a'], () => new Promise<string>(() => {}), { concurrency: 4, deadlineMs: 100 });
    const assertion = expect(p).rejects.toBeInstanceOf(NoveltyDeadlineError);
    await vi.advanceTimersByTimeAsync(101);
    await assertion;
  });

  it('resolves immediately for no queries', async () => {
    expect(await runBoundedSearches([], async () => 1, { concurrency: 4, deadlineMs: 10 })).toEqual([]);
  });
});
