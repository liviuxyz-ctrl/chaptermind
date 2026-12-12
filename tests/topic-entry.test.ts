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
      let started!: () => void;
      const saving = new Promise<void>(resolve => { started = resolve; });
      const edit = createTopicEditor(async () => structuredClone(current), async patch => {
        if (++calls === 1) {
          started();
          await held;
          if (fail) throw new Error('Rejected save');
        }
        Object.assign(current, patch);
      });
      const add = { list, add: 'New entry, More entries' };
      const remove = { list, remove: prior };
      const pending = edit(first === 'add' ? add : remove);
      const next = edit(first === 'add' ? remove : add);
      await saving;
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

describe('Independent panels editing shared settings', () => {
  it.each(['topicsCare', 'topicsIgnore'] as const)('retains a concurrent addition to %s', async list => {
    const stored = { topicsCare: ['Old'], topicsIgnore: [] as string[] };
    const panel = () => createTopicEditor(async () => structuredClone(stored), async patch => {
      await Promise.resolve();
      Object.assign(stored, patch);
    });
    const first = panel(), second = panel();
    await Promise.all([
      first({ list: 'topicsCare', add: 'Blue hour, Warm evening' }),
      second({ list, add: 'Sea glass' }),
    ]);
    expect(stored.topicsCare).toContain('Blue hour');
    expect(stored[list]).toContain('Sea glass');
    await Promise.all([
      first({ list: 'topicsCare', remove: 'Old' }),
      second({ list, add: 'Violet orchard' }),
    ]);
    expect(stored.topicsCare).not.toContain('Old');
    expect(stored[list]).toContain('Violet orchard');
    await Promise.all([
      second({ list: 'topicsCare', add: 'Pear tree' }),
      first({ quickIgnore: 'Legacy, unsplit' }),
    ]);
    expect(stored.topicsIgnore).toContain('Legacy, unsplit');
    expect(stored.topicsCare).toContain('Pear tree');
  });
});

describe('Chapter actions and Settings share the topic lock', () => {
  const chapter = { id: 'one', title: 'Garden fruit', startTime: 0, endTime: 150, source: 'youtube' as const };

  it.each(['ignored', 'cared'] as const)('keeps a simultaneous %s change with unrelated topics', async action => {
    const current = { topicsCare: ['Pines'], topicsIgnore: ['Snow'], topicsAllow: ['Sunlight'] };
    const panel = () => createTopicEditor(async () => structuredClone(current), async patch => {
      await Promise.resolve();
      Object.assign(current, patch);
    });
    const settings = panel(), now = panel();
    await Promise.all([
      settings({ list: 'topicsCare', add: 'Blue hour, Warm evening' }),
      now({ chapter, action }),
    ]);
    const care = action === 'cared' ? ['Garden fruit'] : [];
    expect(current).toEqual({
      topicsCare: ['Pines', 'Blue hour', 'Warm evening', ...care],
      topicsIgnore: action === 'ignored' ? ['Snow', 'Garden fruit'] : ['Snow'],
      topicsAllow: ['Sunlight', ...care],
    });
    await expect(now({ chapter, action })).rejects.toThrow('changed');
    await Promise.all([
      now({ chapter, action: action === 'cared' ? 'cleared' : 'unignored', matchedTopic: 'Garden fruit' }),
      settings({ list: 'topicsIgnore', add: 'Frost' }),
    ]);
    expect(current.topicsCare).toEqual(['Pines', 'Blue hour', 'Warm evening']);
    expect(current.topicsIgnore).toEqual(['Snow', 'Frost']);
  });

  it('refuses to remove a different matching topic after a peer edit', async () => {
    const now = createTopicEditor(async () => ({ topicsCare: ['Garden'], topicsIgnore: [] }),
      async () => { throw new Error('unexpected save'); });
    await expect(now({ chapter, action: 'cleared', matchedTopic: 'Garden fruit' })).rejects.toThrow('changed');
  });
});
