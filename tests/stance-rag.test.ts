import { describe, expect, it } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { buildEntryChunks, computeEntryContentHash } from '../src/shared/chunker';
import { buildKbQuestionPrompt } from '../src/shared/prompts';
import { buildRagQuestionPrompt, type RagSearchHit } from '../src/shared/rag-client';
import {
  DEFAULT_SPACES,
  filterAndWeightRagHits,
  filterEntriesForSpaceAndStance,
} from '../src/shared/spaces';

function makeEntry(overrides: Partial<KnowledgeEntry>): KnowledgeEntry {
  return {
    videoId: 'vid1',
    url: 'https://www.youtube.com/watch?v=vid1',
    title: 'Sample Video',
    channelName: 'Sample Channel',
    channelUrl: 'https://www.youtube.com/@sample',
    durationSec: 600,
    savedAt: 1000,
    updatedAt: 2000,
    aiProviderUsed: 'openrouter',
    tldr: 'A concise summary of the talk.',
    chapters: [{ id: 'c1', title: 'Core Idea', startTime: 0, endTime: 300, source: 'ai' }],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [{ text: 'Verify everything deterministically.', timestampSec: 120 }],
    entities: [],
    tags: ['agents'],
    cleanedTranscript: [],
    ...overrides,
  };
}

describe('stance-aware RAG & Space isolation', () => {
  it('excludes stance=exclude entries from chunk generation and RAG hits (0x weight)', () => {
    const excluded = makeEntry({ videoId: 'bad1', title: 'Low Signal Hype', stance: 'exclude' });
    expect(buildEntryChunks(excluded)).toEqual([]);

    const adopted = makeEntry({ videoId: 'good1', title: 'Factory Engineering', spaceId: 'dev', stance: 'adopt' });
    const disagreed = makeEntry({
      videoId: 'bDeg7BJWVFU',
      title: 'Chad Fowler: Throw Away the Code',
      spaceId: 'dev',
      stance: 'disagree',
      myTake: 'Too abstract; real prod systems need readable code + tests.',
    });
    const finance = makeEntry({ videoId: 'fin1', title: 'SpaceX Merger Math', spaceId: 'finance' });

    const all = [excluded, adopted, disagreed, finance];
    const devScoped = filterEntriesForSpaceAndStance(all, { spaceId: 'dev', spaces: DEFAULT_SPACES });
    expect(devScoped.map((e) => e.videoId)).toEqual(['good1', 'bDeg7BJWVFU']);

    const entryMap = new Map(all.map((e) => [e.videoId, e]));
    const rawHits: RagSearchHit[] = [
      { chunk: { id: 'bad1:ov:0', videoId: 'bad1', title: 'Low Signal Hype', channelName: 'X', kind: 'overview', startSec: 0, endSec: 60, category: '', tags: [], text: 'hype' }, score: 0.99, vectorRank: 1, keywordRank: 1 },
      { chunk: { id: 'fin1:ov:0', videoId: 'fin1', title: 'SpaceX Merger Math', channelName: 'X', kind: 'overview', startSec: 0, endSec: 60, category: '', tags: [], text: '3.848x' }, score: 0.95, vectorRank: 2, keywordRank: 2 },
      { chunk: { id: 'bDeg7BJWVFU:ov:0', videoId: 'bDeg7BJWVFU', title: 'Chad Fowler', channelName: 'AI Native Dev', kind: 'overview', startSec: 550, endSec: 600, category: '', tags: [], text: 'throw away code' }, score: 0.8, vectorRank: 3, keywordRank: 3 },
      { chunk: { id: 'good1:ov:0', videoId: 'good1', title: 'Factory Engineering', channelName: 'Warp', kind: 'overview', startSec: 200, endSec: 260, category: '', tags: [], text: 'factory loop' }, score: 0.7, vectorRank: 4, keywordRank: 4 },
    ];

    const weighted = filterAndWeightRagHits(rawHits, entryMap, { spaceId: 'dev', spaces: DEFAULT_SPACES });
    expect(weighted.map((h) => h.chunk.videoId)).toEqual(['good1', 'bDeg7BJWVFU']);
    expect(weighted[0]!.score).toBeGreaterThan(weighted[1]!.score);
  });

  it('tags disagree entries as counter-examples and drops exclude entries in prompts', () => {
    const excluded = makeEntry({ videoId: 'bad1', title: 'Ignored Hype', stance: 'exclude' });
    const disagreed = makeEntry({
      videoId: 'bDeg7BJWVFU',
      title: 'Chad Fowler: Throw Away the Code',
      stance: 'disagree',
      myTake: 'Production systems need readable code + tests.',
    });
    const adopted = makeEntry({
      videoId: 'fac1',
      title: 'Factory Engineering',
      stance: 'adopt',
      myTake: 'Great end-to-end loop.',
    });

    const kbPrompt = buildKbQuestionPrompt('Should we throw away code?', [excluded, disagreed, adopted]);
    expect(kbPrompt).not.toContain('Ignored Hype');
    expect(kbPrompt).toContain('User Stance: ADOPT');
    expect(kbPrompt).toContain('User Stance: DISAGREE (Counter-example only');
    expect(kbPrompt).toContain('Production systems need readable code + tests.');
    // Adopted entry appears before Disagreed entry
    expect(kbPrompt.indexOf('Factory Engineering')).toBeLessThan(kbPrompt.indexOf('Chad Fowler'));

    const entryMap = new Map([excluded, disagreed, adopted].map((e) => [e.videoId, e]));
    const hits: RagSearchHit[] = [
      { chunk: { id: 'bad1:ov:0', videoId: 'bad1', title: 'Ignored Hype', channelName: 'X', kind: 'overview', startSec: 0, endSec: 10, category: '', tags: [], text: 'nope' }, score: 1, vectorRank: 1, keywordRank: 1 },
      { chunk: { id: 'bDeg7BJWVFU:ov:0', videoId: 'bDeg7BJWVFU', title: 'Chad Fowler', channelName: 'AI Native Dev', kind: 'overview', startSec: 550, endSec: 600, category: '', tags: [], text: 'throw away code' }, score: 0.8, vectorRank: 3, keywordRank: 3 },
    ];
    const ragPrompt = buildRagQuestionPrompt('Should we throw away code?', hits, entryMap);
    expect(ragPrompt).not.toContain('Ignored Hype');
    expect(ragPrompt).toContain('USER STANCE: DISAGREE');
    expect(ragPrompt).toContain('Production systems need readable code + tests.');
  });

  it('preserves legacy content hash when new fields are absent and changes hash when stance changes', async () => {
    const base = makeEntry({ videoId: 'hash1' });
    const h1 = await computeEntryContentHash(base);
    const h2 = await computeEntryContentHash({ ...base, stance: 'disagree', myTake: 'disagreed' });
    expect(h1).not.toBe(h2);
  });
});

it('keeps removed assignments out of scoped Ask while retaining legacy and All Spaces access', () => {
  const orphan = makeEntry({ spaceId: 'removed', category: 'Stocks' });
  const legacy = makeEntry({ videoId: 'vid2', category: 'Stocks' });
  const entries = [orphan, legacy];
  const scope = { spaceId: 'finance', spaces: DEFAULT_SPACES };
  expect(filterEntriesForSpaceAndStance(entries, scope)).toEqual([legacy]);
  const hits = entries.map(({ videoId }) => ({ score: 1, chunk: { videoId } } as RagSearchHit));
  const map = new Map(entries.map(entry => [entry.videoId, entry]));
  expect(filterAndWeightRagHits(hits, map, scope).map(h => h.chunk.videoId)).toEqual([legacy.videoId]);
  expect(filterEntriesForSpaceAndStance(entries, { spaceId: 'all', spaces: DEFAULT_SPACES })).toEqual(entries);
  expect(filterEntriesForSpaceAndStance(entries)).toEqual(entries);
});
