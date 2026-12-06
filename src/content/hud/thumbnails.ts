import type { QueueJob } from '../../shared/types';
import { extractYouTubeVideoId } from '../../shared/youtube-url';
import { IS_HEADLESS_TAB } from '../state';
import { sendRuntimeMessage } from '../runtime';
import { queueAddOutcome } from '../strip-ui';
import { attachWatchlistBadge } from './watchlist-badge';
import { contentLifecycle } from '../lifecycle';

export const queueJobsById = new Map<string, QueueJob>();
export let kbVideoIds = new Set<string>();
let thumbScanTimer: number | null = null;

export function setKbVideoIds(next: Set<string>) {
  kbVideoIds = next;
}

export function ensureThumbQueueStyles() {
  if (document.getElementById('cm-thumb-btn-style')) return;
  const style = document.createElement('style');
  style.id = 'cm-thumb-btn-style';
  // Only ChapterMind's own nodes are styled; YouTube's menu nodes are left untouched (U-25).
  style.textContent = `
    .cm-thumb-slot {
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      margin-right: 4px;
    }
    .cm-thumb-queue-btn {
      position: relative;
      z-index: 30;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      padding: 2px 6px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(24, 24, 27, 0.92);
      color: #e4e4e7;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.25;
      white-space: nowrap;
      flex-shrink: 0;
      pointer-events: auto;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .cm-thumb-queue-btn:hover {
      background: rgba(39, 39, 42, 0.98);
      border-color: rgba(56, 189, 248, 0.65);
      color: #ffffff;
    }
    .cm-thumb-queue-btn.is-queued {
      border-color: rgba(245, 158, 11, 0.55);
      color: #fbbf24;
    }
    .cm-thumb-queue-btn.is-done {
      border-color: rgba(16, 185, 129, 0.55);
      color: #34d399;
    }
    .cm-thumb-queue-btn.is-error {
      border-color: rgba(244, 63, 94, 0.55);
      color: #fda4af;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

export function applyThumbButtonState(btn: HTMLButtonElement, videoId: string) {
  const job = queueJobsById.get(videoId);
  btn.classList.remove('is-queued', 'is-done', 'is-error');
  if (job) {
    if (job.status === 'queued' || job.status === 'fetching_transcript' || job.status === 'analyzing') {
      btn.classList.add('is-queued');
      btn.textContent = job.status === 'analyzing' ? '⏳ AI' : '⏳ Queue';
      btn.title = `ChapterMind: ${job.status.replace('_', ' ')}...`;
      return;
    }
    if (job.status === 'done') {
      btn.classList.add('is-done');
      btn.textContent = '✓ KB';
      btn.title = 'ChapterMind: Saved in Knowledge Base (click to re-run headlessly)';
      return;
    }
    if (job.status === 'error') {
      btn.classList.add('is-error');
      btn.textContent = '! Retry';
      btn.title = `ChapterMind failed: ${job.error || 'Unknown error'} (click to retry)`;
      return;
    }
  }
  if (kbVideoIds.has(videoId)) {
    btn.classList.add('is-done');
    btn.textContent = '✓ KB';
    btn.title = 'ChapterMind: Saved in Knowledge Base (click to re-run headlessly)';
    return;
  }
  btn.textContent = '+ CM';
  btn.title = 'ChapterMind: Queue & analyze headlessly in background';
}

export function refreshAllThumbnailQueueButtons() {
  document.querySelectorAll<HTMLButtonElement>('.cm-thumb-queue-btn[data-cm-vid]').forEach((btn) => {
    const vid = btn.dataset.cmVid;
    if (vid) applyThumbButtonState(btn, vid);
  });
}

export function scanThumbnailQueueButtons() {
  if (IS_HEADLESS_TAB) return;
  ensureThumbQueueStyles();

  const cardSelector =
    'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, yt-lockup-view-model';
  const cards = document.querySelectorAll<HTMLElement>(cardSelector);

  for (const card of cards) {
    const link = card.querySelector<HTMLAnchorElement>('a[href*="/watch"], a[href*="/shorts/"]');
    const vid = link ? extractYouTubeVideoId(link.href) : null;

    const existing = card.querySelector<HTMLButtonElement>('.cm-thumb-queue-btn');
    if (existing) {
      // YouTube recycles card elements (feed refresh, infinite scroll): the same node can now show
      // another video. A slot built for the previous one would queue the wrong video and keep its
      // badge, so it is dropped and rebuilt below.
      if (!vid || existing.dataset.cmVid === vid) continue;
      (existing.closest('.cm-thumb-slot') ?? existing).remove();
    }
    const parentCard = card.parentElement?.closest(cardSelector);
    if (parentCard?.querySelector('.cm-thumb-queue-btn')) continue;

    if (!link || !vid) continue;

    const menuHost =
      card.querySelector<HTMLElement>(
        '.ytLockupMetadataViewModelMenuButton, .yt-lockup-metadata-view-model__menu-button, .yt-lockup-metadata-view-model-wiz__menu-button, #menu'
      ) ??
      card.querySelector<HTMLElement>('ytd-menu-renderer')?.parentElement ??
      null;

    if (!menuHost || menuHost.closest('a') || !menuHost.parentElement) continue;
    if (menuHost.parentElement.querySelector('.cm-thumb-queue-btn')) continue;

    const titleEl = card.querySelector(
      '#video-title, h3 a, .ytLockupMetadataViewModelTitle, .yt-lockup-metadata-view-model__title, .yt-lockup-metadata-view-model-wiz__title'
    );
    const channelEl = card.querySelector(
      'ytd-channel-name #text, #channel-name a, .ytContentMetadataViewModelMetadataRow span, .yt-content-metadata-view-model__metadata-row span'
    );
    const title = titleEl?.textContent?.trim() || `YouTube Video (${vid})`;
    const channelName = channelEl?.textContent?.trim() || undefined;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-thumb-queue-btn';
    btn.dataset.cmVid = vid;
    applyThumbButtonState(btn, vid);

    const stopBubble = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    btn.addEventListener('pointerdown', stopBubble);
    btn.addEventListener('mousedown', stopBubble);
    btn.addEventListener('click', (e) => {
      stopBubble(e);
      if (btn.dataset.cmPending === '1') return;
      btn.dataset.cmPending = '1';
      btn.textContent = '…';
      const onReply = (reply: unknown) => {
        delete btn.dataset.cmPending;
        const outcome = queueAddOutcome(reply);
        if (outcome.ok) {
          for (const job of outcome.jobs) queueJobsById.set(job.videoId, job);
          queueJobsById.set(outcome.job.videoId, outcome.job);
          applyThumbButtonState(btn, vid);
          return;
        }
        // Restore the real state, then flag the failure briefly.
        applyThumbButtonState(btn, vid);
        btn.classList.remove('is-queued', 'is-done');
        btn.classList.add('is-error');
        btn.textContent = '! Failed';
        btn.title = `ChapterMind could not queue this video: ${outcome.error}`;
        window.setTimeout(() => {
          if (btn.isConnected && btn.dataset.cmPending !== '1') applyThumbButtonState(btn, vid);
        }, 3000);
      };
      sendRuntimeMessage<unknown>({
        type: 'QUEUE_ADD',
        urlOrId: vid,
        title,
        channelName,
      }).then(onReply, (err: unknown) =>
        onReply({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    });

    // Our own wrapper as a sibling before YouTube's menu button, instead of forcing the menu
    // node's layout with !important rules and inserting into it.
    const slot = document.createElement('span');
    slot.className = 'cm-thumb-slot';
    slot.dataset.cmVid = vid;
    slot.dataset.cmTitle = title;
    if (channelName) slot.dataset.cmChannel = channelName;
    slot.appendChild(btn);
    menuHost.parentElement.insertBefore(slot, menuHost);
    attachWatchlistBadge(slot, vid, title, channelName);
  }
}

/** Re-attach watchlist badges to every existing slot (the `watchlistBadges` setting was turned back on). */
export function reattachWatchlistBadges() {
  if (IS_HEADLESS_TAB) return;
  document.querySelectorAll<HTMLElement>('.cm-thumb-slot[data-cm-vid]').forEach((slot) => {
    const vid = slot.dataset.cmVid;
    if (vid) attachWatchlistBadge(slot, vid, slot.dataset.cmTitle || `YouTube Video (${vid})`, slot.dataset.cmChannel || undefined);
  });
}

export function scheduleScanThumbnailButtons() {
  if (IS_HEADLESS_TAB || thumbScanTimer !== null) return;
  thumbScanTimer = window.setTimeout(() => {
    thumbScanTimer = null;
    if (contentLifecycle.stopped) return; // a scan queued just before the extension went away
    scanThumbnailQueueButtons();
  }, 350);
}
