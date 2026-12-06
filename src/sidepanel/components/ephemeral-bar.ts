/**
 * F4 "Not saved — Keep in Library / Discard" bar for an analysis made with ANALYZE_EPHEMERAL.
 * Self-contained: the integrator mounts it once and calls show()/hide()/refresh().
 */
import type { EphemeralEntry } from '../../shared/ephemeral-analysis';
import type { KnowledgeEntry, RuntimeMessage } from '../../shared/types';

export interface EphemeralBarDeps {
  sendMessage: (msg: RuntimeMessage) => Promise<unknown>;
  showError: (err: unknown, fallback: string) => void;
  /** Called with the saved entry after "Keep in Library" succeeds. */
  onKept?: (entry: KnowledgeEntry) => void;
  /** Called after "Discard" (the panel should clear the chapters it shows for this video). */
  onDiscarded?: (videoId: string) => void;
}

export interface EphemeralBarHandle {
  show: (entry: EphemeralEntry) => void;
  hide: () => void;
  /** Re-reads the session store (GET_EPHEMERAL) and shows or hides the bar for this video. */
  refresh: (videoId: string | null | undefined) => Promise<void>;
  destroy: () => void;
}

interface Resp {
  ok?: boolean;
  entry?: unknown;
  error?: string;
}

export function mountEphemeralBar(container: HTMLElement, deps: EphemeralBarDeps): EphemeralBarHandle {
  const root = document.createElement('div');
  root.className = 'ephemeral-bar';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Unsaved analysis');
  root.hidden = true;

  const label = document.createElement('span');
  label.className = 'ephemeral-bar-label';
  label.textContent = 'Not saved';

  const keep = document.createElement('button');
  keep.type = 'button';
  keep.className = 'btn btn-sm btn-primary ephemeral-keep';
  keep.textContent = 'Keep in Library';

  const discard = document.createElement('button');
  discard.type = 'button';
  discard.className = 'btn btn-sm ephemeral-discard';
  discard.textContent = 'Discard';

  root.append(label, keep, discard);
  container.append(root);

  let videoId: string | null = null;
  let busy = false;

  const setBusy = (on: boolean) => {
    busy = on;
    keep.disabled = on;
    discard.disabled = on;
    root.setAttribute('aria-busy', on ? 'true' : 'false');
  };

  const show = (entry: EphemeralEntry) => {
    videoId = entry.videoId;
    keep.setAttribute('aria-label', `Keep "${entry.title}" in Library`);
    discard.setAttribute('aria-label', `Discard unsaved analysis of "${entry.title}"`);
    setBusy(false);
    root.hidden = false;
  };
  const hide = () => {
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
      hide();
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
      await deps.sendMessage({ type: 'DISCARD_EPHEMERAL', videoId: id });
      hide();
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
    show,
    hide,
    async refresh(id) {
      if (!id) return hide();
      try {
        const res = (await deps.sendMessage({ type: 'GET_EPHEMERAL', videoId: id })) as Resp | undefined;
        const entry = res?.entry as EphemeralEntry | null | undefined;
        if (entry && entry.ephemeral === true && entry.videoId === id) show(entry);
        else hide();
      } catch {
        hide();
      }
    },
    destroy() {
      keep.removeEventListener('click', onKeep);
      discard.removeEventListener('click', onDiscard);
      root.remove();
    },
  };
}
