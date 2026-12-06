import type { ActiveVideoState } from '../../shared/types';

/** Shown when YouTube simply has no caption track for the video (not a failure). */
export const NO_CAPTIONS_MESSAGE = 'YouTube has no captions for this video.';

/**
 * Status for a CHAPTERMIND_TRANSCRIPT_RESULT from the MAIN world. The MAIN world sends `error`
 * only when captions exist but could not be read (PoToken, a thrown capture); an empty result
 * without an error means the video has no captions. The panel and the headless queue can tell
 * the two apart by status ('unavailable' vs 'error') and by message.
 */
export function transcriptOutcome(
  cueCount: number,
  error: string | undefined
): { status: ActiveVideoState['transcriptStatus']; error: string | undefined } {
  if (cueCount > 0) return { status: 'ready', error: undefined };
  if (error) return { status: 'error', error };
  return { status: 'unavailable', error: NO_CAPTIONS_MESSAGE };
}
