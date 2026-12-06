import { describe, expect, it } from 'vitest';
import {
  buildLocalNoveltyFallback,
  findRelatedKeptEntries,
  parseNoveltyDiffResponse,
} from '../src/shared/novelty';
import type { KnowledgeEntry } from '../src/shared/types';

function makeEntry(videoId: string, title: string, tldr: string, entityName: string): KnowledgeEntry {
  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title,
    channelName: 'AI Channel',
    channelUrl: '',
    durationSec: 600,
    savedAt: 1000,
    updatedAt: 1000,
    aiProviderUsed: 'openrouter',
    tldr,
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [{ text: tldr, timestampSec: 42 }],
    entities: [{ name: entityName, type: 'model', note: tldr, timestampSec: 42 }],
    tags: ['ai'],
    cleanedTranscript: [],
  };
}

describe('What is new to me? novelty comparator', () => {
  it('finds related kept Library videos by entity and lexical overlap', () => {
    const kb = [
      makeEntry('v1', 'Claude Code Benchmark Review', 'Tests Claude Code token savings on SWE-bench', 'Claude Code'),
      makeEntry('v2', 'Sourdough Bread Baking Guide', 'Fermentation hydration and Dutch oven crust', 'Sourdough'),
    ];
    const related = findRelatedKeptEntries(
      { videoId: 'v3', title: 'Claude Code Retry Overhead Live Demo', channelName: 'Dev' },
      [{ startSec: 10, durationSec: 5, text: 'Benchmarking Claude Code on SWE-bench monorepos' }],
      kb
    );
    expect(related).toHaveLength(1);
    expect(related[0]?.videoId).toBe('v1');
  });

  it('parses AI novelty diff with contradictions, new demos, and repeats', () => {
    const raw = `\`\`\`json
{
  "noveltyScore": 65,
  "items": [
    {
      "kind": "already_covered",
      "title": "Announcement recap",
      "timestampSec": 0,
      "endSec": 180,
      "thisQuote": "Claude Code launches with 94% savings",
      "kbVideoId": "v1",
      "kbTitle": "Claude Code Benchmark Review",
      "kbTimestampSec": 42,
      "kbQuote": "Tests Claude Code token savings on SWE-bench",
      "verdict": "Already covered in KB"
    },
    {
      "kind": "contradiction",
      "title": "Higher retry token cost",
      "timestampSec": 420,
      "endSec": 510,
      "thisQuote": "Retry loops cost 2.1x more tokens on real repos",
      "kbVideoId": "v1",
      "kbTitle": "Claude Code Benchmark Review",
      "kbTimestampSec": 42,
      "kbQuote": "Claimed 94% savings with zero retries",
      "verdict": "Contradicts kept benchmark"
    }
  ]
}
\`\`\``;
    const report = parseNoveltyDiffResponse(raw, 'v3', 900, [], 40);
    expect(report.noveltyScore).toBe(65);
    expect(report.items).toHaveLength(2);
    expect(report.items[0]?.kind).toBe('already_covered');
    expect(report.items[1]?.kind).toBe('contradiction');
    expect(report.items[1]?.kbTimestampSec).toBe(42);
  });

  it('provides a deterministic local fallback when no AI key is used', () => {
    const kb = [
      makeEntry('v1', 'Claude Code Benchmark Review', 'Claude Code SWE-bench token savings overview', 'Claude Code'),
    ];
    const report = buildLocalNoveltyFallback(
      { videoId: 'v3', url: '', title: 'Claude Code Deep Dive', channelName: 'Dev', channelUrl: '', durationSec: 600, description: '' },
      [
        { id: 'c1', title: 'Claude Code SWE-bench token savings overview', startTime: 0, endTime: 180, source: 'youtube' },
        { id: 'c2', title: 'Live Demo of AST Profiler', startTime: 180, endTime: 400, source: 'youtube' },
      ],
      [],
      kb,
      1
    );
    expect(report.items.some((i) => i.kind === 'already_covered')).toBe(true);
    expect(report.items.some((i) => i.kind === 'new_demo')).toBe(true);
  });
});
