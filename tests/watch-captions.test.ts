import { describe, expect, it } from 'vitest';
import type { ActiveVideoState, KnowledgeEntry, SponsorSegment } from '../src/shared/types';
import {
  exportExclusions, followWindow, playingRow, sameSavedSource, sameWatchSource, savedForVideo, watchCaptions, watchCopy, watchFile, watchRows,
} from '../src/sidepanel/components/watch-captions';

const meta = { videoId:'aB3dE5gH9j_', title:'Example talk', channelName:'Creator', url:'', channelUrl:'', description:'', durationSec: 29 };
const cues = ['Start here','Next example','A break','Conclusion'].map((text,index) =>
  ({text,startSec:index * 5,durationSec:7}));
const segment: SponsorSegment = { uuid:'r', category:'sponsor', actionType:'skip', startTime:6, endTime:9, source:'sponsorblock' };
const ai: SponsorSegment = { ...segment, source:'ai', startTime:10, endTime:14, category:'filler' };
const state: ActiveVideoState = {meta, youtubeChapters:[],currentTimeSec:0,paused:true,
  transcript:cues,transcriptStatus:'ready',kbEntry:null,sponsorSegments:[segment],aiSponsors:[ai] };
const entry: KnowledgeEntry = {...meta, updatedAt:1, savedAt:1, aiProviderUsed:'', tldr:'', chapters:[], aiSponsors:[],
  sponsorBlockCount:0, sponsorTimeStrippedSec:0, keyTakeaways:[], entities:[], tags:[], cleanedTranscript:cues,
  phoneAnalysis:{summary:'',language:'Romanian',chapters:[],lines:[{...cues[3]!, translation:'Concluzie'}]}};
const missing: ActiveVideoState = {...state,transcript:[],transcriptStatus:'unavailable'};
const mismatch: ActiveVideoState = {...state,transcriptVerification:{ok:false,confidence:'mismatch',overlapRatio:0}};
const text = (review: ReturnType<typeof watchCaptions>) => review?.track.lines.map(cue => cue.text);

describe('the watch transcript and export reflect the same current video', () => {
  it('updates on same-length corrections, changed verification and timing, but ignores player ticks', () => {
    expect(sameWatchSource(state, {...structuredClone(state),currentTimeSec:14,paused:false})).toBe(true);
    for (const patch of [{text:'A correction'}, {translation:'Început'}, {startSec:.25}, {durationSec:5}]) {
      expect(sameWatchSource(state,{...state, transcript:[{...cues[0]!,...patch}, ...cues.slice(1)]})).toBe(false);
    }
    expect(sameWatchSource(state,mismatch)).toBe(false);
    expect(sameWatchSource(mismatch,{...mismatch,transcriptVerification:{...mismatch.transcriptVerification!,reason:'New check'}})).toBe(false);
    expect(sameWatchSource(missing,{...missing,transcriptError:'Try again'})).toBe(false);
    expect(sameWatchSource(state,{...state,sponsorSegments:[{...segment,endTime:8}]})).toBe(false);
    expect(sameWatchSource(state,{...state,aiSponsors:[{...ai,disabled:true}]})).toBe(false);
    expect(sameWatchSource(state,null)).toBe(false);
  });
  it('refreshes saved text on the same revision and drops ambiguous or removed account data', () => {
    const saved = savedForVideo(meta,[entry]);
    expect(sameSavedSource(saved,structuredClone(entry))).toBe(true);
    const edited = structuredClone(entry);
    edited.phoneAnalysis!.lines[0]!.translation = 'Încheiere';
    expect(sameSavedSource(saved,edited)).toBe(false);
    expect(sameSavedSource(saved,{...entry,aiSponsors:[ai]})).toBe(false);
    expect(sameSavedSource(saved,{...entry,cleanedTranscript:cues.slice(0,2)})).toBe(false);
    expect(sameSavedSource(saved,{...entry,sponsorBlockRanges:[{category:'intro',startTime:0,endTime:4}]})).toBe(false);
    for (const entries of [[],[entry,entry],[{...entry,trashedAt:7}],[{...entry,ephemeral:true}]]) {
      expect(sameSavedSource(saved,savedForVideo(meta,entries))).toBe(false);
      expect(watchCaptions(missing,entries)).toBeNull();
    }
  });
  it('follows long transcripts in bounded windows through seeks and rewinds', () => {
    expect(followWindow(5000,599,0)).toEqual(0);
    expect(followWindow(5000,600,0)).toEqual(300);
    expect(followWindow(5000,601,300)).toEqual(300);
    expect(followWindow(5000,4999,300)).toEqual(4400);
    expect(followWindow(5000,-1,4400)).toEqual(4400);
    expect(followWindow(5000,2,4400)).toEqual(0);
    expect(followWindow(601,600,0)).toEqual(1);
    expect(followWindow(49,44,4400)).toEqual(0);
  });
  it('reaches every permitted line in a long talk without losing search or export results', () => {
    const long = Array.from({length:1601},(_,i)=>({startSec:i*3,durationSec:3,text:'Cue '+i}));
    const data = watchCaptions({...state,meta:{...meta,durationSec:4804},
      transcript:long,aiSponsors:[],sponsorSegments:[{...segment,startTime:1905,endTime:1920}]},[])!;
    const starts = long.map(c=>c.startSec);
    const visible = watchRows(data,'',true).map(row=>row.cue.startSec);
    expect(visible).toHaveLength(1596);
    let first = 0;
    for (const i of [0,599,600,635,638,640,1451,1600,490,0]) {
      const current = playingRow(starts,visible,i*3);
      first = followWindow(visible.length,current,first);
      const row = playingRow(starts,visible.slice(first,first+600),i*3);
      if (i >= 635 && i < 640) expect(row).toBe(-1);
      else expect(visible[row+first]).toBe(i*3);
    }
    expect(watchRows(data,'Cue 1600',true)[0]?.cue.startSec).toBe(4800);
    expect(watchFile(data,'Original',data.hidden,'srt').trim().split(/\r?\n\r?\n/)).toHaveLength(1596);
  });
  it('only uses a matching, active Library record for missing or untrusted player captions', () => {
    for (const view of [missing, mismatch]) {
      expect(watchCaptions(view, [])).toBeNull();
      for (const replacement of [{videoId:'aB3dE5gH9jX'}, {trashedAt:5}, {durationSec:33}, {durationSec:0}]) {
        expect(watchCaptions(view, [{...entry,...replacement}])).toBeNull();
      }
      const saved = watchCaptions(view, [entry])!;
      expect(saved.source).toBe('saved');
      expect(text(saved)).toEqual(cues.map(c=>c.text));
      expect(watchCopy(saved,'Translated',new Set<number>(),false)).toContain('Concluzie');
    }
    expect(watchCaptions({...missing,kbEntry:entry},[])).toBeNull();
    expect(watchCaptions({...state,meta:null}, [entry])).toBeNull();
    expect(watchCaptions({...missing,transcriptStatus:'loading'},[entry])?.source).toBe('saved');
  });
  it('retains the live words and adds a matching named translation only where available', () => {
    const before = JSON.stringify({state,entry});
    const current = watchCaptions(state,[entry])!;
    expect(current.source).toBe('video');
    expect(current.track.language).toBe('Romanian');
    expect(watchCopy(current,'Translated',new Set<number>(),false)).toBe('Start here\nNext example\nA break\nConcluzie');
    expect(watchCopy(current,'Both',current.hidden,true)).toBe('[0:00] Start here\n[0:15] Conclusion\nConcluzie');
    expect(watchCopy(current,'Original',new Set<number>(),false)).not.toContain('Concluzie');
    expect(watchRows(current,'concluzie',true).map(row=>row.cue.startSec)).toEqual([15]);
    expect(watchRows(current,'next example',true)).toHaveLength(0);
    expect(watchRows(current,'next example',false)).toHaveLength(1);
    expect(JSON.stringify({state,entry})).toBe(before);
  });
  it('never applies an old translation to altered, ambiguous or differently timed live words', () => {
    for (const ending of [
      [{ ...cues[3]!,text:'Changed' }], [{ ...cues[3]!,startSec:15.5 }],
      [cues[3]!,{ ...cues[3]!,startSec:15.5 }],
    ]) {
      const now = watchCaptions({...state,transcript:[...cues.slice(0,3),...ending]},[entry])!;
      expect(watchCopy(now,'Translated',new Set<number>(),false)).not.toContain('Concluzie');
    }
    const translated = [...cues.slice(0,3),{ ...cues[3]!,translation:'Fin' }];
    const now = watchCaptions({...state,transcript:translated},[entry])!;
    expect(now.track.language).toBe('');
    expect(watchCopy(now,'Translated',new Set<number>(),false)).toContain('Fin');
    expect(watchCopy(now,'Translated',new Set<number>(),false)).not.toContain('Concluzie');
  });
  it('uses the same midpoint rule, source labels and disabled status in the list and both file types', () => {
    const current = watchCaptions(state,[])!;
    expect(watchRows(current,'',false).map(row => row.marker)).toEqual(['','SponsorBlock','AI','']);
    expect(watchRows(current,'',true).map(row => row.cue)).toEqual([cues[0],cues[3]]);
    for (const format of ['txt','srt'] as const) {
      expect(watchFile(current,'Original',current.hidden,format)).not.toMatch(/Next example|A break/);
      expect(watchFile(current,'Original',new Set<number>(),format)).toContain('Next example');
      expect(watchFile(current,'Original',new Set<number>(),format)).toContain('A break');
    }
    expect(watchFile(current,'Original',current.hidden,'srt')).toContain('00:00:00,000 --> 00:00:05,000');
    expect(watchFile(current,'Original',current.hidden,'srt')).toContain('2\r\n00:00:15,000 --> 00:00:22,000');
    const plus = watchCaptions({...state,aiSponsors:[{...segment,source:'ai'},ai]},[])!;
    expect(plus.hidden.size).toBe(2);
    expect(watchRows(plus,'',false)[1]?.marker).toBe('Both');
    const other = watchCaptions({...state, sponsorSegments:[{...segment,disabled:true}], aiSponsors:[
      {...ai,source:'heatmap'}, {...ai,actionType:'poi'}, {...ai,category:'hook'}]},[])!;
    expect(other.hidden.size).toBe(0);
    expect(watchRows(other,'',false).every(r=>!r.marker)).toBe(true);
  });
  it('respects disabled segments, and labels saved ranges when no live review exists', () => {
    const prior = {...entry, sponsorBlockRanges:[{category:segment.category,startTime:6,endTime:9}],aiSponsors:[ai]};
    const fromLibrary = watchCaptions({...missing,sponsorSegments:[],aiSponsors:[]},[prior])!;
    expect(fromLibrary.hidden.size).toBe(2);
    const active = watchCaptions({...state, kbEntry:entry, sponsorSegments:[{...segment,disabled:true}],aiSponsors:[]},[prior])!;
    expect(active.hidden.size).toBe(0);
    const all = watchCaptions({...state,sponsorSegments:[{...segment,startTime:0,endTime:28}]},[entry])!;
    expect(watchFile(all,'Both',all.hidden,'srt')).toBe('');
    expect(watchCopy(all,'Both',all.hidden,true)).toBe('');
  });
  it('lets exports opt into the original lines from either source without changing the reader', () => {
    const data = watchCaptions(state, [entry])!;
    const omitCommunity = exportExclusions(data, true, false);
    const omitAi = exportExclusions(data, false, true);
    expect(watchRows(data, 'concluzie', true)).toHaveLength(1);
    expect(watchCopy(data, 'Both', omitCommunity, false)).toBe('Start here\nA break\nConclusion\nConcluzie');
    expect(watchCopy(data, 'Translated', omitAi, false)).toBe('Start here\nNext example\nConcluzie');
    for (const fmt of ['txt', 'srt'] as const) {
      expect(watchFile(data, 'Original', omitCommunity, fmt)).not.toContain('Next example');
      expect(watchFile(data, 'Original', omitCommunity, fmt)).toContain('A break');
      expect(watchFile(data, 'Original', omitAi, fmt)).not.toContain('A break');
      expect(watchFile(data, 'Original', omitAi, fmt)).toContain('Next example');
    }
    expect(watchRows(data, '', true).map(x => x.cue.text)).toEqual(['Start here', 'Conclusion']);
    expect(watchRows(data, '', false)).toHaveLength(4);
  });
  it('counts overlaps once and lets the user export when the reader hides everything', () => {
    const data = watchCaptions({...state, aiSponsors:[{...segment,source:'ai'}, ai]}, [])!;
    expect(exportExclusions(data, true, true).size).toBe(2);
    expect(exportExclusions(data, true, false).size).toBe(1);
    expect(exportExclusions(data, false, true).size).toBe(2);
    expect(exportExclusions(data, false, false).size).toBe(0);
    const all = watchCaptions({...state, sponsorSegments:[{...segment,startTime:0,endTime:28}]}, [])!;
    expect(watchRows(all, '', true)).toHaveLength(0);
    expect(watchFile(all, 'Original', exportExclusions(all, false, false), 'srt')).toContain('Conclusion');
  });
  it('never restores a stale saved mask after an explicit empty review for this video', () => {
    const prior = {...entry, sponsorBlockRanges:[{category:segment.category,startTime:6,endTime:9}],aiSponsors:[ai]};
    const data = watchCaptions({...state, sponsorSegments:[], aiSponsors:[], kbEntry:entry}, [prior])!;
    expect(exportExclusions(data, true, true).size).toBe(0);
    expect(watchFile(data, 'Original', data.hidden, 'txt')).toContain('Next example');
  });
  it('does not highlight a different cue during a filtered or hidden time range', () => {
    const raw = [0,5,10,15], shown = [0,15];
    expect(playingRow(raw,shown,0)).toBe(0);
    expect(playingRow(raw,shown,5)).toBe(-1);
    expect(playingRow(raw,shown,12)).toBe(-1);
    expect(playingRow(raw,shown,15)).toBe(1);
    expect(playingRow(raw,[],10)).toBe(-1);
    expect(playingRow(raw,[15],-1)).toBe(-1);
    expect(playingRow(raw,[0,5],19)).toBe(-1);
  });
});
