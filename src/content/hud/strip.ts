import type { ExtensionSettings } from '../../shared/types';
import { normalizePlaybackRate } from '../../shared/pace';
import { formatTimestamp, getActiveChapter, getAdjacentChapter } from '../../shared/chapters';
import { evaluateChapterRelevance } from '../../shared/interests';
import { applyTopicEdit, type TopicEdit } from '../../shared/topic-edits';
import { buildSnapModeMenu, buildStripModel, formatStripTitle, speedButtonLabel, stripEmptyText } from '../strip-ui';
import {
  getAllSkipSegments,
  getEffectiveChapters,
  getEffectivePaceMode,
  setSettings,
  settings,
  skipHistory,
  skippedChapterIds,
  state,
  undoneChapterIds,
} from '../state';
import { getVideoElement } from '../page';
import { sendRuntimeMessage } from '../runtime';
import { performSkip, seekTo, undoLastSkip } from '../playback/skip';
import { ensureHudMounted, hudShadow } from './mount';
import { STRIP_CSS } from './strip-css';
import { addStripMenuItem, createStripButton, createStripMenu } from './strip-menu';
import { buildSpeedMenuContent } from './speed-menu';
import { renderTimelineOverlay } from './timeline';
import { showQuickNoticeToast } from './toasts';
import { captureCurrentVideoFrame } from '../capture/frame';
import { isRagConfigured } from '../../shared/kb-rag-sync';

// In-page strip (U-7, U-25, D10): Prev / title / Next, Peak, Undo when there is something to
// undo, one speed menu, one auto-skip pill and a "⋯" overflow. Decisions live in strip-ui.ts.
export let stripCollapsed = false;
let filtersExpanded = false;

export function setStripCollapsed(next: boolean) {
  stripCollapsed = next;
}

/** 1-click Quick-Snap from the YouTube player strip or Alt+V shortcut. */
export async function triggerQuickSnapFromPage(modeOverride?: 'note' | 'ocr' | 'diagram') {
  if (!settings.frameArtifactsEnabled) {
    showQuickNoticeToast('Enable Snap frame in Settings to capture slides');
    return;
  }
  const video = getVideoElement();
  const vid = state.meta?.videoId ?? null;
  const captured = captureCurrentVideoFrame(video, vid);
  if (!captured.ok) {
    showQuickNoticeToast(`Snap failed: ${captured.error}`);
    return;
  }
  const mode = modeOverride ?? (isRagConfigured(settings) ? 'ocr' : 'note');
  showQuickNoticeToast(mode === 'note' ? 'Saving local photo note...' : 'Snapping frame...');
  try {
    const res = await sendRuntimeMessage<{ ok?: boolean; error?: string }>({
      type: 'FRAME_QUICK_SNAP',
      videoId: captured.frame.videoId,
      timeSec: captured.frame.timeSec,
      dataUrl: captured.frame.dataUrl,
      mode,
      ...(state.meta?.title ? { title: state.meta.title } : {}),
      ...(state.meta ? { meta: state.meta } : {}),
    });
    if (res.ok) {
      showQuickNoticeToast(
        `Snapped ${formatTimestamp(captured.frame.timeSec)} (${mode === 'note' ? 'Local 0 AI' : 'OCR saved'})`
      );
    } else {
      showQuickNoticeToast(res.error || 'Snap frame failed');
    }
  } catch (err) {
    showQuickNoticeToast(err instanceof Error ? err.message : 'Snap frame failed');
  }
}

// Keep literal phrases and the current selection through SETTINGS_UPDATED
// redraws, including when another panel edits an unrelated preference.
let topicInput: HTMLInputElement | undefined;
const retries = new Set<string>();
let topicWrites = Promise.resolve();

function editStripTopics(edit: TopicEdit) {
  const write = topicWrites.then(() => applyTopicEdit(edit,
    async () => (await sendRuntimeMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' })).settings,
    async (patch, expectedTopics) => {
      // Only extension pages may write per-chapter allow overrides.
      const { topicsAllow, ...settingsPatch } = patch;
      if (topicsAllow && JSON.stringify(topicsAllow) !== JSON.stringify(expectedTopics.topicsAllow)) {
        throw new Error('Use the side panel to change chapter overrides.');
      }
      // A newer SETTINGS_UPDATED can arrive while a successful reply is in
      // flight. Broadcasts replace the settings object, so keep that snapshot.
      const beforeSave = settings;
      const result = await sendRuntimeMessage<{ settings?: ExtensionSettings; topicConflict?: boolean }>({
        type: 'SETTINGS_SAVE', expectedTopics,
        settings: settingsPatch,
      });
      if (result?.topicConflict) return 'conflict';
      if (!result?.settings) throw new Error('Could not save topics. Try again.');
      if (settings === beforeSave) setSettings(result.settings);
    }));
  topicWrites = write.then(() => {}, () => {});
  return write;
}

function topicFailure(error: unknown) {
  showQuickNoticeToast(error instanceof Error ? error.message : 'Could not save topics. Try again.');
}

function submitTopic(value: string) {
  void editStripTopics({ quickIgnore: value }).then(() => {
    retries.delete(value);
    renderTimelineOverlay();
    renderInPageStrip();
  }, error => {
    if (topicInput && !topicInput.value) {
      topicInput.value = value;
      retries.delete(value);
    } else retries.add(value);
    renderInPageStrip();
    topicFailure(error);
  });
}

function filterInput() {
  if (topicInput) return topicInput;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cm-filter-input';
  input.dataset.cmId = 'filter-input';
  input.placeholder = '+ Skip topic & Enter...';
  input.setAttribute('aria-label', 'Add a skip topic');
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    const value = input.value.trim();
    if (!value) return;
    input.value = '';
    submitTopic(value);
  });
  topicInput = input;
  return input;
}

export async function saveStripSettings(partial: Partial<ExtensionSettings>) {
  const beforeSave = settings;
  const res = await sendRuntimeMessage<{ settings?: ExtensionSettings }>({
    type: 'SETTINGS_SAVE',
    settings: partial,
  }).catch(() => ({ settings: undefined }));
  if (settings !== beforeSave) return;
  if (res.settings) {
    setSettings(res.settings);
  } else {
    setSettings({ ...settings, ...partial });
  }
  renderTimelineOverlay();
  renderInPageStrip();
}

export function renderInPageStrip() {
  const shadow = ensureHudMounted();
  if (!shadow) return;

  // Full re-render: remember which control had focus so keyboard users keep their place (U-19).
  const focusedCmId = (shadow.activeElement as HTMLElement | null)?.dataset?.cmId ?? null;

  const chapters = getEffectiveChapters();
  const active = getActiveChapter(chapters, state.currentTimeSec);
  const skipSegs = getAllSkipSegments().filter(
    (s) => s.category !== 'chapter' && s.category !== 'poi_highlight' && !s.disabled
  );
  const highlight = getAllSkipSegments().find((s) => s.category === 'poi_highlight');
  const topPeak = [...(state.heatmapPeaks ?? [])].sort((a, b) => b.intensity - a.intensity)[0];
  const lastSkip = skipHistory.peek();
  const currentRate = normalizePlaybackRate(state.playbackRate ?? getVideoElement()?.playbackRate ?? 1);

  const model = buildStripModel({
    chapterCount: chapters.length,
    activeIndex: active ? chapters.findIndex((c) => c.id === active.id) : -1,
    activeTitle: active?.title ?? null,
    videoTitle: state.meta?.title ?? null,
    peakSec: topPeak ? topPeak.startSec : null,
    highlightSec: highlight ? highlight.startTime : null,
    canUndo: Boolean(lastSkip),
    autoSkipOn: Boolean(settings.autoSkipIgnoredChapters),
    ignoreTopicCount: settings.topicsIgnore.length,
    sponsorSegmentCount: skipSegs.length,
    sponsorTotalSec: Math.round(skipSegs.reduce((sum, s) => sum + Math.max(0, s.endTime - s.startTime), 0)),
    collapsed: stripCollapsed,
    snapEnabled: settings.frameArtifactsEnabled === true,
  });

  shadow.textContent = '';

  const style = document.createElement('style');
  style.textContent = STRIP_CSS;

  const bar = document.createElement('div');
  bar.className = 'cm-bar';

  const top = document.createElement('div');
  top.className = 'cm-top';
  top.setAttribute('role', 'toolbar');
  top.setAttribute('aria-label', 'ChapterMind');

  const left = document.createElement('div');
  left.className = 'cm-left';
  const actions = document.createElement('div');
  actions.className = 'cm-actions';

  for (const control of model.controls) {
    if (control === 'prev' || control === 'next') {
      const dir = control;
      const btn = createStripButton(dir, dir === 'prev' ? '◀' : '▶', 'cm-btn cm-btn-icon');
      btn.title = dir === 'prev' ? 'Previous chapter ( [ )' : 'Next chapter ( ] )';
      btn.setAttribute('aria-label', dir === 'prev' ? 'Previous chapter' : 'Next chapter');
      btn.addEventListener('click', () => {
        const target = getAdjacentChapter(getEffectiveChapters(), state.currentTimeSec, dir);
        if (target) seekTo(target.startTime);
      });
      left.appendChild(btn);
    } else if (control === 'title') {
      const activeLabel = document.createElement('span');
      activeLabel.className = 'cm-active';
      activeLabel.id = 'cm-active-title';
      activeLabel.textContent = model.title;
      left.appendChild(activeLabel);
    } else if (control === 'peak' && topPeak && model.peakLabel) {
      const peakBtn = createStripButton('peak', model.peakLabel, 'cm-btn cm-btn-highlight');
      peakBtn.title = `Jump to YouTube's Most Replayed moment (${Math.round(topPeak.intensity * 100)}% intensity)`;
      peakBtn.addEventListener('click', () => seekTo(topPeak.startSec));
      actions.appendChild(peakBtn);
    } else if (control === 'snap') {
      const ragOk = isRagConfigured(settings);
      actions.appendChild(
        createStripMenu('snap', 'Snap ▾', 'Snap slide (Alt+V): Photo Note, OCR, or Diagram SVG', (menu) => {
          for (const item of buildSnapModeMenu(ragOk)) {
            addStripMenuItem(menu, `snap:${item.mode}`, item.label, 'menuitem', null, () => {
              void triggerQuickSnapFromPage(item.mode);
            });
          }
        })
      );
    } else if (control === 'undo' && lastSkip) {
      const undoSkipBtn = createStripButton('undo', '↩ Undo', 'cm-btn cm-btn-on');
      undoSkipBtn.title = `Undo last skip (Alt+Z): ${lastSkip.reason}`;
      undoSkipBtn.setAttribute('aria-label', undoSkipBtn.title);
      undoSkipBtn.addEventListener('click', () => {
        undoLastSkip();
      });
      actions.appendChild(undoSkipBtn);
    } else if (control === 'speed') {
      actions.appendChild(
        createStripMenu(
          'speed',
          speedButtonLabel(currentRate, getEffectivePaceMode()),
          `Playback speed ${currentRate}x: pace modes and Crisp voice`,
          (menu) => buildSpeedMenuContent(menu, chapters, currentRate)
        )
      );
    } else if (control === 'autoskip') {
      const on = Boolean(settings.autoSkipIgnoredChapters);
      const autoSkipBtn = createStripButton('autoskip', model.autoSkipLabel, `cm-btn ${on ? 'cm-btn-on' : 'cm-btn-off'}`);
      autoSkipBtn.title = 'Automatically skip chapters that match your skip topics (click to toggle)';
      autoSkipBtn.setAttribute('aria-pressed', String(on));
      autoSkipBtn.addEventListener('click', () => {
        void saveStripSettings({ autoSkipIgnoredChapters: !settings.autoSkipIgnoredChapters });
      });
      actions.appendChild(autoSkipBtn);
    } else if (control === 'more') {
      actions.appendChild(
        createStripMenu('more', '⋯', 'More ChapterMind options', (menu) => {
          if (model.overflowNote) {
            const note = document.createElement('div');
            note.className = 'cm-menu-note';
            note.setAttribute('role', 'presentation');
            note.textContent = model.overflowNote;
            menu.appendChild(note);
          }
          for (const item of model.overflow) {
            addStripMenuItem(menu, `more:${item.id}`, item.label, 'menuitem', null, () => {
              if (item.id === 'highlight' && highlight) {
                performSkip(
                  getVideoElement()?.currentTime ?? state.currentTimeSec,
                  highlight.startTime,
                  'Jumped to highlight'
                );
              } else if (item.id === 'filters') {
                filtersExpanded = !filtersExpanded;
                if (filtersExpanded) stripCollapsed = false;
                renderInPageStrip();
                if (filtersExpanded) hudShadow?.querySelector<HTMLInputElement>('.cm-filter-input')?.focus();
              } else if (item.id === 'panel') {
                void sendRuntimeMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
              } else if (item.id === 'collapse') {
                stripCollapsed = !stripCollapsed;
                renderInPageStrip();
              }
            });
          }
        })
      );
    }
  }

  top.append(left, actions);
  bar.appendChild(top);

  if (!stripCollapsed && filtersExpanded) {
    const filterRow = document.createElement('div');
    filterRow.className = 'cm-filters-row';
    filterRow.setAttribute('role', 'group');
    filterRow.setAttribute('aria-label', 'Skip topics');

    for (const topic of settings.topicsIgnore) {
      const chip = createStripButton(`topic:${topic}`, `${topic} ✕`, 'cm-filter-chip');
      chip.title = `Remove "${topic}" from skip topics`;
      chip.setAttribute('aria-label', chip.title);
      chip.addEventListener('click', () => {
        void editStripTopics({ list: 'topicsIgnore', remove: topic }).then(() => {
          renderTimelineOverlay();
          renderInPageStrip();
        }, topicFailure);
      });
      filterRow.appendChild(chip);
    }

    filterRow.appendChild(filterInput());
    for (const value of retries) {
      const retry = createStripButton('retry:' + value, 'Retry “' + value + '”', 'cm-filter-chip');
      retry.addEventListener('click', () => submitTopic(value));
      filterRow.appendChild(retry);
    }
    bar.appendChild(filterRow);
  }

  if (!stripCollapsed) {
    if (chapters.length > 0) {
      const pills = document.createElement('div');
      pills.className = 'cm-pills';
      for (const ch of chapters) {
        const rel = evaluateChapterRelevance(ch, settings);
        const wrap = document.createElement('div');
        wrap.className = `cm-pill-wrap${active?.id === ch.id ? ' active' : ''}${
          rel.relevance === 'skip' ? ' is-skip' : rel.relevance === 'must_watch' ? ' is-care' : ''
        }`;
        wrap.dataset.chapterId = ch.id;

        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'cm-pill';
        pill.dataset.cmId = `pill:${ch.id}`;
        pill.title = rel.reason
          ? `${ch.title} (${rel.reason})`
          : ch.summary
            ? `${ch.title} — ${ch.summary}`
            : ch.title;

        const dot = document.createElement('span');
        dot.className = 'cm-src-dot';
        dot.style.background =
          rel.relevance === 'skip'
            ? '#f97316'
            : rel.relevance === 'must_watch'
              ? '#10b981'
              : ch.source === 'ai'
                ? '#38bdf8'
                : ch.source === 'sponsorblock'
                  ? '#4ade80'
                  : '#f59e0b';

        const time = document.createElement('span');
        time.className = 'cm-pill-time';
        time.textContent = formatTimestamp(ch.startTime);

        const title = document.createElement('span');
        title.className = 'cm-pill-title';
        const prefix = rel.relevance === 'skip' ? '⊘ ' : rel.relevance === 'must_watch' ? '★ ' : '';
        title.textContent = `${prefix}${ch.title}`;

        pill.append(dot, time, title);
        pill.addEventListener('click', () => seekTo(ch.startTime));

        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = 'cm-pill-act';
        actBtn.dataset.cmId = `pill-act:${ch.id}`;
        actBtn.textContent = rel.relevance === 'skip' ? '↩' : '⊘';
        actBtn.title =
          rel.relevance === 'skip'
            ? 'Un-ignore this chapter (remove skip)'
            : "Don't care — auto-skip this topic";
        actBtn.setAttribute(
          'aria-label',
          rel.relevance === 'skip'
            ? `Un-ignore chapter "${ch.title}" (remove skip)`
            : `Don't care about chapter "${ch.title}" — auto-skip this topic`
        );
        actBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const videoId = state.meta?.videoId;
          const action = rel.relevance === 'skip' ? 'unignored' : 'ignored';
          void editStripTopics({ chapter: ch, action, matchedTopic: rel.matchedTopic }).then(() => {
            if (action === 'unignored' && state.meta?.videoId === videoId) {
              undoneChapterIds.add(ch.id);
              skippedChapterIds.delete(ch.id);
            }
            renderTimelineOverlay();
            renderInPageStrip();
          }, topicFailure);
        });

        wrap.append(pill, actBtn);
        pills.appendChild(wrap);
      }
      bar.appendChild(pills);
    } else {
      const empty = document.createElement('div');
      empty.className = 'cm-empty';
      empty.textContent = stripEmptyText(state.transcriptStatus, state.transcript.length);
      bar.appendChild(empty);
    }
  }

  shadow.append(style, bar);

  if (focusedCmId) {
    const again = Array.from(shadow.querySelectorAll<HTMLElement>('[data-cm-id]')).find(
      (el) => el.dataset.cmId === focusedCmId
    );
    if (again) again.focus({ preventScroll: true });
    else if (focusedCmId.startsWith('retry:') || focusedCmId.startsWith('topic:')) topicInput?.focus();
  }
}

export function renderInPageStripActiveOnly() {
  if (!hudShadow) return;
  const chapters = getEffectiveChapters();
  const active = getActiveChapter(chapters, state.currentTimeSec);
  const activeTitle = hudShadow.getElementById('cm-active-title');
  if (activeTitle && active) {
    activeTitle.textContent = formatStripTitle(
      chapters.length,
      chapters.findIndex((c) => c.id === active.id),
      active.title,
      state.meta?.title ?? null
    );
  }
  const pills = hudShadow.querySelectorAll('.cm-pill-wrap');
  pills.forEach((pill) => {
    const id = (pill as HTMLElement).dataset.chapterId;
    pill.classList.toggle('active', Boolean(active && id === active.id));
  });
}
