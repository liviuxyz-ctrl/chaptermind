import type { ProtectedSpan } from '../../shared/protected-spans';
import { currentVideoId, protectedSpans, setProtectedSpans, state } from '../state';
import { broadcastStateToPanel, sendRuntimeMessage } from '../runtime';

/** #21: pin a span for this video (optimistically here, persisted by the service worker). */
export function pinSpan(span: ProtectedSpan) {
  const videoId = currentVideoId;
  if (!videoId) return;
  setProtectedSpans([...protectedSpans.filter((s) => s.id !== span.id), span]);
  state.protectedSpans = protectedSpans;
  void sendRuntimeMessage<{ spans?: ProtectedSpan[] }>({
    type: 'PROTECTED_SPAN_SET',
    videoId,
    span,
    protected: true,
  })
    .then((res) => {
      if (currentVideoId !== videoId || !Array.isArray(res?.spans)) return;
      setProtectedSpans(res.spans);
      state.protectedSpans = protectedSpans;
      broadcastStateToPanel(true);
    })
    .catch(() => {});
  broadcastStateToPanel(true);
}
