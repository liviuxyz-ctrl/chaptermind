import { describe, expect, it } from 'vitest';
import { addTopicList, matchTopics } from '../src/shared/interests';

describe('Settings topic entry', () => {
  const saved = {
    topicsCare: ['Earlier, single chip', 'C++', 'Dev tools'],
    topicsIgnore: ['Ranked search', 'Long form'],
  };

  it('adds priority phrases as distinct matches, preserving spelling, order and existing chips', () => {
    const patch = addTopicList(saved, 'topicsCare', '  Violet orchard, ORIGINAL , , violet ORCHARD, ranked search, c++ ,');
    expect(patch).toEqual({
      topicsCare: [...saved.topicsCare, 'Violet orchard', 'ORIGINAL', 'ranked search'],
      topicsIgnore: ['Long form'],
    });
    expect(matchTopics('a violet orchard', patch!.topicsCare)).toContain('Violet orchard');
    expect(matchTopics('synthetic original listing', patch!.topicsCare)).toContain('ORIGINAL');
    expect(saved.topicsCare).toHaveLength(3);
    expect(saved.topicsIgnore).toHaveLength(2);
  });

  it('moves each skip topic independently and retains punctuation inside a phrase', () => {
    expect(addTopicList(saved, 'topicsIgnore', 'Dev Tools, long form,  C++ , Q&A / hardware')).toEqual({
      topicsCare: ['Earlier, single chip'],
      topicsIgnore: ['Ranked search', 'Long form', 'Dev Tools', 'C++', 'Q&A / hardware'],
    });
  });

  it('leaves a single phrase intact and ignores blank submissions', () => {
    expect(addTopicList(saved, 'topicsCare', '  orbital mechanics ')?.topicsCare.at(-1)).toBe('orbital mechanics');
    expect(addTopicList(saved, 'topicsIgnore', ' , ,   ,')).toBeUndefined();
  });
});
