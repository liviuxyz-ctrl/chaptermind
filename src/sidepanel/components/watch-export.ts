import { downloadTextFile, sanitizeFilename } from '../dom-utils';
import { S } from '../strings';
import { showBanner } from './banner';
import { bindMenu, setMenuItemChecked } from './menu';
import type { SavedView } from './saved-captions';
import { exportExclusions, watchCopy, watchFile, type WatchCaptions } from './watch-captions';

/** The export is a fresh review of this video, independent of scrolling, search and reader visibility. */
export function bindWatchExport(current: () => WatchCaptions | null, language: () => SavedView) {
  const trigger = document.querySelector<HTMLButtonElement>('#transcript-actions-btn')!;
  const menu = document.getElementById('transcript-actions-menu')!;
  const status = document.getElementById('transcript-export-count')!;
  const omitCommunity = document.getElementById('export-omit-community')!;
  const omitAi = document.getElementById('export-omit-ai')!;
  const tracks = menu.querySelectorAll<HTMLButtonElement>('[data-file-track]');
  const actions = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
  let reviewed: WatchCaptions | null = null;
  let mode: SavedView = 'Original';
  let community = true;
  let ai = true;

  function sourceToggle(button: HTMLElement, count: number, checked: boolean) {
    button.hidden = !count;
    button.querySelector<HTMLElement>('.menu-hint')!.textContent = String(count);
    setMenuItemChecked(button, checked);
  }

  function paint() {
    const data = reviewed;
    const lines = data?.track.lines ?? [];
    const hidden = data && exportExclusions(data, community, ai);
    const count = lines.length - (hidden?.size ?? 0);
    const translated = lines.some(line => line.translation?.trim());
    if (!translated) mode = 'Original';
    sourceToggle(omitCommunity, data?.community.size ?? 0, community);
    sourceToggle(omitAi, data?.ai.size ?? 0, ai);
    document.getElementById('transcript-export-language')!.hidden = !translated;
    for (const button of tracks) {
      button.hidden = !translated;
      setMenuItemChecked(button, button.dataset.fileTrack === mode);
      if (button.dataset.fileTrack === 'Translated') {
        button.querySelector<HTMLElement>('.menu-label')!.textContent = data?.track.language || 'Translated';
      }
    }
    const original = mode === 'Original' ? 0 : lines.reduce((n, line, i) =>
      n + Number(!hidden?.has(i) && !line.translation?.trim()), 0);
    const label = mode === 'Translated' ? data?.track.language || mode : mode;
    status.textContent = count + ' of ' + lines.length + (lines.length === 1 ? ' line' : ' lines') + ' · ' + label +
      (original ? ' · ' + original + ' in original language' : '');
    for (const action of actions) action.disabled = !count;
  }

  const ctrl = bindMenu(trigger, menu, {
    onOpen() {
      reviewed = current();
      mode = language();
      community = ai = true;
      paint();
    },
  });
  const invalidate = () => {
    reviewed = null;
    if (ctrl.isOpen()) ctrl.close(menu.contains(document.activeElement));
  };
  function valid() {
    if (ctrl.isOpen() && reviewed && reviewed === current()) return reviewed;
    invalidate();
    return null;
  }
  function change(button: HTMLElement, update: () => void) {
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (!valid()) return;
      update();
      paint();
    });
  }
  change(omitCommunity, () => { community = !community; });
  change(omitAi, () => { ai = !ai; });
  for (const button of tracks) {
    change(button, () => {
      const track = button.dataset.fileTrack;
      if (track === 'Original' || track === 'Translated' || track === 'Both') mode = track;
    });
  }

  const copy = async (withTimestamps: boolean) => {
    const data = valid();
    if (!data) return;
    const hidden = exportExclusions(data, community, ai);
    const result = watchCopy(data, mode, hidden, withTimestamps);
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result);
      if (current() === data) showBanner(S.transcriptCopied(data.track.lines.length - hidden.size), 'success');
    } catch {
      if (current() === data) showBanner(S.transcriptCopyFailed, 'error');
    }
  };
  document.getElementById('copy-transcript-btn')!.addEventListener('click', () => void copy(true));
  document.getElementById('copy-transcript-text-btn')!.addEventListener('click', () => void copy(false));
  for (const type of ['txt', 'srt'] as const) {
    document.getElementById('export-transcript-' + type + '-btn')!.addEventListener('click', () => {
      const data = valid();
      if (!data) return;
      const hidden = exportExclusions(data, community, ai);
      const content = watchFile(data, mode, hidden, type);
      if (!content) {
        showBanner(S.transcriptFileFailed, 'error');
        return;
      }
      const suffix = hidden.size ? '-filtered' : '';
      downloadTextFile(sanitizeFilename(data.meta.title) + '-' + mode.toLowerCase() + suffix + '.' + type, content,
        type === 'srt' ? 'application/x-subrip;charset=utf-8' : 'text/plain;charset=utf-8');
      showBanner(S.transcriptDownloaded, 'success');
    });
  }
  return invalidate;
}
