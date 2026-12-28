/** Runs after the real panel bundle: waits for the first video render, then mounts the chosen idea. */
import { ideas } from './ideas';

const params = new URLSearchParams(location.search);
const variant = ideas.find((i) => i.id === params.get('idea'))?.variants.find((v) => v.id === params.get('variant'));
const workspace = document.getElementById('video-workspace')!;

/** Outlines whatever the idea added, so a small change is easy to find in a full panel. */
function mountMarked(mount: () => void) {
  const added = new MutationObserver(() => {});
  added.observe(document.body, { childList: true, subtree: true });
  mount();
  for (const node of added.takeRecords().flatMap((record) => [...record.addedNodes])) {
    if (node instanceof HTMLElement && !node.ariaHidden) node.dataset.mockNew = '';
  }
  added.disconnect();
  const style = document.createElement('style');
  style.textContent = `
    [data-mock-new] { outline: 3px solid #ff2d9b; outline-offset: 3px; border-radius: 4px; }
    [data-mock-new]::after { content: 'NEW'; margin-left: 6px; padding: 1px 5px; border-radius: 4px; background: #c2006b; color: #fff; font: 700 10px/1.4 system-ui, sans-serif; justify-self: start; }`;
  document.head.append(style);
}

function mountWhenReady(): boolean {
  if (workspace.classList.contains('hidden')) return false;
  // Zoom inside the frame, so the layout keeps the width chosen in the gallery.
  document.documentElement.style.zoom = params.get('zoom') ?? '1';
  if (variant) {
    if (params.get('mark') === '1') mountMarked(variant.mount);
    else variant.mount();
  }
  // ?open=1 shows the idea's details straight away (used for screenshots).
  if (variant && params.get('open') === '1') {
    (document.querySelector<HTMLElement>('.mock-cost') ?? document.getElementById('tldr-toggle-btn'))?.click();
  }
  document.documentElement.dataset.mockReady = 'true';
  return true;
}

if (!mountWhenReady()) {
  const observer = new MutationObserver(() => {
    if (mountWhenReady()) observer.disconnect();
  });
  observer.observe(workspace, { attributes: true, attributeFilter: ['class'] });
}
