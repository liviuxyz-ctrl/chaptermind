import { describe, expect, it } from 'vitest';
import {
  buildLocalNoveltyFallback,
  buildNoveltyDiffPrompt,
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

  function prepared() {
    const saved = makeEntry('priorId0001', 'A benchmark', 'Previous conclusions', 'SWE-bench');
    saved.keyTakeaways = [
      { source: 'bookmark', text: 'Personal memo', timestampSec: 123 },
      { text: 'Unmarked notes', timestampSec: 80 },
      { source: 'analysis', text: 'Generated finding', timestampSec: 42.7 },
      { source: 'analysis', text: 'Outside the video', timestampSec: 900 },
    ];
    saved.myTake = 'My private opinion';
    const meta = { videoId: 'v3', url: '', title: 'Focus', channelName: 'Dev', channelUrl: '', durationSec: 900, description: '' };
    return buildNoveltyDiffPrompt(meta, [
      { id: 'a', title: 'Announcement', startTime: 0, endTime: 180, source: 'youtube' },
      { id: 'b', title: 'Retry costs', startTime: 420, endTime: 510, source: 'youtube' },
      { id: 'c', title: 'A final demo', startTime: 898, endTime: 910, source: 'youtube' },
    ], [], [saved, saved, { ...saved, videoId: 'trashed', trashedAt: 12 }, { ...saved, videoId: 'v3' }]);
  }

  it('only sends analysis-labelled takeaways and leaves actual Library references on the device', () => {
    const input = prepared();
    expect(input.prompt).toContain('Generated finding');
    for (const hidden of ['Personal memo','Unmarked notes','My private opinion','Outside the video','priorId0001'])
      expect(input.prompt).not.toContain(hidden);
    expect(input.matches).toHaveLength(1);
    expect(input.kept).toHaveLength(2);
  });

  it('resolves contradictions, new demos and repeats from the original evidence rather than generated links', () => {
    const extra = { timestampSec: 855, kbTimestampSec: 81, kbTitle: 'Wrong', kbVideoId: 'thirdParty0',
      thisQuote: 'Made up', kbQuote: 'Invented', endSec: 1900 };
    const rows = [
      { ...extra, kind:'already_covered', title:'Announcement recap', current:1, prior:1, verdict:'Already covered' },
      { ...extra, kind:'contradiction', title:'Higher retry cost', current:2, prior:2, verdict:'Contradicts the experiment' },
      { ...extra, kind:'new_demo', title:'New demo', current:3, verdict:'New demonstration' },
    ];
    const raw = JSON.stringify({ noveltyScore:65, items:rows });
    const report = parseNoveltyDiffResponse('```json\n' + raw + '\n```', prepared());
    expect(report.noveltyScore).toBe(65);
    expect(report.method).toBe('provider');
    expect(report.comparedCount).toBe(1);
    expect(report.items).toHaveLength(3);
    expect(report.items[0]).toMatchObject({ kind:'already_covered', timestampSec:0, endSec:180, kbQuote:'Previous conclusions' });
    expect(report.items[0]?.kbTimestampSec).toBeUndefined();
    expect(report.items[1]).toMatchObject({ kind:'contradiction', timestampSec:420, endSec:510, thisQuote:'Retry costs',
      kbVideoId:'priorId0001', kbTitle:'A benchmark', kbQuote:'Generated finding', kbTimestampSec:42 });
    expect(report.items[2]).toMatchObject({ kind:'new_demo', timestampSec:898, endSec:900 });
    expect(report.items[2]?.kbVideoId).toBeUndefined();
  });

  it('rejects unknown, missing and malformed references and incomplete comparison reports', () => {
    const input = prepared();
    const row = { kind:'contradiction', title:'A', current:1, prior:1, verdict:'B' };
    for (const fields of [{ current: 0 }, { current: 4 }, { current:'2' }, { current: 1.5 },
      { prior: null }, { prior: 3 }, { prior: -1 }, { kind: 'new_demo' }, { kind: 'other' }, { title:'' }])
      expect(() => parseNoveltyDiffResponse(JSON.stringify({ noveltyScore:40, items:[{...row,...fields}] }),input)).toThrow();
    for (const bad of [{}, { noveltyScore:0, items:[] }, { noveltyScore:120, items:[row] },
      { noveltyScore:50, items:Array(13).fill(row) }])
      expect(() => parseNoveltyDiffResponse(JSON.stringify(bad),input)).toThrow();
  });

  it('samples the whole transcript including the final cue when there are no chapters', () => {
    const transcript = Array.from({length:250}, (_,i) => ({startSec:i, durationSec:1, text:'Cue ' + i}));
    const input = buildNoveltyDiffPrompt(
      { videoId:'other', title:'Long video', durationSec:250, url:'', channelName:'', channelUrl:'', description:'' },
      [], transcript, [makeEntry('prior', 'Another video','Summary','Tool')]);
    expect(input.focus).toHaveLength(45);
    expect(input.focus[0]?.start).toBe(0);
    expect(input.focus[44]).toMatchObject({start:249, end:250, text:'Cue 249'});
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
