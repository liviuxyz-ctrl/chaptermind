import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { checkedPins, localTopics, planWatch, topicsVersion, watchIndex, watchPins } from '../src/shared/account-watch';

const video = 'aaaaaaaaaaa';
const one = { id: 'one', title: 'Topic', startSec: 1.125, endSec: 32 };
const complete = { topics: { revision: 1, settings: localTopics(DEFAULT_SETTINGS) }, pins: [{ video, revision: 1 }] };
const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const stamp = { revision: 2, hash: a };
const item = { scope: video, version: b, revision: 3, remoteHash: c, label: '' };

describe('topic and pin revision decisions', () => {
  it('distinguishes defaults, first upload, conflicts and tombstones', () => {
    expect(planWatch({ ...item, revision: 0 }, undefined, false, false)).toBe('upload');
    expect(planWatch(item, undefined, true, false)).toBe('download');
    expect(planWatch(item, undefined, false, false)).toBe('review');
    expect(planWatch({ ...item, version: c }, stamp, false, false)).toBe('equal');
    expect(planWatch({ ...item, version: a }, stamp, false, false)).toBe('download');
    expect(planWatch({ ...item, remoteHash: a }, stamp, false, false)).toBe('upload');
    expect(planWatch({ ...item, remoteHash: a }, stamp, true, false)).toBe('review');
    expect(planWatch({ ...item, remoteHash: a }, stamp, true, true)).toBe('upload');
    expect(planWatch({ ...item, remoteHash: a, scope: 'topics' }, stamp, true, false)).toBe('upload');
    expect(planWatch(item, stamp, false, true)).toBe('review');
  });

  it('only accepts either decision for precisely the reviewed local and account copies', () => {
    const choice = { ...item, keep: 'local' as const };
    expect(planWatch(item, stamp, false, false, choice)).toBe('upload');
    expect(planWatch(item, stamp, false, false, { ...choice, keep: 'remote' })).toBe('download');
    for (const diff of [{ revision: 4 }, { scope: 'topics' }, { version: a }, { remoteHash: a }])
      expect(planWatch(item, stamp, false, false, { ...choice, ...diff })).toBe('review');
    expect(() => planWatch({ ...item, revision: 1 }, stamp, false, false, choice)).toThrow();
    expect(() => planWatch({ ...item, revision: 2 }, stamp, false, false, choice)).toThrow();
  });

  it('canonicalizes only the four permitted settings, irrespective of provider or automation edits', async () => {
    const changed = { ...DEFAULT_SETTINGS, apiProvider: 'openrouter', autoSkipIgnoredChapters: false };
    expect(Object.keys(localTopics(changed)).sort()).toEqual(['hideIgnoredChapters', 'topicsAllow', 'topicsCare', 'topicsIgnore']);
    expect(await topicsVersion(changed)).toBe(await topicsVersion(DEFAULT_SETTINGS));
    const { topics, pins } = watchIndex(complete);
    expect(topics.settings).toEqual(localTopics(DEFAULT_SETTINGS));
    expect(pins.get(video)).toBe(1);
    expect(watchIndex({ topics: { revision: 0, settings: null }, pins: [] }).topics.settings).toBeNull();
    expect(watchPins({ video, revision: 2, spans: [one] }, video, 1).spans).toEqual([one]);
  });

  it('rejects unknown settings, invalid input and wrong account video responses before a write', () => {
    for (const extra of [{ autoSkipIgnoredChapters: true }, { topicsCare: ['Word', 'word'] }, { topicsCare: [''] },
        { hideIgnoredChapters: 0 }, { topicsAllow: ['A\u202eB'] }, { topicsIgnore: ['A'.repeat(121)] }])
      expect(() => watchIndex({ ...complete, topics: { revision: 1, settings: { ...complete.topics.settings, ...extra } } })).toThrow();
    for (const pins of [[{ ...complete.pins[0], video: 'v' }], [...complete.pins, ...complete.pins],
        [{ video, revision: 0 }], [{ video, revision: -1 }], [{ video, revision: 1.5 }]])
      expect(() => watchIndex({ ...complete, pins })).toThrow();
    for (const extra of [{ id: ' one' }, { startSec: null }, { endSec: Infinity }, { url: 'https://example.test' },
        { startSec: '1' }, { title: '' }, { endSec: 0 }, { endSec: 2 ** 31 }])
      expect(() => checkedPins([{ ...one, ...extra }])).toThrow();
    for (const extra of [{ id: 'different', startSec: 1.26 }, { startSec: 58, endSec: 99 }])
      expect(() => checkedPins([one, { ...one, ...extra }])).toThrow();
    expect(() => watchPins({ video, revision: 2, spans: [one] }, 'bbbbbbbbbbb', 1)).toThrow();
    expect(() => watchPins({ video, revision: 2, spans: [one] }, video, 3)).toThrow();
    expect(() => watchPins({ video, revision: 0, spans: [one] }, video, 0)).toThrow();
  });
});
