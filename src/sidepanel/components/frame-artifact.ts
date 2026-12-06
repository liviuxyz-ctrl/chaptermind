/**
 * Snap frame (v0.4 Phase 5, preview): the result card on the Now tab and the saved-frames list in
 * an expanded Library card. DOM only; the panel tabs pass the actions in.
 */
import type { FrameArtifact } from '../../shared/frame-artifact';
import { formatTimestamp } from '../../shared/chapters';
import { S } from '../strings';
import { button, iconButton } from './button';
import { pill } from './chip';

export interface FrameCardActions {
  onSeek: (sec: number) => void;
  onCopy: (text: string) => void;
  onClose: () => void;
}

function kindPill(kind: string) {
  return pill({ label: S.frameKind[kind] ?? S.frameKind.other!, tone: 'info', className: 'frame-kind-pill' });
}

function seekLink(sec: number, onSeek: (sec: number) => void, label?: string): HTMLButtonElement {
  const ts = formatTimestamp(sec);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'link-btn ts-badge frame-seek';
  btn.textContent = label ?? ts;
  btn.title = S.jumpTo(ts);
  btn.setAttribute('aria-label', S.jumpTo(ts));
  btn.addEventListener('click', () => onSeek(sec));
  return btn;
}

function textBlock(art: FrameArtifact): HTMLPreElement {
  const pre = document.createElement('pre');
  pre.className = 'frame-text mono';
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', S.frameText);
  pre.textContent = art.text || art.summary;
  return pre;
}

/** Fills `box` with the card for a freshly read frame. */
export function renderFrameResult(box: HTMLElement, art: FrameArtifact, actions: FrameCardActions): void {
  box.textContent = '';
  const ts = formatTimestamp(art.timeSec);
  const head = document.createElement('div');
  head.className = 'frame-head';
  const title = document.createElement('span');
  title.className = 'section-title';
  title.textContent = S.frameHeading(ts);
  const btns = document.createElement('div');
  btns.className = 'btn-row';
  btns.append(
    button({ label: S.frameCopy, icon: 'copy', className: 'frame-copy-btn', onClick: () => actions.onCopy(art.text || art.summary) }),
    iconButton({ icon: 'close', label: S.frameClose, className: 'frame-close-btn', onClick: () => actions.onClose() })
  );
  head.append(kindPill(art.kind), title, seekLink(art.timeSec, actions.onSeek), btns);
  box.appendChild(head);
  if (art.summary) {
    const p = document.createElement('p');
    p.className = 'frame-summary';
    p.textContent = art.summary;
    box.appendChild(p);
  }
  box.appendChild(textBlock(art));
  box.classList.remove('hidden');
}

/** The "On screen" list of a Library card: seek link, kind, summary and a remove button per frame. */
export function renderFrameList(
  videoId: string,
  artifacts: FrameArtifact[],
  actions: { onSeek: (sec: number) => void; onRemove: (art: FrameArtifact) => void }
): HTMLElement | null {
  if (artifacts.length === 0) return null;
  const wrap = document.createElement('div');
  wrap.className = 'frame-list';
  const heading = document.createElement('div');
  heading.className = 'field-label';
  heading.textContent = S.framesInLibrary;
  wrap.appendChild(heading);
  artifacts.forEach((art, i) => {
    const ts = formatTimestamp(art.timeSec);
    const row = document.createElement('div');
    row.className = 'frame-row';
    row.dataset.artifactId = art.id;
    const top = document.createElement('div');
    top.className = 'frame-row-top';
    const summary = document.createElement('span');
    summary.className = 'frame-row-summary';
    summary.textContent = art.summary || art.text.split('\n')[0] || '';
    const remove = iconButton({
      icon: 'trash',
      label: S.frameRemove(ts),
      className: 'frame-remove-btn',
      focusKey: `card:${videoId}:frame:${i}:remove`,
      onClick: () => actions.onRemove(art),
    });
    top.append(seekLink(art.timeSec, actions.onSeek), kindPill(art.kind), summary, remove);
    row.append(top);
    if (art.text) row.appendChild(textBlock(art));
    wrap.appendChild(row);
  });
  return wrap;
}
