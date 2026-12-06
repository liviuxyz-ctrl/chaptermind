import type { TranscriptCue } from '../../shared/types';
import {
  captionTrackBoundToVideo,
  computeTranscriptFingerprint,
  isTranscriptFingerprintFromOtherVideo,
  parseJson3Transcript,
  parseXmlTranscript,
  transcriptExceedsDuration,
  type TranscriptSource,
} from '../../shared/transcript';
import {
  collectVideoPayload,
  extractBalancedJsonAfter,
  extractCaptionTracks,
  getVideoIdFromLocation,
  pickBestTrack,
} from './payload';

let lastLocationVideoId: string | null = getVideoIdFromLocation();
let domTranscriptOwnerVideoId: string | null = null;
export const seenTranscriptFingerprints = new Map<string, string>();

export function markCurrentDomTranscriptStaleIfOwnerChanged(nextVideoId: string | null) {
  if (lastLocationVideoId && nextVideoId !== lastLocationVideoId) {
    const existingFp = computeTranscriptFingerprint(readTranscriptFromDom());
    if (existingFp && !seenTranscriptFingerprints.has(existingFp)) {
      seenTranscriptFingerprints.set(existingFp, lastLocationVideoId);
    }
    if (domTranscriptOwnerVideoId && domTranscriptOwnerVideoId !== nextVideoId) {
      domTranscriptOwnerVideoId = null;
    }
  }
  lastLocationVideoId = nextVideoId;
}

export function parseTimestampText(timeText: string): number | null {
  const parts = timeText.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  if (parts.length === 3) return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  return null;
}

export function readTranscriptFromDom(): TranscriptCue[] {
  const cues: TranscriptCue[] = [];

  // Modern 2025/2026 YouTube transcript DOM
  const viewModels = document.querySelectorAll('transcript-segment-view-model');
  if (viewModels && viewModels.length > 0) {
    viewModels.forEach((node) => {
      const timeText =
        node.querySelector('.ytwTranscriptSegmentViewModelTimestamp')?.textContent?.trim() || '';
      const bodyText =
        node.querySelector('span[role="text"], .ytAttributedStringHost')?.textContent?.trim() || '';
      const sec = parseTimestampText(timeText);
      if (sec !== null && bodyText) {
        cues.push({ startSec: sec, durationSec: 3, text: bodyText });
      }
    });
  }

  // Legacy YouTube transcript DOM fallback
  if (cues.length === 0) {
    const legacyNodes = document.querySelectorAll('ytd-transcript-segment-renderer');
    if (legacyNodes && legacyNodes.length > 0) {
      legacyNodes.forEach((node) => {
        const timeText = node.querySelector('.segment-timestamp')?.textContent?.trim() || '';
        const bodyText = node.querySelector('.segment-text')?.textContent?.trim() || '';
        const sec = parseTimestampText(timeText);
        if (sec !== null && bodyText) {
          cues.push({ startSec: sec, durationSec: 3, text: bodyText });
        }
      });
    }
  }

  // Fill durationSec from gap to next cue
  for (let i = 0; i < cues.length - 1; i++) {
    const curr = cues[i];
    const next = cues[i + 1];
    if (curr && next && next.startSec > curr.startSec) {
      curr.durationSec = Math.max(1, next.startSec - curr.startSec);
    }
  }
  return cues;
}

export function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export async function fetchTranscriptViaYouTubePanel(
  requestedVideoId: string,
  forceRefresh = false,
  expectedDurationSec = 0,
  // Filled in: whether the panel held cues not owned by the requested video when the capture
  // started (the post-SPA-navigation case; see TranscriptSource).
  capture: { replacedDom: boolean } = { replacedDom: false }
): Promise<TranscriptCue[]> {
  if (getVideoIdFromLocation() !== requestedVideoId) return [];

  // Wait for YouTube watch-flexy to bind the requested videoId before touching the transcript panel
  for (let i = 0; i < 20; i++) {
    if (getVideoIdFromLocation() !== requestedVideoId) return [];
    const flexyId = document.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
    if (flexyId === requestedVideoId) break;
    await waitMs(250);
  }
  if (getVideoIdFromLocation() !== requestedVideoId) return [];

  const existing = readTranscriptFromDom();
  const existingFp = computeTranscriptFingerprint(existing);
  if (
    !forceRefresh &&
    domTranscriptOwnerVideoId === requestedVideoId &&
    !isTranscriptFingerprintFromOtherVideo(existingFp, requestedVideoId, seenTranscriptFingerprints)
  ) {
    return existing;
  }

  const staleDomFp = domTranscriptOwnerVideoId !== requestedVideoId ? existingFp : undefined;
  capture.replacedDom = Boolean(staleDomFp);

  const panel = document.querySelector(
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]'
  );
  const wasExpanded =
    panel?.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';

  if (wasExpanded && (staleDomFp || forceRefresh)) {
    const closeBtn = document.querySelector(
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] #visibility-button button'
    ) as HTMLElement | null;
    closeBtn?.click();
    await waitMs(250);
  }

  let transcriptBtn: HTMLElement | null = null;
  let clickedExpand = false;

  // Wait for YouTube's watch metadata / description expander to hydrate
  for (let i = 0; i < 16; i++) {
    if (getVideoIdFromLocation() !== requestedVideoId) return [];
    transcriptBtn = document.querySelector(
      'ytd-video-description-transcript-section-renderer button'
    ) as HTMLElement | null;
    if (transcriptBtn) break;

    if (!clickedExpand) {
      const expandBtn = document.querySelector(
        'ytd-text-inline-expander #expand, #description-inline-expander #expand, #expand'
      ) as HTMLElement | null;
      if (expandBtn) {
        expandBtn.click();
        clickedExpand = true;
      }
    }
    await waitMs(300);
  }

  if (!transcriptBtn || getVideoIdFromLocation() !== requestedVideoId) {
    return [];
  }

  transcriptBtn.click();

  for (let attempt = 0; attempt < 28; attempt++) {
    await waitMs(250);
    if (getVideoIdFromLocation() !== requestedVideoId) return [];
    const cues = readTranscriptFromDom();
    const fp = computeTranscriptFingerprint(cues);
    const lastCueStart = cues[cues.length - 1]?.startSec ?? 0;
    const exceedsDuration = transcriptExceedsDuration(lastCueStart, expectedDurationSec);
    if (
      !exceedsDuration &&
      !isTranscriptFingerprintFromOtherVideo(
        fp,
        requestedVideoId,
        seenTranscriptFingerprints,
        staleDomFp
      )
    ) {
      domTranscriptOwnerVideoId = requestedVideoId;
      seenTranscriptFingerprints.set(fp, requestedVideoId);
      if (!wasExpanded) {
        const closeBtn = document.querySelector(
          'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"] #visibility-button button'
        ) as HTMLElement | null;
        closeBtn?.click();
      }
      return cues;
    }
  }

  return [];
}

export async function fetchTranscriptForVideo(
  requestedVideoId: string,
  forceRefresh = false
): Promise<{
  videoId: string;
  cues: TranscriptCue[];
  error?: string;
  source?: TranscriptSource;
}> {
  markCurrentDomTranscriptStaleIfOwnerChanged(requestedVideoId);
  if (getVideoIdFromLocation() !== requestedVideoId) {
    return { videoId: requestedVideoId, cues: [] };
  }

  if (!forceRefresh && domTranscriptOwnerVideoId === requestedVideoId) {
    const ownedDom = readTranscriptFromDom();
    const ownedFp = computeTranscriptFingerprint(ownedDom);
    if (
      !isTranscriptFingerprintFromOtherVideo(ownedFp, requestedVideoId, seenTranscriptFingerprints)
    ) {
      return { videoId: requestedVideoId, cues: ownedDom, source: 'dom-panel' };
    }
  }

  let payload = collectVideoPayload();
  for (let w = 0; w < 10 && !payload.meta; w++) {
    await waitMs(200);
    if (getVideoIdFromLocation() !== requestedVideoId) {
      return { videoId: requestedVideoId, cues: [] };
    }
    payload = collectVideoPayload();
  }
  // collectVideoPayload only returns caption tracks from a player response whose videoId equals
  // the URL's (still the requested video here); the watch-HTML fallback below must name the
  // video explicitly to count as bound.
  let tracksMatchVideo = payload.captionTracks.length > 0 && payload.meta?.videoId === requestedVideoId;

  // If SPA just navigated and playerResponse hasn't updated yet, fetch watch HTML as fallback
  if (payload.captionTracks.length === 0 && requestedVideoId) {
    try {
      const htmlRes = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(requestedVideoId)}`, {
        credentials: 'include',
      });
      const html = await htmlRes.text();
      const parsed = extractBalancedJsonAfter(html, 'ytInitialPlayerResponse =');
      const vd = parsed?.videoDetails as { videoId?: string } | undefined;
      if (parsed && (!vd?.videoId || vd.videoId === requestedVideoId)) {
        const tracks = extractCaptionTracks(parsed);
        if (tracks.length > 0) {
          payload = { ...payload, captionTracks: tracks };
          tracksMatchVideo = vd?.videoId === requestedVideoId;
        }
      }
    } catch {
      // ignore fallback HTML fetch errors
    }
  }

  if (getVideoIdFromLocation() !== requestedVideoId) {
    return { videoId: requestedVideoId, cues: [] };
  }

  const track = pickBestTrack(payload.captionTracks);
  const trackSource: TranscriptSource | undefined =
    track && captionTrackBoundToVideo(track.baseUrl, requestedVideoId, tracksMatchVideo)
      ? 'caption-track'
      : undefined;
  if (track) {
    // Try JSON3 first
    try {
      const sep = track.baseUrl.includes('?') ? '&' : '?';
      const jsonUrl = track.baseUrl.includes('fmt=')
        ? track.baseUrl.replace(/fmt=[^&]+/, 'fmt=json3')
        : `${track.baseUrl}${sep}fmt=json3`;

      const res = await fetch(jsonUrl, { credentials: 'include' });
      if (res.ok) {
        const raw = await res.text();
        if (raw.trim().startsWith('{')) {
          const parsed = parseJson3Transcript(JSON.parse(raw));
          if (getVideoIdFromLocation() !== requestedVideoId) {
            return { videoId: requestedVideoId, cues: [] };
          }
          const fp = computeTranscriptFingerprint(parsed);
          if (
            parsed.length > 0 &&
            !isTranscriptFingerprintFromOtherVideo(fp, requestedVideoId, seenTranscriptFingerprints)
          ) {
            seenTranscriptFingerprints.set(fp, requestedVideoId);
            return { videoId: requestedVideoId, cues: parsed, source: trackSource };
          }
        }
      }
    } catch {
      // fall through to XML
    }

    // Fallback to default XML timedtext
    try {
      const res = await fetch(track.baseUrl, { credentials: 'include' });
      if (res.ok) {
        const xml = await res.text();
        const parsed = parseXmlTranscript(xml);
        if (getVideoIdFromLocation() !== requestedVideoId) {
          return { videoId: requestedVideoId, cues: [] };
        }
        const fp = computeTranscriptFingerprint(parsed);
        if (
          parsed.length > 0 &&
          !isTranscriptFingerprintFromOtherVideo(fp, requestedVideoId, seenTranscriptFingerprints)
        ) {
          seenTranscriptFingerprints.set(fp, requestedVideoId);
          return { videoId: requestedVideoId, cues: parsed, source: trackSource };
        }
      }
    } catch {
      // ignore
    }
  }

  // Fallback to YouTube's native transcript drawer (handles PoToken / exp=xpe tracks)
  const panelCapture = { replacedDom: false };
  const panelCues = await fetchTranscriptViaYouTubePanel(
    requestedVideoId,
    forceRefresh,
    payload.meta?.durationSec ?? 0,
    panelCapture
  );
  if (getVideoIdFromLocation() !== requestedVideoId) {
    return { videoId: requestedVideoId, cues: [] };
  }
  if (panelCues.length > 0) {
    return {
      videoId: requestedVideoId,
      cues: panelCues,
      source: panelCapture.replacedDom ? 'dom-panel-replaced' : 'dom-panel',
    };
  }

  // No caption track at all is not a failure: no `error`, so the isolated world reports
  // "no captions" ('unavailable'). A track that could not be read is a capture failure.
  if (!track) return { videoId: requestedVideoId, cues: [] };
  return {
    videoId: requestedVideoId,
    cues: [],
    error:
      'YouTube protected this transcript with PoToken; click "Show transcript" in the description and hit Refresh.',
  };
}
