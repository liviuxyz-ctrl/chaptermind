import { describe, expect, it } from 'vitest';
import {
  analyzeMessageType,
  emptyEphemeralStore,
  getEphemeral,
  isEphemeralEntry,
  markEphemeral,
  normalizeEphemeralStore,
  putEphemeral,
  removeEphemeral,
  unmarkEphemeral,
  type EphemeralStore,
} from '../src/shared/ephemeral-analysis';
import { DEFAULT_SETTINGS, type KnowledgeEntry } from '../src/shared/types';

function entry(videoId: string, extra: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: `T ${videoId}`,
    channelName: 'C',
    channelUrl: '',
    durationSec: 100,
    savedAt: 1,
    updatedAt: 1,
    aiProviderUsed: 'x',
    tldr: 't',
    chapters: [],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [],
    entities: [],
    tags: [],
    cleanedTranscript: [],
    ...extra,
  };
}

describe('ephemeral entry marking', () => {
  it('marks and unmarks without changing anything else', () => {
    const e = entry('a', { tldr: 'hello' });
    const m = markEphemeral(e);
    expect(m.ephemeral).toBe(true);
    expect(isEphemeralEntry(m)).toBe(true);
    expect(isEphemeralEntry(e)).toBe(false);
    expect(e).not.toHaveProperty('ephemeral');
    const back = unmarkEphemeral(m);
    expect(back).toEqual(e);
    expect(back).not.toHaveProperty('ephemeral');
  });
});

describe('ephemeral session store', () => {
  it('puts, gets and removes by videoId', () => {
    let s = putEphemeral(emptyEphemeralStore(), markEphemeral(entry('a')), 10).store;
    expect(getEphemeral(s, 'a')?.videoId).toBe('a');
    expect(getEphemeral(s, 'b')).toBeNull();
    const r = removeEphemeral(s, 'a');
    expect(r.removed).toBe(true);
    s = r.store;
    expect(getEphemeral(s, 'a')).toBeNull();
    expect(removeEphemeral(s, 'a').removed).toBe(false);
  });

  it('replaces an existing videoId and moves it to newest', () => {
    let s: EphemeralStore = emptyEphemeralStore();
    s = putEphemeral(s, markEphemeral(entry('a', { tldr: 'old' })), 1).store;
    s = putEphemeral(s, markEphemeral(entry('b')), 2).store;
    s = putEphemeral(s, markEphemeral(entry('a', { tldr: 'new' })), 3).store;
    expect(s.records.map((r) => r.videoId)).toEqual(['b', 'a']);
    expect(getEphemeral(s, 'a')?.tldr).toBe('new');
  });

  it('caps the store and evicts the oldest first', () => {
    let s: EphemeralStore = emptyEphemeralStore();
    const evicted: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = putEphemeral(s, markEphemeral(entry(`v${i}`)), i, 3);
      s = r.store;
      evicted.push(...r.evicted);
    }
    expect(s.records.map((r) => r.videoId)).toEqual(['v2', 'v3', 'v4']);
    expect(evicted).toEqual(['v0', 'v1']);
  });

  it('default cap is 20', () => {
    let s: EphemeralStore = emptyEphemeralStore();
    for (let i = 0; i < 25; i++) s = putEphemeral(s, markEphemeral(entry(`v${i}`)), i).store;
    expect(s.records).toHaveLength(20);
    expect(s.records[0]!.videoId).toBe('v5');
  });

  it('normalizes untrusted storage contents', () => {
    expect(normalizeEphemeralStore(undefined)).toEqual({ records: [] });
    expect(normalizeEphemeralStore({ records: 'x' })).toEqual({ records: [] });
    const good = { videoId: 'a', storedAt: 5, entry: markEphemeral(entry('a')) };
    const s = normalizeEphemeralStore({
      records: [
        null,
        { videoId: 'b', storedAt: 1, entry: entry('b') }, // not marked ephemeral
        { videoId: 'c', storedAt: 2, entry: markEphemeral(entry('other')) }, // id mismatch
        { videoId: 'd', storedAt: 'x', entry: markEphemeral(entry('d')) },
        good,
      ],
    });
    expect(s.records).toEqual([good]);
    const many = { records: Array.from({ length: 4 }, (_, i) => ({ videoId: `v${i}`, storedAt: i, entry: markEphemeral(entry(`v${i}`)) })) };
    expect(normalizeEphemeralStore(many, 2).records.map((r) => r.videoId)).toEqual(['v2', 'v3']);
  });
});

describe('analyzeSavesByDefault', () => {
  it('defaults to true so Analyze keeps saving', () => {
    expect(DEFAULT_SETTINGS.analyzeSavesByDefault).toBe(true);
    expect(analyzeMessageType(DEFAULT_SETTINGS)).toBe('ANALYZE_VIDEO_API');
    expect(analyzeMessageType({})).toBe('ANALYZE_VIDEO_API');
    expect(analyzeMessageType({ analyzeSavesByDefault: false })).toBe('ANALYZE_EPHEMERAL');
  });
});
