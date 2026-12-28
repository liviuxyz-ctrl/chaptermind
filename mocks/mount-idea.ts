/** Runs after the real panel bundle: waits for the first video render, then mounts the chosen idea. */
import { ideas } from './ideas';

const params = new URLSearchParams(location.search);
const variant = ideas.find((i) => i.id === params.get('idea'))?.variants.find((v) => v.id === params.get('variant'));
const workspace = document.getElementById('video-workspace')!;

function mountWhenReady(): boolean {
  if (workspace.classList.contains('hidden')) return false;
  variant?.mount();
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
