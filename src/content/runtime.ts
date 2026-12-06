import type { RuntimeMessage } from '../shared/types';
import { IS_HEADLESS_TAB, currentVideoId, state } from './state';
import { contentLifecycle, isContextInvalidatedError } from './lifecycle';

export function sendRuntimeMessage<T = unknown>(message: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    // The extension was reloaded or removed: stop this orphaned script instead of calling into a
    // dead context again on every tick (see lifecycle.ts).
    if (!contentLifecycle.check()) {
      reject(new Error('Extension context invalidated.'));
      return;
    }
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response as T);
      });
    } catch (err) {
      if (isContextInvalidatedError(err)) contentLifecycle.stop();
      reject(err);
    }
  });
}

export function broadcastStateToPanel(force = false) {
  if (IS_HEADLESS_TAB) return;
  if (!force && !state.meta) return;
  if (state.meta && state.meta.videoId !== currentVideoId) return;
  void sendRuntimeMessage({
    type: 'VIDEO_STATE_CHANGED',
    state: { ...state },
  }).catch(() => {
    // Side panel might be closed; safe to ignore
  });
}
