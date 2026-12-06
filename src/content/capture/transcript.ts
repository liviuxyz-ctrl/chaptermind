import { verifyTranscriptOwnership } from '../../shared/transcript';
import { state } from '../state';

// Fingerprint -> videoId of transcripts this tab has already accepted (G-4 ownership check).
export const seenTranscriptFingerprints = new Map<string, string>();

export function updateTranscriptVerification() {
  if (!state.meta || state.transcript.length === 0) {
    state.transcriptVerification = undefined;
    return;
  }
  state.transcriptVerification = verifyTranscriptOwnership(
    state.meta,
    state.transcript,
    seenTranscriptFingerprints
  );
}
