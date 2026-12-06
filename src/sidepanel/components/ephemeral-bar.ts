/**
 * F4 "Not saved — Keep in Library / Discard" bar for an analysis made with ANALYZE_EPHEMERAL.
 * Self-contained: the integrator mounts it once and calls show()/hide()/refresh().
 */
import type { EphemeralEntry } from '../../shared/ephemeral-analysis';
import type { KnowledgeEntry, RuntimeMessage } from '../../shared/types';
import { icon } from '../icons';

export interface EphemeralBarDeps {
  sendMessage: (msg: RuntimeMessage) => Promise<unknown>;
  showError: (err: unknown, fallback: string) => void;
  /** Called with the saved entry after "Keep in Library" succeeds. */
  onKept?: (entry: KnowledgeEntry) => void;
  /** Called after "Discard" succeeded (the panel should clear the chapters it shows for this video). */
  onDiscarded?: (videoId: string) => void;
  /** Called after every refresh() that was not overtaken by a newer one, with what the store holds. */
  onRefreshed?: (videoId: string, entry: EphemeralEntry | null) => void;
}

export interface EphemeralBarHandle {
  show: (entry: EphemeralEntry) => void;
  hide: () => void;
  /** Re-reads the session store (GET_EPHEMERAL) and shows or hides the bar for this video. */
  refresh: (videoId: string | null | undefined) => Promise<void>;
  /** The videoId the bar currently shows, or null when hidden. */
  shownVideoId: () => string | null;
  destroy: () => void;
}

interface Resp {
  ok?: boolean;
  entry?: unknown;
  error?: string;
}

/**
 * Pure: a monotonically increasing token so that only the newest async request may update the
 * bar. `next()` starts a request; `isCurrent(t)` is false once a newer request (or a manual
 * show/hide) happened.
 */
export function createSequence() {
  let seq = 0;
  return {
    next: () => ++seq,
    isCurrent: (token: number) => token === seq,
  };
}

/** Pure: the entry GET_EPHEMERAL returned, if it really is the unsaved analysis of `videoId`. */
export function ephemeralFromResponse(res: unknown, videoId: string): EphemeralEntry | null {
  const entry = (res as Resp | null | undefined)?.entry as EphemeralEntry | null | undefined;
  return entry && typeof entry === 'object' && entry.ephemeral === true && entry.videoId === videoId ? entry : null;
}

export function mountEphemeralBar(container: HTMLElement, deps: EphemeralBarDeps): EphemeralBarHandle {
  const root = document.createElement('div');
  root.className = 'ephemeral-bar';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Unsaved analysis');
  root.hidden = true;

  const text = document.createElement('span');
  text.className = 'ephemeral-bar-text';
  const label = document.createElement('span');
  label.className = 'ephemeral-bar-label';
  label.append(icon('info', 14), document.createTextNode('Not saved'));
  const sub = document.createElement('span');
  sub.className = 'ephemeral-bar-sub';
  sub.textContent = 'Kept for this browser session only.';
  text.append(label, sub);

  const keep = document.createElement('button');
  keep.type = 'button';
  keep.className = 'btn btn-primary btn-sm ephemeral-keep';
  keep.textContent = 'Keep in Library';

  const discard = document.createElement('button');
  discard.type = 'button';
  discard.className = 'btn btn-ghost btn-sm ephemeral-discard';
  discard.textContent = 'Discard';

  root.append(text, keep, discard);
  container.append(root);

  let videoId: string | null = null;
  let busy = false;
  // Every show/hide/refresh takes a token; a late GET_EPHEMERAL reply for an older video is ignored.
  const seq = createSequence();

  const setBusy = (on: boolean) => {
    busy = on;
    keep.disabled = on;
    discard.disabled = on;
    root.setAttribute('aria-busy', on ? 'true' : 'false');
  };

  const showEntry = (entry: EphemeralEntry) => {
    videoId = entry.videoId;
    keep.setAttribute('aria-label', `Keep "${entry.title}" in Library`);
    discard.setAttribute('aria-label', `Discard unsaved analysis of "${entry.title}"`);
    setBusy(false);
    root.hidden = false;
  };
  const hideBar = () => {
    videoId = null;
    root.hidden = true;
  };

  const onKeep = async () => {
    if (!videoId || busy) return;
    const id = videoId;
    setBusy(true);
    try {
      const res = (await deps.sendMessage({ type: 'KEEP_EPHEMERAL', videoId: id })) as Resp | undefined;
      if (!res?.ok) throw new Error(res?.error ?? 'Could not save to Library.');
      // Only hide if the bar still shows that video (the user may have switched meanwhile).
      if (videoId === id) {
        seq.next();
        hideBar();
      }
      deps.onKept?.(res.entry as KnowledgeEntry);
    } catch (err) {
      deps.showError(err, 'Could not save to Library.');
    } finally {
      setBusy(false);
    }
  };

  const onDiscard = async () => {
    if (!videoId || busy) return;
    const id = videoId;
    setBusy(true);
    try {
      const res = (await deps.sendMessage({ type: 'DISCARD_EPHEMERAL', videoId: id })) as Resp | undefined;
      if (!res?.ok) throw new Error(res?.error ?? 'Could not discard the analysis.');
      if (videoId === id) {
        seq.next();
        hideBar();
      }
      deps.onDiscarded?.(id);
    } catch (err) {
      deps.showError(err, 'Could not discard the analysis.');
    } finally {
      setBusy(false);
    }
  };

  keep.addEventListener('click', onKeep);
  discard.addEventListener('click', onDiscard);

  return {
    show(entry) {
      seq.next();
      showEntry(entry);
    },
    hide() {
      seq.next();
      hideBar();
    },
    shownVideoId: () => videoId,
    async refresh(id) {
      const token = seq.next();
      if (!id) {
        hideBar();
        return;
      }
      let entry: EphemeralEntry | null = null;
      try {
        entry = ephemeralFromResponse(await deps.sendMessage({ type: 'GET_EPHEMERAL', videoId: id }), id);
      } catch {
        entry = null;
      }
      if (!seq.isCurrent(token)) return;
      if (entry) showEntry(entry);
      else hideBar();
      deps.onRefreshed?.(id, entry);
    },
    destroy() {
      seq.next();
      keep.removeEventListener('click', onKeep);
      discard.removeEventListener('click', onDiscard);
      root.remove();
    },
  };
}
