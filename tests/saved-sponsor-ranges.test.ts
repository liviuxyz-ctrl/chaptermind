import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type SponsorBlockRange, type SponsorSegment } from '../src/shared/types';
import { externalEntry, projectSponsorBlockRanges, validSponsorBlockRanges } from '../src/shared/saved-sponsor-ranges';
import { getSponsorCache } from '../src/background/state';
import { analysisSponsorRanges, buildValidatedEntry, retainViewerData } from '../src/background/services/analysis';
import { base64ToUtf8, fetchKnowledgeBaseFromGithub, pushKnowledgeBaseToGithub, utf8ToBase64 } from '../src/shared/github-sync';
import { pushCloudSyncBatch } from '../src/shared/rag-client';

const videoId = 'v0000000000';
const meta = { videoId, url:'', title:'Topic', description:'', channelName:'Creator', channelUrl:'', durationSec:80.25 };
const first: SponsorBlockRange = { category:'intro', startTime:0, endTime:5.125 };
const last: SponsorBlockRange = { category:'selfpromo', startTime:70.56789, endTime:80.25 };
const segment: SponsorSegment = { ...first, uuid:'segment', source:'sponsorblock', actionType:'skip' };
const tail: SponsorSegment = { ...segment, ...last, uuid:'tail', description:'Ignore this text', votes:12 };
const input = { meta, sponsorSegments:[tail,segment] };
const existing = () => ({ fetchedAt:Date.now(), segments:[segment,tail] });

function entry(sponsorBlockRanges?: SponsorBlockRange[], durationSec = 80.25) {
  return buildValidatedEntry(DEFAULT_SETTINGS, {
    meta:{ ...meta, durationSec }, cleanedCues:[], sponsorBlockCount:2,
    sponsorTimeStrippedSec:15, label:'validation', sponsorBlockRanges,
    // These fields in provider text can never supply community ranges.
    rawReply:JSON.stringify({ tldr:'Saved summary text.', chapters:[], sponsorBlockRanges:[last],
      detectedSponsors:[{ startSec:20, endSec:25, category:'sponsor', reason:'Promotion' }] }),
  });
}

afterEach(() => getSponsorCache().clear());

describe('saved SponsorBlock ranges', () => {
  it('uses only matching, enabled markers from the current video and respects cache expiry', () => {
    const cache = getSponsorCache();
    cache.set('v1111111111',existing());
    expect(analysisSponsorRanges(input)).toBeUndefined();
    cache.set(videoId,{ ...existing(), fetchedAt:Date.now() - 10 * 60 * 1000 });
    expect(analysisSponsorRanges(input)).toBeUndefined();
    cache.set(videoId,{ ...existing(), fetchedAt:Date.now() + 60000 });
    expect(analysisSponsorRanges(input)).toBeUndefined();
    cache.set(videoId,existing());
    expect(analysisSponsorRanges(input)).toEqual([first,last]);
    expect(analysisSponsorRanges({ ...input, sponsorSegments:[{ ...tail, disabled:true },segment] })).toEqual([first]);
    for (const altered of [{ uuid:'different' },{ startTime:1 },{ endTime:3 },{ actionType:'mute' as const },
      { category:'sponsor' as const },{ source:'ai' as const },{ source:'heatmap' as const }]) {
      expect(analysisSponsorRanges({ ...input, sponsorSegments:[{ ...segment,...altered }] })).toBeUndefined();
    }
    cache.clear();
    expect(analysisSponsorRanges(input,'v1111111111')).toBeUndefined();
    expect(analysisSponsorRanges(input,videoId)).toEqual([first,last]);
  });

  it('stores the three numeric/category fields only and keeps all sources independent', () => {
    const rows: SponsorSegment[] = [
      { ...tail, actionType:'full' }, segment, { ...segment, uuid:'again', actionType:'mute' },
      { ...tail, category:'chapter' }, { ...tail, category:'poi_highlight' },
      { ...segment, source:'ai', category:'sponsor' }, { ...tail, category:'hook', source:'heatmap' },
      { ...tail, category:'filler', actionType:'poi' }, { ...segment, category:'preview', actionType:'chapter' },
      { ...segment, category:'outro', disabled:true },
    ];
    const raw = JSON.stringify(rows);
    expect(projectSponsorBlockRanges(rows,rows,meta.durationSec)).toEqual([first,last]);
    expect(JSON.stringify(rows)).toBe(raw);
    expect(projectSponsorBlockRanges(rows,[],meta.durationSec)).toBeUndefined();
    expect(projectSponsorBlockRanges(rows,Array(513).fill(segment),meta.durationSec)).toBeUndefined();
    expect(entry().sponsorBlockRanges).toBeUndefined();
    const saved = entry([first,last]);
    expect(saved.sponsorBlockRanges).toEqual([first,last]);
    expect(saved.aiSponsors.every(item => item.source === 'ai')).toBe(true);
    expect(saved.sponsorBlockCount).toBe(2);
    expect(saved.sponsorTimeStrippedSec).toBe(15);
  });

  it('requires finite, distinct, positive, ordered intervals within the actual cut', () => {
    const rows = Array.from({ length:512 }, (_,i) => ({ ...first,startTime:i,endTime:i+1 }));
    expect(validSponsorBlockRanges(rows,512)).toBe(true);
    expect(validSponsorBlockRanges([...rows,{ ...first,startTime:512,endTime:513 }],513)).toBe(false);
    for (const category of ['sponsor','selfpromo','interaction','intro','outro','filler','preview','hook',
      'music_offtopic','exclusive_access']) {
      expect(validSponsorBlockRanges([{ ...first,category }],meta.durationSec)).toBe(true);
    }
    expect(validSponsorBlockRanges([first,{ ...first,category:'sponsor' }],meta.durationSec)).toBe(true);
    for (const invalid of [null, [], [null], {}, [first,first], [last,first], [first,{ ...first,endTime:4 }],
      [first,{ ...first,category:'filler' }], [{ ...first,category:'chapter' }], [{ ...first,startTime:-.1 }],
      [{ ...first,endTime:0 }], [{ ...first,endTime:0.0001 }], [{ ...first,endTime:Infinity }],
      [{ ...first,startTime:NaN }], [{ ...first,startTime:'0' }], [{ ...last,endTime:81 }],
      [{ ...first,source:'ai' }], [segment], [{ ...first,actionType:'skip' }]]) {
      expect(validSponsorBlockRanges(invalid,meta.durationSec)).toBe(false);
    }
    for (const length of [-1,0,Infinity,NaN,2147483648])
      expect(validSponsorBlockRanges([first],length)).toBe(false);
  });

  it('retains a same-cut measurement on reanalysis without inventing timestamps or overwriting fresh data', () => {
    const original = entry([first,last]);
    const old = entry(), refreshed = entry(), measured = entry([first]);
    retainViewerData(old,entry());
    retainViewerData(refreshed,original);
    retainViewerData(measured,original);
    expect(old.sponsorBlockRanges).toBeUndefined();
    expect(refreshed.sponsorBlockRanges).toEqual([first,last]);
    expect(measured.sponsorBlockRanges).toEqual([first]);
    for (const duration of [80,85]) {
      const recut = entry(undefined,duration);
      retainViewerData(recut,original);
      expect(recut.sponsorBlockRanges).toBeUndefined();
    }
    expect(original.sponsorBlockRanges).toEqual([first,last]);
  });

  it('excludes the new snapshot from optional external uploads and ignores foreign measurements on pull', async () => {
    const local = entry([first,last]);
    const foreign = { ...entry([first]), updatedAt:local.updatedAt+10 };
    expect(externalEntry(foreign).sponsorBlockRanges).toBeUndefined();
    let cloud = '';
    await pushCloudSyncBatch('https://fixture.invalid','',[local],{},async (_url, init) => {
      cloud = String(init?.body);
      return Response.json({ ok:true });
    });
    expect(JSON.parse(cloud).entries[0].entry.videoId).toBe(videoId);
    expect(cloud).not.toContain('sponsorBlockRanges');

    const settings = { ...DEFAULT_SETTINGS, githubRepo:'test/archive', githubFolder:'kb', githubToken:'ghp_test' };
    const files = new Map<string,string>();
    const memory = async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url).match(/\/contents\/([^?]+)/)?.[1] ?? '';
      if (init?.method === 'PUT') {
        files.set(path,base64ToUtf8(JSON.parse(String(init.body)).content));
        return Response.json({ content:{sha:'revision'} });
      }
      const text = files.get(path);
      return text ? Response.json({ sha:'revision',encoding:'base64',content:utf8ToBase64(text) })
        : new Response('',{ status:404 });
    };
    await pushKnowledgeBaseToGithub(settings,[local],memory);
    expect(files.has('kb/videos/' + videoId + '.json')).toBe(true);
    for (const text of files.values()) expect(text).not.toContain('sponsorBlockRanges');
    files.set('kb/videos/' + videoId + '.json',JSON.stringify(foreign));
    expect((await fetchKnowledgeBaseFromGithub(settings,[local],memory)).entriesToSave[0]?.sponsorBlockRanges)
      .toBeUndefined();
    expect((await fetchKnowledgeBaseFromGithub(settings,[],memory)).entriesToSave[0]?.sponsorBlockRanges)
      .toBeUndefined();
    expect(local.sponsorBlockRanges).toEqual([first,last]);
  });
});
