/** Pinned spans store (#21). */

import {
  PROTECTED_SPANS_STORAGE_KEY,
  getVideoProtectedSpans,
  sanitizeProtectedStore,
  setSpanProtected,
  type ProtectedSpan,
  type ProtectedSpanStore,
} from '../../shared/protected-spans';

// #21: pinned spans per video. Writes are serialised so concurrent pins never lose each other.
let protectedSpansWrite: Promise<unknown> = Promise.resolve();

export async function loadProtectedStore(): Promise<ProtectedSpanStore> {
  const stored = await chrome.storage.local.get(PROTECTED_SPANS_STORAGE_KEY);
  return sanitizeProtectedStore(stored[PROTECTED_SPANS_STORAGE_KEY]);
}

export function updateProtectedSpan(videoId: string, span: ProtectedSpan, on: boolean): Promise<ProtectedSpan[]> {
  const run = protectedSpansWrite.then(async () => {
    const store = setSpanProtected(await loadProtectedStore(), videoId, span, on);
    await chrome.storage.local.set({ [PROTECTED_SPANS_STORAGE_KEY]: store });
    const spans = getVideoProtectedSpans(store, videoId);
    const update = { type: 'PROTECTED_SPANS_UPDATED' as const, videoId, spans };
    chrome.runtime.sendMessage(update).catch(() => {});
    const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    for (const tab of tabs) {
      if (tab.id) chrome.tabs.sendMessage(tab.id, update).catch(() => {});
    }
    return spans;
  });
  protectedSpansWrite = run.catch(() => {});
  return run;
}
