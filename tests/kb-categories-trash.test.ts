import { describe, expect, it } from 'vitest';
import {
  collectTagCounts,
  editedTags,
  exportEntryToMarkdown,
  getActiveEntries,
  getExpiredTrashIds,
  getTrashedEntries,
  matchesCategoryFilter,
  normalizeCategoryPath,
  normalizeTag,
  searchKnowledgeBase,
} from '../src/shared/kb-storage';
import { parseAiAnalysisResponse } from '../src/shared/prompts';
import type { EntityType, KnowledgeEntry } from '../src/shared/types';
import { S } from '../src/sidepanel/strings';

function makeEntry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId: 'v1',
    url: 'https://www.youtube.com/watch?v=v1',
    title: 'Sample Video',
    channelName: 'Channel',
    channelUrl: '',
    durationSec: 300,
    savedAt: 1000,
    updatedAt: 2000,
    aiProviderUsed: 'gemini:gemini-2.5-flash',
    tldr: 'Summary text',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...overrides,
  };
}

describe('Library Categories and 30-day Recycle Bin', () => {
  it('offers every analysis type in the filter menu and scopes companies by category and tag', () => {
    const types: EntityType[] = ['model', 'tool', 'repo', 'paper', 'company', 'concept'];
    expect(Object.keys(S.entityLabels)).toEqual(['all', ...types]);
    expect(S.entityLabels.company).toBe('Companies');
    const entries = types.map(type => makeEntry({
      videoId: type, category: 'Research', tags: ['language'],
      entities: [{ name: 'Topic', type, note: 'Mentioned in the talk', timestampSec: 26 }],
    }));
    for (const type of types) {
      expect(searchKnowledgeBase(entries, '', type).map(match => match.entry.videoId)).toEqual([type]);
    }
    expect(searchKnowledgeBase(entries, 'topic', 'company', 'Research', 'language')).toHaveLength(1);
    expect(searchKnowledgeBase(entries, '', 'company', 'Elsewhere')).toHaveLength(0);
    expect(searchKnowledgeBase(entries, '', 'company', 'Research', 'other')).toHaveLength(0);
    expect(searchKnowledgeBase(entries, '', 'all')).toHaveLength(entries.length);
  });

  it('separates active vs trashed entries and detects expired >30d trash items', () => {
    const now = 100 * 86_400_000;
    const active = makeEntry({ videoId: 'a1', category: 'Work' });
    const recentTrash = makeEntry({ videoId: 't-recent', trashedAt: now - 5 * 86_400_000 });
    const oldTrash = makeEntry({ videoId: 't-old', trashedAt: now - 31 * 86_400_000 });

    const all = [active, recentTrash, oldTrash];
    expect(getActiveEntries(all).map((e) => e.videoId)).toEqual(['a1']);
    expect(getTrashedEntries(all).map((e) => e.videoId)).toEqual(['t-recent', 't-old']);
    expect(getExpiredTrashIds(all, 30, now)).toEqual(['t-old']);
  });

  it('filters Knowledge Base search by category (including uncategorized) and exports YAML category', () => {
    const workEntry = makeEntry({ videoId: 'w1', title: 'Kubernetes Tuning', category: 'Work' });
    const aiEntry = makeEntry({ videoId: 'ai1', title: 'Claude Agents', category: 'AI & Tech' });
    const uncatEntry = makeEntry({ videoId: 'u1', title: 'Misc Notes' });

    const list = [workEntry, aiEntry, uncatEntry];
    expect(searchKnowledgeBase(list, '', 'all', 'Work').map((r) => r.entry.videoId)).toEqual(['w1']);
    expect(
      searchKnowledgeBase(list, '', 'all', 'uncategorized').map((r) => r.entry.videoId)
    ).toEqual(['u1']);
    expect(searchKnowledgeBase(list, 'claude', 'all', 'Work')).toHaveLength(0);

    const md = exportEntryToMarkdown(workEntry);
    expect(md).toContain('category: "Work"');
  });

  it('preserves imported and generated names when adding or removing unrelated tags', () => {
    const tags = ['large language models', 'AI & Tech', 'învățare', '学習', 'first, second', 'x'.repeat(60)];
    expect(editedTags(tags, [...tags, '#New Topic', 'new-topic'])).toEqual([...tags, 'new-topic']);
    expect(editedTags(tags, tags.slice(1))).toEqual(tags.slice(1));
    expect(editedTags(tags, ['large-language-models', ...tags])).toEqual(tags);
    expect(editedTags(tags, [])).toEqual([]);
  });

  it('supports hierarchical categories, tag filtering, tag counts, and AI auto-categorization', () => {
    expect(normalizeCategoryPath(' AI & Tech /  Coding Agents ')).toBe('AI & Tech / Coding Agents');
    expect(matchesCategoryFilter('AI & Tech / Coding Agents', 'AI & Tech')).toBe(true);
    expect(matchesCategoryFilter('AI & Tech', 'AI & Tech / Coding Agents')).toBe(false);
    expect(normalizeTag('#Coding Agents!')).toBe('coding-agents');

    const parentEntry = makeEntry({
      videoId: 'p1',
      category: 'AI & Tech',
      tags: ['llm', 'ai-news'],
    });
    const childEntry = makeEntry({
      videoId: 'c1',
      category: 'AI & Tech / Coding Agents',
      tags: ['coding-agents', 'llm'],
    });
    const list = [parentEntry, childEntry];

    expect(searchKnowledgeBase(list, '', 'all', 'AI & Tech').map((r) => r.entry.videoId)).toEqual([
      'p1',
      'c1',
    ]);
    expect(
      searchKnowledgeBase(list, '', 'all', 'AI & Tech / Coding Agents').map((r) => r.entry.videoId)
    ).toEqual(['c1']);
    expect(searchKnowledgeBase(list, '', 'all', 'all', 'coding-agents').map((r) => r.entry.videoId)).toEqual([
      'c1',
    ]);
    expect(collectTagCounts(list)).toEqual([
      { tag: 'llm', count: 2 },
      { tag: 'ai-news', count: 1 },
      { tag: 'coding-agents', count: 1 },
    ]);

    const parsed = parseAiAnalysisResponse(
      '```json\n{"tldr":"Great video","category":"ai & tech / coding agents","chapters":[],"detectedSponsors":[],"keyTakeaways":[],"entities":[],"tags":["agents"]}\n```',
      300,
      ['Work', 'AI & Tech / Coding Agents']
    );
    expect(parsed.category).toBe('AI & Tech / Coding Agents');
  });
});
