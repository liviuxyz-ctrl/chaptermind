/** Top-of-panel status banner, with optional action button and friendly error mapping. */
import { FRIENDLY_ACTION_LABELS, friendlyError, type FriendlyAction } from '../friendly-error';
import { refreshActiveVideo } from '../messaging';
import { PanelWaitTimeout } from './job-row';
import { openAiEngineSettings, openSearchIndexSettings } from './tab-nav';
import { requestConfiguredEndpointAccess } from './permission-banner';
import { aiProviderLabels } from '../tabs/settings';
import { icon } from '../icons';

let bannerHideTimer: number | null = null;

export interface BannerAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export function showBanner(
  text: string,
  kind: 'info' | 'success' | 'error' = 'info',
  action?: BannerAction
) {
  const el = document.getElementById('banner');
  if (!el) return;
  el.textContent = '';
  // Kind is shown by an icon as well as colour.
  el.appendChild(icon(kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'info', 15));
  const msg = document.createElement('span');
  msg.className = 'banner-text';
  msg.textContent = text;
  el.appendChild(msg);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm banner-action';
    btn.textContent = action.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideBanner();
      void action.onClick();
    });
    el.appendChild(btn);
  }
  el.className = `banner ${kind}`;
  if (bannerHideTimer) window.clearTimeout(bannerHideTimer);
  if (kind !== 'error') {
    // Give the user a little longer when there is something to click (e.g. Undo).
    bannerHideTimer = window.setTimeout(() => hideBanner(), action ? 10_000 : 6500);
  }
}

export function hideBanner() {
  document.getElementById('banner')?.classList.add('hidden');
}

/**
 * U-9 / U-10: every error banner goes through friendlyError(). The mapped action becomes the
 * banner button; the raw text goes to the console and the banner's tooltip ("Details").
 */
export function showErrorBanner(err: unknown, fallback: string, opts: { retry?: () => void } = {}) {
  if (err instanceof PanelWaitTimeout) {
    showBanner(err.message, 'info');
    return;
  }
  const fe = friendlyError(err, { labels: aiProviderLabels(), fallback });
  if (fe.raw) console.warn('[ChapterMind]', fe.raw);
  const handler = fe.action ? friendlyActionHandler(fe.action, opts.retry) : null;
  showBanner(
    fe.message,
    'error',
    handler && fe.action ? { label: FRIENDLY_ACTION_LABELS[fe.action], onClick: handler } : undefined
  );
  const textEl = document.querySelector<HTMLElement>('#banner .banner-text') ?? document.getElementById('banner');
  if (textEl && fe.raw && fe.raw !== fe.message) textEl.title = fe.raw;
}

export function friendlyActionHandler(action: FriendlyAction, retry?: () => void): (() => void) | null {
  switch (action) {
    case 'open-ai-settings':
      return () => openAiEngineSettings();
    case 'open-search-settings':
      return () => openSearchIndexSettings();
    case 'retry':
      return retry ?? null;
    case 'grant-access':
      // Runs inside the banner button's click, so chrome.permissions.request has its gesture.
      return () => void requestConfiguredEndpointAccess();
    case 'refresh-transcript':
      return () => void refreshActiveVideo();
  }
}

export function bindBannerEvents() {
  document.getElementById('banner')?.addEventListener('click', () => hideBanner());
}
