import type { CaptionTrackInfo, Chapter, HeatmapPeak, VideoMetadata } from '../../shared/types';
import { parseDescriptionChapters } from '../../shared/chapters';
import {
  extractMostReplayedPeaks,
  extractMostReplayedPeaksFromSvgPath,
} from '../../shared/heatmap';
import { extractStoryboardSpecFromPlayerResponse } from '../../shared/storyboard';

export interface MoviePlayerElement extends HTMLElement {
  getPlayerResponse?: () => Record<string, unknown> | undefined;
  getDuration?: () => number;
  getVideoData?: () => { video_id?: string; title?: string; author?: string };
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  getPlayerState?: () => number;
  playVideo?: () => void;
}

export interface RawCaptionTrack {
  baseUrl?: string;
  languageCode?: string;
  vssId?: string;
  name?: { simpleText?: string; runs?: Array<{ text?: string }> };
}

export function getVideoIdFromLocation(): string | null {
  try {
    const url = new URL(window.location.href);
    if (url.pathname === '/watch') {
      return url.searchParams.get('v');
    }
    const shortsMatch = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{6,})/);
    if (shortsMatch?.[1]) return shortsMatch[1];
  } catch {
    // ignore
  }
  return null;
}

export function extractBalancedJsonAfter(text: string, marker: string): Record<string, unknown> | null {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf('{', idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function getPlayerResponse(): Record<string, unknown> | null {
  const player = document.getElementById('movie_player') as MoviePlayerElement | null;
  if (player && typeof player.getPlayerResponse === 'function') {
    const resp = player.getPlayerResponse();
    if (resp && typeof resp === 'object') return resp;
  }

  const win = window as unknown as { ytInitialPlayerResponse?: Record<string, unknown> };
  if (win.ytInitialPlayerResponse && typeof win.ytInitialPlayerResponse === 'object') {
    return win.ytInitialPlayerResponse;
  }
  return null;
}

export function getYtInitialDataForVideo(expectedVideoId: string): unknown {
  const flexy = document.querySelector('ytd-watch-flexy') as {
    data?: unknown;
    __data?: { data?: unknown };
    getAttribute?: (name: string) => string | null;
  } | null;
  const flexyVideoId = flexy?.getAttribute?.('video-id') ?? null;
  const flexyData =
    flexyVideoId === expectedVideoId ? (flexy?.data ?? flexy?.__data?.data) : undefined;

  const win = window as unknown as {
    ytInitialData?: {
      currentVideoEndpoint?: { watchEndpoint?: { videoId?: string } };
    };
  };
  const winDataVideoId = win.ytInitialData?.currentVideoEndpoint?.watchEndpoint?.videoId;
  const winData =
    winDataVideoId === expectedVideoId || (!winDataVideoId && getVideoIdFromLocation() === expectedVideoId)
      ? win.ytInitialData
      : undefined;

  return flexyData ?? winData ?? null;
}

export function extractChaptersFromYtInitialData(durationSec: number, expectedVideoId: string): Chapter[] {
  const root = getYtInitialDataForVideo(expectedVideoId);
  if (!root || typeof root !== 'object') return [];

  const found: Array<{ title: string; startTime: number }> = [];
  const visited = new Set<unknown>();
  const stack: unknown[] = [root];
  let steps = 0;

  while (stack.length > 0 && steps < 6000) {
    steps += 1;
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }

    const rec = node as Record<string, unknown>;
    const macro = rec.macroMarkersListItemRenderer as Record<string, unknown> | undefined;
    const chapterRenderer = rec.chapterRenderer as Record<string, unknown> | undefined;

    const target = macro ?? chapterRenderer;
    if (target) {
      const titleObj = target.title as
        | { simpleText?: string; runs?: Array<{ text?: string }> }
        | undefined;
      const title =
        titleObj?.simpleText ||
        titleObj?.runs?.map((r) => r.text ?? '').join('') ||
        '';

      let startMs: number | null = null;
      if (typeof target.timeRangeStartMillis === 'number') {
        startMs = target.timeRangeStartMillis;
      } else {
        const onTap = target.onTap as Record<string, unknown> | undefined;
        const watchEndpoint = (onTap?.watchEndpoint ??
          (target.navigationEndpoint as Record<string, unknown> | undefined)?.watchEndpoint) as
          | Record<string, unknown>
          | undefined;
        if (typeof watchEndpoint?.startTimeSeconds === 'number') {
          startMs = watchEndpoint.startTimeSeconds * 1000;
        }
      }

      if (title.trim() && startMs !== null && Number.isFinite(startMs)) {
        found.push({
          title: title.trim(),
          startTime: Math.max(0, Math.floor(startMs / 1000)),
        });
      }
    }

    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') {
        stack.push(val);
      }
    }
  }

  if (found.length < 2) return [];

  const byStart = new Map<number, string>();
  for (const item of found) {
    if (!byStart.has(item.startTime)) {
      byStart.set(item.startTime, item.title);
    }
  }

  const sorted = Array.from(byStart.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([startTime, title]) => ({ startTime, title }));

  return sorted.map((item, idx) => {
    const next = sorted[idx + 1];
    return {
      id: `yt-native-${idx}-${item.startTime}`,
      title: item.title,
      startTime: item.startTime,
      endTime: next ? next.startTime : Math.max(item.startTime, durationSec),
      source: 'youtube' as const,
    };
  });
}

export function extractCaptionTracks(playerResponse: Record<string, unknown> | null): CaptionTrackInfo[] {
  const captions = playerResponse?.captions as Record<string, unknown> | undefined;
  const renderer = captions?.playerCaptionsTracklistRenderer as Record<string, unknown> | undefined;
  const tracks = renderer?.captionTracks as RawCaptionTrack[] | undefined;
  if (!Array.isArray(tracks)) return [];

  return tracks
    .filter((t): t is RawCaptionTrack & { baseUrl: string } => typeof t.baseUrl === 'string' && t.baseUrl.length > 0)
    .map((t) => {
      const name =
        t.name?.simpleText ||
        t.name?.runs?.map((r) => r.text ?? '').join('') ||
        t.languageCode ||
        'Unknown';
      return {
        baseUrl: t.baseUrl,
        languageCode: t.languageCode || 'en',
        name,
        isAutoGenerated: Boolean(t.vssId?.startsWith('a.')),
      };
    });
}

export function collectVideoPayload(): {
  meta: VideoMetadata | null;
  youtubeChapters: Chapter[];
  heatmapPeaks: HeatmapPeak[];
  captionTracks: CaptionTrackInfo[];
  storyboardSpec?: string;
} {
  const videoId = getVideoIdFromLocation();
  if (!videoId) {
    return { meta: null, youtubeChapters: [], heatmapPeaks: [], captionTracks: [] };
  }

  const playerResponse = getPlayerResponse();
  const videoDetails = (playerResponse?.videoDetails ?? {}) as Record<string, unknown>;
  const player = document.getElementById('movie_player') as MoviePlayerElement | null;
  const playerData = player?.getVideoData?.();

  // Only accept playerResponse / playerData / flexy DOM if they strictly match the URL videoId
  const respVideoId = typeof videoDetails.videoId === 'string' ? videoDetails.videoId : null;
  const matchesCurrent = respVideoId === videoId;
  const playerMatches = playerData?.video_id === videoId;
  const flexyMatches =
    document.querySelector('ytd-watch-flexy')?.getAttribute('video-id') === videoId;

  if (!matchesCurrent && !playerMatches && !flexyMatches) {
    return { meta: null, youtubeChapters: [], heatmapPeaks: [], captionTracks: [] };
  }

  const titleEl = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string');
  const channelEl = document.querySelector('#owner #channel-name a, ytd-channel-name a');
  const videoEl = document.querySelector('video');

  const title =
    (matchesCurrent && typeof videoDetails.title === 'string' ? videoDetails.title : '') ||
    (playerMatches ? playerData?.title : '') ||
    (flexyMatches ? titleEl?.textContent?.trim() : '') ||
    document.title.replace(/\s*-\s*YouTube$/, '').trim();

  const channelName =
    (matchesCurrent && typeof videoDetails.author === 'string' ? videoDetails.author : '') ||
    (playerMatches ? playerData?.author : '') ||
    (flexyMatches ? channelEl?.textContent?.trim() : '') ||
    'Unknown Channel';

  const channelUrl = flexyMatches ? (channelEl as HTMLAnchorElement | null)?.href || '' : '';
  const durationFromResp =
    matchesCurrent && videoDetails.lengthSeconds ? Number(videoDetails.lengthSeconds) : 0;
  const durationFromPlayer = playerMatches || flexyMatches ? (player?.getDuration?.() ?? 0) : 0;
  const durationFromVideo =
    (matchesCurrent || playerMatches || flexyMatches) && videoEl && Number.isFinite(videoEl.duration)
      ? videoEl.duration
      : 0;
  const durationSec = Math.max(
    0,
    Math.round(durationFromResp || durationFromPlayer || durationFromVideo || 0)
  );

  const description =
    matchesCurrent && typeof videoDetails.shortDescription === 'string'
      ? videoDetails.shortDescription
      : '';

  const descChapters = parseDescriptionChapters(description, durationSec);
  const nativeChapters =
    descChapters.length > 0
      ? descChapters
      : matchesCurrent || flexyMatches
        ? extractChaptersFromYtInitialData(durationSec, videoId)
        : [];
  const captionTracks = matchesCurrent ? extractCaptionTracks(playerResponse) : [];
  const storyboardSpec = matchesCurrent ? extractStoryboardSpecFromPlayerResponse(playerResponse) : undefined;
  let heatmapPeaks: HeatmapPeak[] = [];
  if (matchesCurrent || flexyMatches) {
    const ytdApp = document.querySelector('ytd-app') as {
      data?: { response?: unknown };
      __data?: { data?: { response?: unknown } };
    } | null;
    const appResp = ytdApp?.data?.response ?? ytdApp?.__data?.data?.response;
    const winInit = (window as unknown as { ytInitialData?: unknown }).ytInitialData;
    const candidates = [appResp, winInit, getYtInitialDataForVideo(videoId)];
    for (const root of candidates) {
      if (!root) continue;
      const found = extractMostReplayedPeaks(root, 6, 0.6, videoId);
      if (found.length > 0) {
        heatmapPeaks = found;
        break;
      }
    }
  }
  if (heatmapPeaks.length === 0 && durationSec > 10) {
    const svgPath = document.querySelector('.ytp-heat-map-path')?.getAttribute('d');
    if (svgPath) {
      heatmapPeaks = extractMostReplayedPeaksFromSvgPath(svgPath, durationSec);
    }
  }

  return {
    meta: {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title,
      channelName,
      channelUrl,
      durationSec,
      description,
    },
    youtubeChapters: nativeChapters,
    heatmapPeaks,
    captionTracks,
    ...(storyboardSpec ? { storyboardSpec } : {}),
  };
}

export function pickBestTrack(tracks: CaptionTrackInfo[]): CaptionTrackInfo | null {
  if (tracks.length === 0) return null;
  const manualEn = tracks.find((t) => t.languageCode.startsWith('en') && !t.isAutoGenerated);
  if (manualEn) return manualEn;
  const anyEn = tracks.find((t) => t.languageCode.startsWith('en'));
  if (anyEn) return anyEn;
  const manualAny = tracks.find((t) => !t.isAutoGenerated);
  return manualAny ?? tracks[0] ?? null;
}
