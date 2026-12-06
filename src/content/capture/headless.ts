import { IS_HEADLESS_TAB, currentVideoId, state } from '../state';
import { sendRuntimeMessage } from '../runtime';

let headlessReportedVideoId: string | null = null;

export function setHeadlessReportedVideoId(next: string | null) {
  headlessReportedVideoId = next;
}

export function maybeReportHeadlessCapture() {
  if (!IS_HEADLESS_TAB || !currentVideoId) return;
  if (headlessReportedVideoId === currentVideoId) return;
  if (state.transcriptStatus === 'loading') return;
  headlessReportedVideoId = currentVideoId;
  void sendRuntimeMessage({
    type: 'HEADLESS_TRANSCRIPT_CAPTURED',
    videoId: currentVideoId,
    meta: state.meta,
    transcript: state.transcript,
    youtubeChapters: state.youtubeChapters,
    error: state.transcriptError,
  }).catch(() => {});
}
