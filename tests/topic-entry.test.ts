import { describe, expect, it } from 'vitest';
import { createTopicEditor } from '../src/sidepanel/topic-edits';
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

describe('Settings topic save order', () => {
  for (const list of ['topicsCare', 'topicsIgnore'] as const) {
    it.each([
      ['add', false],
      ['remove', false],
      ['add', true],
      ['remove', true],
    ] as const)('serializes ' + list + ' with %s first and first save failure %s', async (first, fail) => {
      const current = { topicsCare: ['Blue hour'], topicsIgnore: ['Legacy, unsplit'] };
      const prior = current[list][0]!;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let calls = 0;
      const edit = createTopicEditor(() => current, async patch => {
        if (++calls === 1) {
          await held;
          if (fail) throw new Error('Rejected save');
        }
        Object.assign(current, patch);
      });
      const add = { list, add: 'New entry, More entries' };
      const remove = { list, remove: prior };
      const pending = edit(first === 'add' ? add : remove);
      const next = edit(first === 'add' ? remove : add);
      await Promise.resolve();
      expect(calls).toBe(1);
      release();
      if (fail) await expect(pending).rejects.toThrow('Rejected save');
      else await pending;
      await next;
      expect(calls).toBe(2);
      expect(current[list]).toEqual([
        ...(fail && first === 'remove' ? [prior] : []),
        ...(!fail || first === 'remove' ? ['New entry', 'More entries'] : []),
      ]);
    });
  }
});
