import { CATEGORY_LABELS } from '../shared/sponsorblock';
import { getAdjacentChapter } from '../shared/chapters';
import { getAllSkipSegments, getEffectiveChapters, settings, state } from './state';
import { performSkip, seekTo, undoLastSkip } from './playback/skip';
import { renderInPageStrip, setStripCollapsed, stripCollapsed, triggerQuickSnapFromPage } from './hud/strip';

/** Document keydown listener for ChapterMind's shortcuts (registered by youtube-content.ts). */

export function handleShortcutKeydown(e: KeyboardEvent) {
  if (!settings.shortcutsEnabled) return;
  // composedPath()[0] sees through shadow roots (e.target is retargeted to the strip host).
  const target = (e.composedPath()[0] ?? e.target) as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable)
  ) {
    return;
  }

  if (e.key === '[' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const prev = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, 'prev');
    if (prev) {
      e.preventDefault();
      seekTo(prev.startTime);
    }
  } else if (e.key === ']' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const next = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, 'next');
    if (next) {
      e.preventDefault();
      seekTo(next.startTime);
    }
  } else if (e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    const t = state.currentTimeSec;
    const currentSeg = getAllSkipSegments().find(
      (s) => !s.disabled && s.actionType !== 'chapter' && t >= s.startTime && t < s.endTime
    );
    if (currentSeg) {
      performSkip(
        t,
        currentSeg.endTime,
        `Skipped ${CATEGORY_LABELS[currentSeg.category] || currentSeg.category} (Alt+S)`,
        'segment',
        currentSeg.uuid
      );
    } else {
      const highlight = getAllSkipSegments().find((s) => s.category === 'poi_highlight');
      // Forward jumps to the highlight are recorded; backward ones are ignored by the history.
      if (highlight) performSkip(t, highlight.startTime, 'Jumped to highlight (Alt+S)');
    }
  } else if (e.altKey && e.key.toLowerCase() === 'z') {
    if (undoLastSkip()) {
      e.preventDefault();
    }
  } else if (e.altKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    setStripCollapsed(!stripCollapsed);
    renderInPageStrip();
  } else if (e.altKey && e.key.toLowerCase() === 'v') {
    e.preventDefault();
    void triggerQuickSnapFromPage();
  }
}
