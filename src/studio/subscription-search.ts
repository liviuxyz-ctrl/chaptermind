import type { KnowledgeEntry } from '../shared/types';
import { sanitizeFrameArtifacts } from '../shared/frame-artifact';
import { extractYouTubeVideoId } from '../shared/youtube-url';
import { channelUrl } from './subscription-model';

export type Panel = 'brief' | 'chapters' | 'cards' | 'visuals' | 'transcript';

export const materialFilters = {
  all: 'Any material',
  knowledgeCards: 'With cards',
  frameArtifacts: 'With visuals',
  chapters: 'With chapters',
  myTake: 'With my notes',
};

export type Material = keyof typeof materialFilters;
export const materialPanels: Record<Material, Panel> = {
  all: 'brief',
  knowledgeCards: 'cards',
  frameArtifacts: 'visuals',
  chapters: 'chapters',
  myTake: 'brief',
};

export function savedVideo(entry: KnowledgeEntry) {
  return {
    ...entry,
    channelUrl: channelUrl(entry.channelUrl),
    channelName: entry.channelName || '',
    title: entry.title || entry.videoId,
    tldr: entry.tldr || '',
    watchedSec: Math.max(0, Math.floor(Number(entry.watchedSec) || 0)),
    watchedPercent: Math.min(100, Math.max(0, Math.round(Number(entry.watchedPercent) || 0))),
    chapters: entry.chapters ?? [],
    keyTakeaways: entry.keyTakeaways ?? [],
    frameArtifacts: sanitizeFrameArtifacts(entry.frameArtifacts),
    knowledgeCards: entry.knowledgeCards ?? [],
    cleanedTranscript: entry.cleanedTranscript ?? [],
  };
}

export type SavedVideo = ReturnType<typeof savedVideo>;

export interface SearchHit {
  key: Panel;
  label: string;
  idx?: number;
  term: string;
}

function matchedIn(v: SavedVideo, term: string): SearchHit | undefined {
  const q = term.toLowerCase();
  const has = (text?: string) => text?.toLowerCase().includes(q);
  if (has(v.tldr) || has(v.myTake)) return { key: 'brief', label: has(v.tldr) ? 'summary' : 'my note', term };
  let idx = v.knowledgeCards.findIndex((c) => has(c.title) || has(c.body) || has(c.code));
  if (idx >= 0) return { key: 'cards', label: 'cards', idx, term };
  idx = v.chapters.findIndex((c) => has(c.title) || has(c.summary));
  if (idx >= 0) return { key: 'chapters', label: 'chapters', idx, term };
  idx = v.frameArtifacts.findIndex((a) => has(a.summary) || has(a.text));
  if (idx >= 0) return { key: 'visuals', label: 'visuals', idx, term };
  idx = v.keyTakeaways.findIndex((t) => has(t.text));
  if (idx >= 0) return { key: 'brief', label: 'takeaways', idx, term };
  idx = v.cleanedTranscript.findIndex((c) => has(c.text));
  if (idx >= 0) return { key: 'transcript', label: 'transcript', idx, term };
}

// Search the whole active Space, including videos outside the selected follow.
// Quotes force a body search even when the phrase also occurs in a title.
export function searchSaved(pool: SavedVideo[], query: string, material: Material) {
  const hits = new Map<string, SearchHit>();
  const videos = material === 'all' ? pool : pool.filter((v) => v[material]?.length);
  const raw = query.trim();
  const quoted = /^".+"$/.test(raw);
  const term = quoted ? raw.slice(1, -1).trim() : raw;
  const q = term.toLowerCase();
  if (!q) return { videos, hits };
  if (!quoted) {
    const id = extractYouTubeVideoId(raw);
    if (id) return { videos: videos.filter((v) => v.videoId === id), hits };
    const direct = videos.filter((v) =>
      [v.title, v.channelName, v.channelUrl, v.videoId].some((s) => s.toLowerCase().includes(q))
    );
    if (direct.length || q.length < 3) return { videos: direct, hits };
  }
  for (const v of videos) {
    const hit = matchedIn(v, term);
    if (hit) hits.set(v.videoId, hit);
  }
  return { videos: videos.filter((v) => hits.has(v.videoId)), hits };
}
