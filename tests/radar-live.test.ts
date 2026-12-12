import { expect, it } from 'vitest';
import { radarSources } from '../src/studio/radar-live';

const id = 'cmPilot0001';
const tab = (videoId = id) => ({
  url: 'https://www.youtube.com/watch?v=' + videoId + '&list=private',
  title: 'Topic title - YouTube', incognito: false,
});
const source = { channelId: 'UC' + 'a'.repeat(22), observedAt: '2026-12-10T00:00:00.000Z',
  canUndo: false, items: [{ itemId: id, title: 'Recorded title', description: 'Recorded context',
    canonicalUrl: 'https://www.youtube.com/watch?v=' + id, publishedAt: '2026-12-09T14:00:00.000Z',
    revision: 'a'.repeat(64), known: false, useful: false }] };

it('shows only two unique public watch tabs without playlist or URL metadata', () => {
  const result = radarSources([tab(), tab(), tab('cmPilot0002'), tab('cmPilot0003')], null);
  expect(result.added).toBe(2);
  expect(result.candidates).toEqual([id,'cmPilot0002'].map(videoId =>
    ({ videoId, title: 'Topic title', publishedAt: null })));
});
it('rejects private, ambiguous, malformed and unrelated tabs', () => {
  const t = tab();
  expect(radarSources([{...t, incognito: true}, {...t,title:'YouTube'},
    ...['', 'not a URL', t.url.replace('.com', '.com.example.org'), t.url + '&v=' + id,
      t.url.replace('watch','results'), t.url.replace('https:', 'http:'), t.url.replace(id,'bad')]
      .map(url => ({ ...t, url }))], null).candidates).toEqual([]);
});
it('uses verified source metadata and never resurfaces Known items via an open tab', () => {
  const got = radarSources([tab()],source);
  expect(got.added).toBe(0);
  expect(got.candidates).toEqual([{videoId:id, title:'Recorded title', description:'Recorded context',publishedAt:'2026-12-09'}]);
  const hidden = {...source,items:source.items.map(i => ({...i,known:true}))};
  expect(radarSources([tab()],hidden).candidates).toEqual([]);
});
