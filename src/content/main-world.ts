// MAIN-world entry (bundled as an IIFE, injected at document_start).
// S-2: ./main-world/handshake captures the browser primitives the private channel needs; it must
// stay the FIRST import so the bundle evaluates it before any other ChapterMind code.
import {
  bridge,
  eventStopImmediate,
  msgEventData,
  msgEventOrigin,
  msgEventPorts,
  msgEventSource,
  pageOrigin,
  pageWindow,
  portStart,
  reflectApply,
  targetAddListener,
  wrapPort,
} from './main-world/handshake';
import { collectVideoPayload, getVideoIdFromLocation, type MoviePlayerElement } from './main-world/payload';
import { fetchTranscriptForVideo, markCurrentDomTranscriptStaleIfOwnerChanged } from './main-world/transcript';
import { createSingleFlight } from '../shared/single-flight';

let postVideoRetryTimer: number | null = null;
const transcriptCaptures = createSingleFlight<Awaited<ReturnType<typeof fetchTranscriptForVideo>>>();

function postVideoData(attempt = 0) {
  const videoId = getVideoIdFromLocation();
  markCurrentDomTranscriptStaleIfOwnerChanged(videoId);

  const payload = collectVideoPayload();
  if (videoId && !payload.meta && attempt < 12) {
    if (postVideoRetryTimer !== null) window.clearTimeout(postVideoRetryTimer);
    postVideoRetryTimer = window.setTimeout(() => {
      postVideoRetryTimer = null;
      if (getVideoIdFromLocation() === videoId) {
        postVideoData(attempt + 1);
      }
    }, 300);
    return;
  }

  // Before the handshake there is nobody to tell; the isolated script asks again once connected.
  bridge.send({
    source: 'chaptermind-main',
    type: 'CHAPTERMIND_VIDEO_DATA',
    payload,
  });
}

function handleIsolatedRequest(raw: unknown) {
  // Shape/size validation still runs on every message that arrives on the private port.
  const data = bridge.handlePortMessage(raw);
  if (!data) return;

  if (data.type === 'CHAPTERMIND_REQUEST_VIDEO_DATA') {
    postVideoData(0);
  } else if (data.type === 'CHAPTERMIND_FETCH_TRANSCRIPT') {
    const videoId = data.videoId;
    // Repeated Refresh clicks (or a refresh during the load) join the capture already running for
    // this video instead of starting another one that opens and closes the same transcript panel.
    void transcriptCaptures
      .run(`${videoId}|${data.forceRefresh ? 1 : 0}`, () => fetchTranscriptForVideo(videoId, data.forceRefresh))
      .catch((err: unknown) => ({
        videoId,
        cues: [],
        // A thrown capture used to send nothing, leaving the panel on "loading" forever.
        error: `Transcript capture failed: ${err instanceof Error ? err.message : String(err)}`,
      }))
      .then((result) => {
        bridge.send({
          source: 'chaptermind-main',
          type: 'CHAPTERMIND_TRANSCRIPT_RESULT',
          payload: result,
        });
      });
  } else if (data.type === 'CHAPTERMIND_SEEK_TO') {
    const target = Math.max(0, data.seconds);
    const player = document.getElementById('movie_player') as MoviePlayerElement | null;
    if (player && typeof player.seekTo === 'function') {
      if (typeof player.getPlayerState === 'function' && player.getPlayerState() === -1) {
        player.playVideo?.();
      }
      player.seekTo(target, true);
    } else {
      const video = document.querySelector('video');
      if (video) video.currentTime = target;
    }
  }
}

// S-2 handshake. Registered at document_start as a capture listener, so it is the first
// 'message' listener on window and runs before any listener a page script adds later. The
// claimed event is stopped here, so later page listeners never see it or its port. Window
// messages other than the handshake are not acted on at all.
reflectApply(targetAddListener, pageWindow, [
  'message',
  (event: MessageEvent) => {
    if (reflectApply(msgEventSource, event, []) !== pageWindow) return;
    if (reflectApply(msgEventOrigin, event, []) !== pageOrigin) return;
    const ports = reflectApply(msgEventPorts, event, []) as readonly MessagePort[];
    const port = ports.length === 1 ? ports[0] : undefined;
    if (!port) return;
    const result = bridge.offer(reflectApply(msgEventData, event, []), [wrapPort(port)]);
    if (result === 'ignored') return;
    reflectApply(eventStopImmediate, event, []);
    if (result === 'claimed') {
      reflectApply(targetAddListener, port, [
        'message',
        (e: MessageEvent) => handleIsolatedRequest(reflectApply(msgEventData, e, [])),
      ]);
      reflectApply(portStart, port, []);
    }
  },
  true,
]);

window.addEventListener('yt-navigate-start', () => {
  markCurrentDomTranscriptStaleIfOwnerChanged(null);
});
window.addEventListener('yt-navigate-finish', () => {
  setTimeout(() => postVideoData(0), 300);
});
window.addEventListener('yt-page-data-updated', () => {
  setTimeout(() => postVideoData(0), 300);
});
