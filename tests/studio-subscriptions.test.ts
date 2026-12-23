import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeEntry } from '../src/shared/types';
import { DEFAULT_SPACES } from '../src/shared/spaces';
import {
  type Subscription,
  channelUrl,
  emptySubscriptions,
  feedStatus,
  followedUrls,
  historyMatches,
  localDay,
  phrases,
  sameSubscription,
  subscriptionMatcher,
} from '../src/studio/subscription-model';
import { readSubscriptions, saveSubscriptions, subscriptionsKey } from '../src/studio/subscription-store';
import { savedVideo, searchSaved } from '../src/studio/subscription-search';
import { buildFeed, initialState } from '../src/studio/subscription-feed';
import { cueRows, videoRow } from '../src/studio/subscription-material';

const day = '2026-02-01';
const channel = { name: 'Signal Lab', url: 'https://www.youtube.com/@signallab' };
const rule: Subscription = { ...channel, id: 'r1', terms: 'Agents, Tool use', until: day };
const listRule: Subscription = {
  id: 'r2',
  url: '',
  name: 'Shortlist',
  terms: '',
  until: '',
  listId: 'shortlist',
};
const topic: Subscription = { id: 'r3', url: '', name: 'Agents', terms: 'Agents', until: '' };
const videoId = 'subsVideo01';

function entry(fields: Partial<KnowledgeEntry> = {}) {
  return savedVideo({
    videoId,
    url: 'https://www.youtube.com/watch?v=' + videoId,
    title: 'Coding agents at work',
    channelName: channel.name,
    channelUrl: channel.url,
    durationSec: 360,
    savedAt: 100,
    updatedAt: 100,
    aiProviderUsed: 'test',
    tldr: 'Collect evidence first.',
    chapters: [{ id: 'one', title: 'A minimal example', startTime: 0, endTime: 360, source: 'ai' }],
    aiSponsors: [],
    sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0,
    keyTakeaways: [{ text: 'Always rerun the test.', timestampSec: 42 }],
    entities: [],
    tags: [],
    cleanedTranscript: [{ startSec: 100, durationSec: 6, text: 'A canary in staging.' }],
    frameArtifacts: [
      { id: 'frame', summary: 'Slide', kind: 'diagram', timeSec: 52, text: 'Delivery flow', createdAt: 22 },
    ],
    myTake: 'Try this tomorrow.',
    knowledgeCards: [
      { id: 'card', kind: 't1', title: 'Small checks', body: 'Run it twice', code: 'npm test', ts: '0:20' },
    ],
    ...fields,
  });
}

describe('Studio subscriptions', () => {
  it('uses stable YouTube URLs and never treats arbitrary URLs or names as channels', () => {
    for (const raw of [
      '@SignalLab',
      '/@SignalLab',
      'youtube.com/@signalLAB',
      'http://m.youtube.com/@SignalLAB/videos/?a=1',
    ]) {
      expect(channelUrl(raw)).toBe(channel.url);
    }
    const id = 'UC' + 'aB'.repeat(11);
    expect(channelUrl('/channel/' + id)).toBe('https://www.youtube.com/channel/' + id);
    expect(channelUrl('https://youtube.com/@%E6%9C%88')).toBe('https://www.youtube.com/@月');
    for (const raw of [
      'Signal Lab',
      'https://youtube.com.evil.test/@abc',
      'https://bad@youtube.com/@abc',
      'https://youtube.com/watch?v=' + videoId,
      'javascript:alert(1)',
      'https://youtube.com/@abc%2Fbad',
      'https://youtube.com:8080/@channel',
      'https://youtube.com/@%xx',
      '/channel/UCBad',
    ]) {
      expect(channelUrl(raw)).toBe('');
    }
  });

  it('matches any phrase case-insensitively and includes the final local day', () => {
    const matches = subscriptionMatcher(rule, [], day);
    expect(localDay(new Date(2026, 1, 1, 23, 59))).toBe(day);
    expect(matches(entry())).toBe(true);
    expect(matches(entry({ title: 'TOOL USE' }))).toBe(true);
    expect(matches(entry({ title: 'Unrelated' }))).toBe(false);
    expect(matches(entry({ channelUrl: '@else' }))).toBe(false);
    expect(subscriptionMatcher(rule, [], '2026-02-02')(entry())).toBe(false);
    expect(subscriptionMatcher(topic, [], day)(entry({ channelUrl: '' }))).toBe(true);
    expect(subscriptionMatcher({ ...rule, terms: '' }, [], day)(entry({ title: 'Unrelated' }))).toBe(true);
  });

  it('deduplicates reordered phrases without merging different scopes', () => {
    expect(phrases('Agents, , agents, AI')).toEqual(['Agents', 'AI']);
    expect(sameSubscription(rule, { ...rule, terms: 'tool use, AGENTS, agents', until: '' })).toBe(true);
    expect(sameSubscription(rule, { ...rule, url: '' })).toBe(false);
    expect(sameSubscription(listRule, { ...listRule, listId: 'other' })).toBe(false);
  });

  it('uses live list membership, deduplicates overlaps and omits expired channels from export', () => {
    const data = emptySubscriptions();
    data.rules = [rule, listRule, topic];
    expect(subscriptionMatcher(listRule, data.lists, day)(entry())).toBe(false);
    data.lists[0]!.channels.push(channel);
    expect(subscriptionMatcher(listRule, data.lists, day)(entry())).toBe(true);
    expect(followedUrls(data, day)).toEqual([channel.url]);
    data.lists[0]!.channels = [];
    expect(followedUrls(data, '2026-02-02')).toEqual([]);
    expect(subscriptionMatcher(listRule, [], day)(entry())).toBe(false);
  });

  it('starts without demo follows and renders a saved video only once for multiple matches', () => {
    const data = emptySubscriptions();
    expect(initialState(data).tab).toBe('library');
    data.rules = [topic, { ...rule, until: '' }];
    const state = initialState(data);
    expect(state.tab).toBe('following');
    const feed = buildFeed(DEFAULT_SPACES[0]!, [entry()], data, state);
    expect(feed.render().match(/<article /g)).toHaveLength(1);
    expect(state.open?.panel).toBe('brief');
  });
});

describe('History is only a local hint', () => {
  it('accepts only deduplicated IDs in the active Library from YouTube URLs', () => {
    const saved = new Set([videoId, 'subsVideo02', 'subsVideo03']);
    expect(
      historyMatches(
        [
          { titleUrl: 'https://www.youtube.com/watch?v=' + videoId, title: 'Do not retain this', time: 123 },
          { url: 'https://youtu.be/' + videoId },
          { url: 'https://m.youtube.com/shorts/subsVideo02' },
          { url: 'https://www.youtube.com/watch?v=subsVideo09' },
          { url: 'https://www.youtube.com.evil.test/watch?v=subsVideo03' },
          { url: 'https://www.youtube.com/@test?v=subsVideo03' },
          { url: 'https://x@youtube.com/watch?v=subsVideo03' },
          null,
          {},
          'irrelevant',
        ],
        saved
      )
    ).toEqual([videoId, 'subsVideo02']);
    expect(() => historyMatches({}, saved)).toThrow('watch-history');
  });

  it('respects progress, auto-completion, and explicit triage even after an import', () => {
    const seen = new Set([videoId]);
    expect(feedStatus({ videoId }, new Set())).toBe('unknown');
    expect(feedStatus({ videoId }, seen)).toBe('played');
    for (const watchStatus of ['want', 'watched', 'unwatched', 'tldr_only'] as const) {
      expect(feedStatus({ videoId, watchStatus }, seen)).toBe(watchStatus);
    }
    expect(feedStatus({ videoId, watchStatus: 'unwatched', watchedSec: 10 }, seen)).toBe('progress');
    expect(feedStatus({ videoId, watchedPercent: 88 }, seen)).toBe('watched');
    expect(feedStatus({ videoId, watchStatus: 'tldr_only', watchedPercent: 88 }, seen)).toBe('tldr_only');
  });
});

describe('Saved material', () => {
  const video = entry();
  const other = entry({
    videoId: 'subsVideo02',
    title: 'Canary deployment',
    cleanedTranscript: [],
    myTake: '',
  });
  it('finds a title or a pasted link first and accepts quoted searches explicitly inside saved material', () => {
    expect(searchSaved([video, other], 'canary', 'all').videos).toEqual([other]);
    expect(searchSaved([video, other], '"canary"', 'all').videos).toEqual([video]);
    expect(searchSaved([video, other], 'https://youtu.be/' + videoId, 'all').videos).toEqual([video]);
    expect(searchSaved([video, other], '', 'myTake').videos).toEqual([video]);
    expect(searchSaved([video, other], 'zz', 'all').videos).toEqual([]);
  });
  it.each([
    ['evidence', 'summary'],
    ['tomorrow', 'my note'],
    ['rerun', 'takeaways'],
    ['minimal', 'chapters'],
    ['canary', 'transcript'],
    ['npm test', 'cards'],
    ['Delivery flow', 'visuals'],
  ])('links "%s" to the saved %s', (term, label) => {
    expect(searchSaved([video], term, 'all').hits.get(videoId)?.label).toBe(label);
  });
  it('escapes saved markup and never generates player links from invalid video IDs', () => {
    const bad = entry({
      videoId: 'bad" onclick="x',
      title: '<img onerror=alert()>',
      tldr: '<script>bad()</script>',
      cleanedTranscript: [{ text: '<bad> & video', startSec: 6, durationSec: 7 }],
    });
    const markup = videoRow(bad, DEFAULT_SPACES[0]!, 'unknown', [], 'brief');
    expect(markup).not.toContain('href=');
    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('" onclick=');
    expect(markup).toContain('&lt;script&gt;');
    expect(cueRows(bad, 'bad')).toContain('&lt;<mark>bad</mark>&gt; &amp; video');
  });
});

describe('Space-scoped local storage', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('sanitizes duplicates, invalid channels and broken references without broadening matches', () => {
    const data = readSubscriptions({
      rules: [
        rule,
        { ...rule, id: 'r2', url: 'javascript:bad()' },
        { ...topic, listId: 'missing' },
        { ...rule, id: 'r4' },
      ],
      lists: [{ id: 'one', name: 'List', channels: [channel, channel, { url: 'data:text/html,bad' }] }],
      history: [videoId, videoId, 'other', 23],
    });
    expect(data.rules).toHaveLength(1);
    expect(data.lists[0]?.channels).toEqual([channel]);
    expect(data.history).toEqual([videoId]);
    expect(readSubscriptions(null)).toEqual(emptySubscriptions());
    expect(subscriptionsKey('one')).not.toBe(subscriptionsKey('two'));
  });
  it('serializes writes and refuses a stale draft when another Studio tab has saved first', async () => {
    const storage: Record<string, unknown> = {};
    const set = vi.fn(async (value: object) => Object.assign(storage, value));
    vi.stubGlobal('chrome', { storage: { local: { get: async () => storage, set } } });
    const request = vi.fn(async (_key: string, work: () => Promise<unknown>) => work());
    vi.stubGlobal('navigator', { locks: { request } });
    const initial = emptySubscriptions();
    const saved = await saveSubscriptions('dev', { ...initial, rules: [rule] });
    expect(saved.revision).toBe(1);
    expect(request).toHaveBeenCalledWith(subscriptionsKey('dev'), expect.any(Function));
    await expect(saveSubscriptions('dev', initial)).rejects.toThrow('another tab');
    expect(storage[subscriptionsKey('dev')]).toEqual(saved);
    expect(set).toHaveBeenCalledTimes(1);
    expect((await saveSubscriptions('finance', initial)).revision).toBe(1);
  });
});
