import { CATEGORY_COLORS } from '../../shared/sponsorblock';
import { evaluateChapterRelevance } from '../../shared/interests';
import { getAllSkipSegments, getEffectiveChapters, settings, state } from '../state';
import { getVideoElement } from '../page';

export function renderTimelineOverlay() {
  const progressBar = document.querySelector('.ytp-progress-bar');
  const video = getVideoElement();
  const duration = state.meta?.durationSec || (video && Number.isFinite(video.duration) ? video.duration : 0);
  if (!progressBar || duration <= 0) return;

  let overlay = document.getElementById('chaptermind-timeline-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'chaptermind-timeline-overlay';
    Object.assign(overlay.style, {
      position: 'absolute',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '35',
    });
    progressBar.appendChild(overlay);
  }
  overlay.textContent = '';

  // SponsorBlock + AI sponsor bars
  for (const seg of getAllSkipSegments()) {
    if (seg.disabled || seg.category === 'chapter') continue;
    const rule = settings.categoryRules[seg.category] ?? 'show';
    if (rule === 'ignore') continue;

    const leftPct = Math.max(0, Math.min(100, (seg.startTime / duration) * 100));
    const widthPct =
      seg.actionType === 'poi'
        ? 0.8
        : Math.max(0.4, Math.min(100 - leftPct, ((seg.endTime - seg.startTime) / duration) * 100));

    const bar = document.createElement('div');
    const color = CATEGORY_COLORS[seg.category] || '#00d400';
    Object.assign(bar.style, {
      position: 'absolute',
      left: `${leftPct}%`,
      width: `${widthPct}%`,
      top: '0',
      bottom: '0',
      background:
        seg.source === 'ai'
          ? `repeating-linear-gradient(45deg, ${color}, ${color} 3px, rgba(0,0,0,0.45) 3px, rgba(0,0,0,0.45) 6px)`
          : color,
      opacity: '0.88',
      borderRadius: '1px',
    });
    overlay.appendChild(bar);
  }

  // Chapter tick markers + ignored/interest highlights
  const chapters = getEffectiveChapters();
  for (const ch of chapters) {
    const rel = evaluateChapterRelevance(ch, settings).relevance;
    if (rel === 'skip' && ch.endTime > ch.startTime) {
      const leftPct = Math.max(0, Math.min(100, (ch.startTime / duration) * 100));
      const widthPct = Math.max(
        0.5,
        Math.min(100 - leftPct, ((ch.endTime - ch.startTime) / duration) * 100)
      );
      const skipBar = document.createElement('div');
      Object.assign(skipBar.style, {
        position: 'absolute',
        left: `${leftPct}%`,
        width: `${widthPct}%`,
        top: '0',
        bottom: '0',
        background:
          'repeating-linear-gradient(45deg, rgba(249,115,22,0.55), rgba(249,115,22,0.55) 3px, rgba(0,0,0,0.25) 3px, rgba(0,0,0,0.25) 6px)',
      });
      overlay.appendChild(skipBar);
    }
    if (ch.startTime <= 1) continue;
    const leftPct = Math.max(0, Math.min(100, (ch.startTime / duration) * 100));
    const tick = document.createElement('div');
    Object.assign(tick.style, {
      position: 'absolute',
      left: `${leftPct}%`,
      top: '-2px',
      bottom: '-2px',
      width: '2px',
      background:
        rel === 'skip'
          ? '#f97316'
          : rel === 'must_watch'
            ? '#10b981'
            : ch.source === 'ai'
              ? '#38bdf8'
              : '#ffffff',
      opacity: '0.88',
    });
    overlay.appendChild(tick);
  }
}
