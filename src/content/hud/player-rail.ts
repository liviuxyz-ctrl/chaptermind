import type { ActiveVideoState, Chapter, ExtensionSettings, PaceMode, SponsorSegment } from '../../shared/types';
import type { SkipHistoryRecord, SkipUndoType } from '../../shared/skip-history';
import { normalizePlaybackRate } from '../../shared/pace';
import { formatTimestamp, getActiveChapter, getAdjacentChapter } from '../../shared/chapters';
import { evaluateChapterRelevance } from '../../shared/interests';
import { isRagConfigured } from '../../shared/kb-rag-sync';
import { CATEGORY_COLORS, CATEGORY_LABELS } from '../../shared/sponsorblock';
import {
  buildSnapModeMenu,
  isOutsideClick,
  menuKeyAction,
  menuTriggerKeyAction,
  stripEmptyText,
  type SnapMode,
} from '../strip-ui';
import {
  IS_HEADLESS_TAB,
  getAllSkipSegments,
  getEffectiveChapters,
  getEffectivePaceMode,
  settings,
  skipHistory,
  state,
} from '../state';
import { getVideoElement } from '../page';
import { sendRuntimeMessage } from '../runtime';
import { performSkip, seekTo, undoLastSkip } from '../playback/skip';
import { buildSpeedMenuContent, type BuildSpeedMenuOptions } from './speed-menu';
import { saveStripSettings, triggerQuickSnapFromPage } from './strip';
import { PLAYER_RAIL_CSS } from './player-rail-css';
import {
  buildPlayerRailModel,
  computeAvailableRailWidth,
  formatChaptersTooltip,
  formatRailRate,
  shouldAutohidePlayerRail,
  shouldMountPlayerRail,
  toolbarKeyAction,
  type PlayerRailAction,
  type PlayerRailActionId,
  type PlayerRailModel,
  type PlayerRailPopoverKind,
} from './player-rail-model';

export const PLAYER_RAIL_HOST_ID = 'chaptermind-fullscreen-rail-host';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ISOLATED_POINTER_EVENTS = [
  'click',
  'dblclick',
  'mousedown',
  'mouseup',
  'pointerdown',
  'pointerup',
  'touchstart',
  'wheel',
] as const;

const ISOLATED_KEY_EVENTS = ['keydown', 'keyup', 'keypress'] as const;

type IconKind = PlayerRailActionId | 'expand';

interface SvgPathSpec {
  tag: 'path' | 'circle' | 'rect' | 'polyline' | 'line';
  attrs: Record<string, string>;
}

const ICON_SPECS: Record<IconKind, SvgPathSpec[]> = {
  chapters: [
    { tag: 'line', attrs: { x1: '8', y1: '6', x2: '20', y2: '6' } },
    { tag: 'line', attrs: { x1: '8', y1: '12', x2: '20', y2: '12' } },
    { tag: 'line', attrs: { x1: '8', y1: '18', x2: '20', y2: '18' } },
    { tag: 'circle', attrs: { cx: '4', cy: '6', r: '1.2', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '4', cy: '12', r: '1.2', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '4', cy: '18', r: '1.2', fill: 'currentColor', stroke: 'none' } },
  ],
  speed: [
    { tag: 'path', attrs: { d: 'M13 2 4 14h7l-1 8 10-12h-7l0-8z' } },
  ],
  skips: [
    { tag: 'path', attrs: { d: 'M5 6l7 6-7 6V6z' } },
    { tag: 'path', attrs: { d: 'M13 6l7 6-7 6V6z' } },
  ],
  next: [
    { tag: 'path', attrs: { d: 'M5 5l10 7-10 7V5z' } },
    { tag: 'line', attrs: { x1: '19', y1: '5', x2: '19', y2: '19' } },
  ],
  undo: [
    { tag: 'path', attrs: { d: 'M9 14 4 9l5-5' } },
    { tag: 'path', attrs: { d: 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11' } },
  ],
  snap: [
    { tag: 'path', attrs: { d: 'M4 8h3l2-3h6l2 3h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z' } },
    { tag: 'circle', attrs: { cx: '12', cy: '14', r: '3.2' } },
  ],
  more: [
    { tag: 'circle', attrs: { cx: '5', cy: '12', r: '1.7', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '1.7', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '19', cy: '12', r: '1.7', fill: 'currentColor', stroke: 'none' } },
  ],
  expand: [
    { tag: 'path', attrs: { d: 'M15 18l-6-6 6-6' } },
  ],
};

function createSvgIcon(doc: Document, kind: IconKind): HTMLElement {
  const wrap = doc.createElement('span');
  wrap.className = 'cm-rail-icon';
  wrap.setAttribute('aria-hidden', 'true');
  const make = (tag: string): Element =>
    typeof doc.createElementNS === 'function' ? doc.createElementNS(SVG_NS, tag) : doc.createElement(tag);
  const svg = make('svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('focusable', 'false');
  for (const spec of ICON_SPECS[kind]) {
    const node = make(spec.tag);
    for (const [k, v] of Object.entries(spec.attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  wrap.appendChild(svg);
  return wrap;
}

export interface ObserverLike {
  observe(target: Node, init?: MutationObserverInit): void;
  disconnect(): void;
}

export interface ResizeObserverLike {
  observe(target: Element): void;
  disconnect(): void;
}

export interface FullscreenPlayerRailDeps {
  doc: Document;
  win: Window;
  getPlayer: () => HTMLElement | null;
  getSettings: () => ExtensionSettings;
  isHeadlessTab: () => boolean;
  getChapters: () => Chapter[];
  getSkipSegments: () => SponsorSegment[];
  getCurrentTimeSec: () => number;
  getCurrentRate: () => number;
  getPaceMode: () => PaceMode;
  getLastSkip: () => SkipHistoryRecord | null;
  getTopPeakSec: () => number | null;
  getTranscriptStatus: () => ActiveVideoState['transcriptStatus'];
  getTranscriptCount: () => number;
  isRagConfigured: () => boolean;
  onSeek: (seconds: number) => void;
  onPerformSkip: (
    fromSec: number,
    toSec: number,
    reason: string,
    undoType?: SkipUndoType,
    undoId?: string
  ) => void;
  onUndoLastSkip: () => boolean;
  onToggleAutoSkip: () => void;
  onTriggerSnap: (mode?: SnapMode) => void;
  onOpenSidePanel: () => void;
  buildSpeedMenu: (
    menu: HTMLElement,
    chapters: Chapter[],
    currentRate: number,
    options?: BuildSpeedMenuOptions
  ) => void;
  createMutationObserver?: (cb: () => void) => ObserverLike;
  createResizeObserver?: (cb: () => void) => ResizeObserverLike | null;
}

export interface FullscreenPlayerRailController {
  init(): void;
  sync(): void;
  render(): void;
  updateActiveOnly(): void;
  handleNavigation(): void;
  dispose(): void;
  getHost(): HTMLElement | null;
  getShadow(): ShadowRoot | null;
  getOpenPopover(): PlayerRailPopoverKind | null;
  isCollapsed(): boolean;
}

function isPlayerInFullscreen(player: HTMLElement | null, doc: Document): boolean {
  if (!player) return false;
  if (player.classList.contains('ytp-fullscreen')) return true;
  const fsEl = doc.fullscreenElement as Element | null | undefined;
  if (!fsEl) return false;
  if (fsEl === player) return true;
  if (typeof fsEl.contains === 'function' && fsEl.contains(player)) return true;
  if (typeof player.contains === 'function' && player.contains(fsEl)) return true;
  return false;
}

function stopPropagation(e: Event) {
  e.stopPropagation();
}

export function createFullscreenPlayerRailController(
  deps: FullscreenPlayerRailDeps
): FullscreenPlayerRailController {
  let initialized = false;
  let disposed = false;
  let host: HTMLElement | null = null;
  let shadow: ShadowRoot | null = null;
  let observedPlayer: HTMLElement | null = null;
  let playerClassObserver: ObserverLike | null = null;
  let playerResizeObserver: ResizeObserverLike | null = null;
  let openPopover: PlayerRailPopoverKind | null = null;
  let collapsed = false;
  let lastHadNextChapter = false;

  const makeMutationObserver = (cb: () => void): ObserverLike | null => {
    if (deps.createMutationObserver) return deps.createMutationObserver(cb);
    if (typeof MutationObserver === 'function') return new MutationObserver(cb);
    return null;
  };

  const makeResizeObserver = (cb: () => void): ResizeObserverLike | null => {
    if (deps.createResizeObserver) return deps.createResizeObserver(cb);
    if (typeof ResizeObserver === 'function') return new ResizeObserver(cb);
    return null;
  };

  function isEligible(player: HTMLElement | null): boolean {
    const currentSettings = deps.getSettings();
    const isAdShowing = Boolean(
      player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))
    );
    const isShortsPlayer = Boolean(
      player && typeof player.closest === 'function' && player.closest('ytd-shorts, ytd-reel-video-renderer')
    );
    const isMiniplayer = Boolean(
      player &&
        (player.classList.contains('ytp-miniplayer-active') ||
          (typeof player.closest === 'function' && player.closest('ytd-miniplayer')) ||
          deps.doc.querySelector('ytd-miniplayer[active]'))
    );
    return shouldMountPlayerRail({
      mode: currentSettings.playerToolbarMode,
      isHeadlessTab: deps.isHeadlessTab(),
      pathname: deps.win.location?.pathname ?? '',
      hasPlayer: Boolean(player),
      isFullscreen: isPlayerInFullscreen(player, deps.doc),
      isAdShowing,
      isShortsPlayer,
      isMiniplayer,
    });
  }

  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  function resetMovement() {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  function onMouseMove() {
    if (!host || deps.getSettings().playerToolbarVisibility !== 'movement') return;
    const wasIdle = idleTimer === undefined;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      syncAutohide(observedPlayer);
    }, 3000);
    if (wasIdle) syncAutohide(observedPlayer);
  }

  function disconnectPlayerObservers() {
    observedPlayer?.removeEventListener('mousemove', onMouseMove, true);
    resetMovement();
    playerClassObserver?.disconnect();
    playerClassObserver = null;
    playerResizeObserver?.disconnect();
    playerResizeObserver = null;
    observedPlayer = null;
  }

  function observePlayer(player: HTMLElement | null) {
    if (player === observedPlayer) return;
    disconnectPlayerObservers();
    if (!player || disposed) return;
    observedPlayer = player;
    player.addEventListener('mousemove', onMouseMove, true);
    playerClassObserver = makeMutationObserver(() => {
      if (disposed) return;
      sync();
    });
    playerClassObserver?.observe(player, { attributes: true, attributeFilter: ['class'] });

    playerResizeObserver = makeResizeObserver(() => {
      if (disposed || !host) return;
      syncBottomOffset(player);
      render();
    });
    playerResizeObserver?.observe(player);
  }

  function syncBottomOffset(player: HTMLElement) {
    if (!host) return;
    const chromeBottom = player.querySelector<HTMLElement>('.ytp-chrome-bottom');
    const measured = chromeBottom?.offsetHeight ?? 0;
    if (player.clientHeight) {
      host.style.setProperty('--cm-player-height', player.clientHeight + 'px');
    }
    const bottomPx = measured > 0 ? Math.max(76, measured + 12) : 84;
    if (typeof host.style?.setProperty === 'function') {
      host.style.setProperty('--cm-rail-bottom', `${bottomPx}px`);
    }
  }

  function syncAutohide(player: HTMLElement | null) {
    if (!host || !player) return;
    const visibility = deps.getSettings().playerToolbarVisibility;
    const idle = visibility === 'movement'
      ? idleTimer === undefined
      : visibility !== 'always' && player.classList.contains('ytp-autohide');
    const hidden = shouldAutohidePlayerRail(idle, openPopover);
    host.inert = hidden;
    host.dataset.autohide = hidden ? 'true' : 'false';
    if (hidden) {
      host.setAttribute('aria-hidden', 'true');
    } else {
      host.removeAttribute('aria-hidden');
    }
  }

  function unmount() {
    resetMovement();
    openPopover = null;
    if (host) {
      host.remove();
      host = null;
      shadow = null;
    }
  }

  function getPopoverParts(): { popover: HTMLElement | null; trigger: HTMLElement | null } {
    if (!shadow || !openPopover) return { popover: null, trigger: null };
    const popover = shadow.querySelector<HTMLElement>(`[data-rail-popover="${openPopover}"]`);
    const trigger = shadow.querySelector<HTMLElement>(`[data-cm-rail-id="${openPopover}"]`);
    return { popover, trigger };
  }

  function getMenuItems(popover: HTMLElement): HTMLElement[] {
    return Array.from(popover.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
  }

  function setOpenPopover(
    next: PlayerRailPopoverKind | null,
    focus: 'first' | 'last' | 'trigger' | null = null
  ) {
    const prev = openPopover;
    openPopover = next;
    render();
    const player = deps.getPlayer();
    syncAutohide(player);

    if (!shadow) return;
    if (focus === 'trigger' && prev) {
      shadow.querySelector<HTMLElement>(`[data-cm-rail-id="${prev}"]`)?.focus();
    } else if (next && (focus === 'first' || focus === 'last')) {
      const popover = shadow.querySelector<HTMLElement>(`[data-rail-popover="${next}"]`);
      if (popover) {
        const items = getMenuItems(popover);
        const target = focus === 'first' ? items[0] : items[items.length - 1];
        target?.focus();
      }
    }
    if (next === 'chapters') {
      const activeRow = shadow.querySelector<HTMLElement>('.cm-ch-row.active');
      if (activeRow && typeof activeRow.scrollIntoView === 'function') {
        activeRow.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function skipToNextChapter(chapters: Chapter[], currentTimeSec: number) {
    const active = getActiveChapter(chapters, currentTimeSec);
    const next = getAdjacentChapter(chapters, currentTimeSec, 'next');
    if (!next) return;
    if (next.startTime - currentTimeSec >= 0.25) {
      deps.onPerformSkip(
        currentTimeSec,
        next.startTime,
        active ? `Skipped "${active.title}"` : `Skipped to "${next.title}"`,
        active ? 'chapter' : 'manual',
        active?.id ?? ''
      );
    } else {
      deps.onSeek(next.startTime);
    }
  }

  function buildPopoverContent(
    popover: HTMLElement,
    kind: PlayerRailPopoverKind,
    model: PlayerRailModel,
    chapters: Chapter[],
    activeChapter: Chapter | null,
    skipSegs: SponsorSegment[],
    highlightSec: number | null,
    peakSec: number | null,
    currentTimeSec: number,
    currentRate: number
  ) {
    const doc = deps.doc;
    const currentSettings = deps.getSettings();

    if (kind === 'chapters') {
      const activeIdx = activeChapter ? chapters.findIndex((c) => c.id === activeChapter.id) : -1;
      const header = doc.createElement('div');
      header.className = 'cm-rail-pop-header';
      const titleSpan = doc.createElement('span');
      titleSpan.textContent = 'Chapters';
      const metaSpan = doc.createElement('span');
      metaSpan.className = 'cm-rail-pop-meta';
      metaSpan.textContent =
        chapters.length > 0
          ? activeIdx >= 0
            ? `${activeIdx + 1}/${chapters.length}`
            : String(chapters.length)
          : '0';
      header.append(titleSpan, metaSpan);
      popover.appendChild(header);

      if (chapters.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'cm-rail-pop-empty';
        empty.textContent = stripEmptyText(deps.getTranscriptStatus(), deps.getTranscriptCount());
        popover.appendChild(empty);
        return;
      }

      for (const ch of chapters) {
        const rel = evaluateChapterRelevance(ch, currentSettings);
        const isActive = Boolean(activeChapter && activeChapter.id === ch.id);
        const row = doc.createElement('button');
        row.type = 'button';
        row.setAttribute('role', 'menuitem');
        row.tabIndex = -1;
        row.className = `cm-ch-row${isActive ? ' active' : ''}${
          rel.relevance === 'skip' ? ' is-skip' : rel.relevance === 'must_watch' ? ' is-care' : ''
        }`;
        row.dataset.cmRailId = `chapter:${ch.id}`;
        row.dataset.chapterId = ch.id;
        row.title = rel.reason ? `${ch.title} (${rel.reason})` : ch.title;
        if (isActive) row.setAttribute('aria-current', 'true');

        const dot = doc.createElement('span');
        dot.className = 'cm-ch-dot';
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

        const time = doc.createElement('span');
        time.className = 'cm-ch-time';
        time.textContent = formatTimestamp(ch.startTime);

        const title = doc.createElement('span');
        title.className = 'cm-ch-title';
        title.textContent = ch.title;

        row.append(dot, time, title);

        if (rel.relevance === 'must_watch') {
          const badge = doc.createElement('span');
          badge.className = 'cm-ch-tag cm-ch-tag--priority';
          badge.textContent = '★ Priority';
          row.appendChild(badge);
        } else if (rel.relevance === 'skip') {
          const badge = doc.createElement('span');
          badge.className = 'cm-ch-tag cm-ch-tag--skip';
          badge.textContent = '⊘ Skip';
          row.appendChild(badge);
        }

        row.addEventListener('click', (e) => {
          e.stopPropagation();
          setOpenPopover(null, 'trigger');
          deps.onSeek(ch.startTime);
        });
        popover.appendChild(row);
      }
      return;
    }

    if (kind === 'speed') {
      const header = doc.createElement('div');
      header.className = 'cm-rail-pop-header';
      const titleSpan = doc.createElement('span');
      titleSpan.textContent = 'Speed & Smart Pace';
      const metaSpan = doc.createElement('span');
      metaSpan.className = 'cm-rail-pop-meta';
      metaSpan.textContent = formatRailRate(currentRate);
      header.append(titleSpan, metaSpan);
      popover.appendChild(header);

      deps.buildSpeedMenu(popover, chapters, currentRate, {
        onClose: () => setOpenPopover(null, 'trigger'),
      });
      return;
    }

    if (kind === 'skips') {
      const totalSec = Math.round(
        skipSegs.reduce((sum, s) => sum + Math.max(0, s.endTime - s.startTime), 0)
      );
      const header = doc.createElement('div');
      header.className = 'cm-rail-pop-header';
      const titleSpan = doc.createElement('span');
      titleSpan.textContent = 'Skips';
      const metaSpan = doc.createElement('span');
      metaSpan.className = 'cm-rail-pop-meta';
      metaSpan.textContent =
        skipSegs.length > 0
          ? `${skipSegs.length} segment${skipSegs.length === 1 ? '' : 's'} · ${formatTimestamp(totalSec)}`
          : '0 segments';
      header.append(titleSpan, metaSpan);
      popover.appendChild(header);

      const autoSkipOn = Boolean(currentSettings.autoSkipIgnoredChapters);
      const topicCount = currentSettings.topicsIgnore.length;
      const toggle = doc.createElement('button');
      toggle.type = 'button';
      toggle.className = 'cm-menu-item';
      toggle.setAttribute('role', 'menuitemcheckbox');
      toggle.setAttribute('aria-checked', String(autoSkipOn));
      toggle.tabIndex = -1;
      toggle.dataset.cmRailId = 'skips:autoskip';
      toggle.textContent =
        topicCount > 0
          ? `Auto-skip ignored chapters (${topicCount})`
          : 'Auto-skip ignored chapters';
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        deps.onToggleAutoSkip();
      });
      popover.appendChild(toggle);

      const sep = doc.createElement('div');
      sep.className = 'cm-menu-sep';
      sep.setAttribute('role', 'separator');
      popover.appendChild(sep);

      if (skipSegs.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'cm-rail-pop-empty';
        empty.textContent = 'No SponsorBlock or AI skip segments for this video.';
        popover.appendChild(empty);
        return;
      }

      for (const seg of skipSegs) {
        const passed = seg.endTime <= currentTimeSec + 0.25;
        const dur = Math.max(1, Math.round(seg.endTime - seg.startTime));
        const catLabel = CATEGORY_LABELS[seg.category] || seg.category;
        const prefix = seg.source === 'ai' ? 'AI ' : '';

        const row = doc.createElement('button');
        row.type = 'button';
        row.setAttribute('role', 'menuitem');
        row.tabIndex = -1;
        row.className = `cm-seg-row${passed ? ' is-passed' : ''}`;
        row.dataset.cmRailId = `seg:${seg.uuid}`;

        const dot = doc.createElement('span');
        dot.className = 'cm-seg-dot';
        dot.style.background = CATEGORY_COLORS[seg.category] || '#00d400';

        const main = doc.createElement('span');
        main.className = 'cm-seg-main';
        const labelEl = doc.createElement('span');
        labelEl.className = 'cm-seg-label';
        labelEl.textContent = `${prefix}${catLabel}`;
        const rangeEl = doc.createElement('span');
        rangeEl.className = 'cm-seg-range';
        rangeEl.textContent = `${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)} · ${dur}s`;
        main.append(labelEl, rangeEl);

        const actionEl = doc.createElement('span');
        actionEl.className = 'cm-seg-action';
        actionEl.textContent = passed
          ? `Jump ${formatTimestamp(seg.startTime)}`
          : `Skip → ${formatTimestamp(seg.endTime)}`;

        row.append(dot, main, actionEl);
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          setOpenPopover(null, 'trigger');
          if (passed) {
            deps.onSeek(seg.startTime);
          } else {
            deps.onPerformSkip(
              currentTimeSec,
              seg.endTime,
              `Skipped ${prefix}${catLabel}`,
              'segment',
              seg.uuid
            );
          }
        });
        popover.appendChild(row);
      }
      return;
    }

    if (kind === 'snap') {
      const header = doc.createElement('div');
      header.className = 'cm-rail-pop-header';
      const titleSpan = doc.createElement('span');
      titleSpan.textContent = 'Snap Frame';
      header.appendChild(titleSpan);
      popover.appendChild(header);

      for (const item of buildSnapModeMenu(deps.isRagConfigured())) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'cm-menu-item';
        btn.setAttribute('role', 'menuitem');
        btn.tabIndex = -1;
        btn.dataset.cmRailId = `snap:${item.mode}`;
        btn.textContent = item.label;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setOpenPopover(null, 'trigger');
          deps.onTriggerSnap(item.mode);
        });
        popover.appendChild(btn);
      }
      return;
    }

    if (kind === 'more') {
      if (model.overflowNote) {
        const note = doc.createElement('div');
        note.className = 'cm-menu-note';
        note.setAttribute('role', 'presentation');
        note.textContent = model.overflowNote;
        popover.appendChild(note);
      }

      for (const item of model.overflow) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'cm-menu-item';
        btn.setAttribute('role', 'menuitem');
        btn.tabIndex = -1;
        btn.dataset.cmRailId = `more:${item.id}`;
        btn.textContent = item.label;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setOpenPopover(null, item.id === 'collapse' ? null : 'trigger');
          if (item.id === 'highlight' && highlightSec !== null) {
            deps.onPerformSkip(currentTimeSec, highlightSec, 'Jumped to highlight');
          } else if (item.id === 'peak' && peakSec !== null) {
            deps.onSeek(peakSec);
          } else if (item.id === 'next') {
            skipToNextChapter(chapters, currentTimeSec);
          } else if (item.id === 'undo') {
            deps.onUndoLastSkip();
          } else if (item.id === 'snap') {
            deps.onTriggerSnap();
          } else if (item.id === 'panel') {
            deps.onOpenSidePanel();
          } else if (item.id === 'collapse') {
            collapsed = !collapsed;
            render();
          }
        });
        popover.appendChild(btn);
      }
    }
  }

  function createActionButton(
    action: PlayerRailAction,
    chapters: Chapter[],
    currentTimeSec: number
  ): HTMLButtonElement {
    const doc = deps.doc;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.dataset.cmRailId = action.id;
    const classes = ['cm-rail-btn'];
    if (action.accent === 'mint') classes.push('cm-rail-btn--mint');
    if (action.accent === 'gold') classes.push('cm-rail-btn--gold');
    if (action.active) classes.push('cm-rail-btn--active');
    btn.className = classes.join(' ');
    btn.title = action.tooltip;
    btn.setAttribute('aria-label', action.tooltip);

    if (action.popover) {
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-controls', `cm-rail-popover-${action.popover}`);
      btn.setAttribute('aria-expanded', String(openPopover === action.popover));
    }

    btn.appendChild(createSvgIcon(doc, action.id));

    if (action.text) {
      const textEl = doc.createElement('span');
      textEl.className = 'cm-rail-text';
      textEl.textContent = action.text;
      btn.appendChild(textEl);
    }

    if (action.badge) {
      const badgeEl = doc.createElement('span');
      badgeEl.className = 'cm-rail-badge';
      badgeEl.textContent = action.badge;
      btn.appendChild(badgeEl);
    }

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (action.popover) {
        const opening = openPopover !== action.popover;
        setOpenPopover(opening ? action.popover : null, opening ? 'first' : null);
      } else if (action.id === 'next') {
        skipToNextChapter(chapters, currentTimeSec);
      } else if (action.id === 'undo') {
        deps.onUndoLastSkip();
      }
    });

    if (action.popover) {
      const popKind = action.popover;
      btn.addEventListener('keydown', (e) => {
        const where = menuTriggerKeyAction(e.key);
        if (!where) return;
        e.preventDefault();
        e.stopPropagation();
        setOpenPopover(popKind, where);
      });
    }

    return btn;
  }

  function isolateKeyEvent(e: Event) {
    const key = (e as KeyboardEvent).key;
    if (key === 'Escape' && openPopover === null) return;
    e.stopPropagation();
  }

  function render() {
    if (disposed) return;
    const player = deps.getPlayer();
    observePlayer(player);

    if (!isEligible(player) || !player) {
      unmount();
      return;
    }

    const doc = deps.doc;
    if (!host || !shadow || host.parentElement !== player) {
      if (!host) {
        host = doc.createElement('div');
        host.id = PLAYER_RAIL_HOST_ID;
        shadow = host.attachShadow({ mode: 'open' });
        for (const ev of ISOLATED_POINTER_EVENTS) {
          host.addEventListener(ev, stopPropagation);
        }
        for (const ev of ISOLATED_KEY_EVENTS) {
          host.addEventListener(ev, isolateKeyEvent);
        }
      }
      player.appendChild(host);
    }

    const activeShadow = shadow;
    if (!activeShadow) return;

    syncBottomOffset(player);

    const focusedId = (activeShadow.activeElement as HTMLElement | null)?.dataset?.cmRailId ?? null;

    const currentSettings = deps.getSettings();
    const chapters = deps.getChapters();
    const currentTimeSec = deps.getCurrentTimeSec();
    const activeChapter = getActiveChapter(chapters, currentTimeSec);
    const activeChapterIndex = activeChapter ? chapters.findIndex((c) => c.id === activeChapter.id) : -1;
    const nextChapter = getAdjacentChapter(chapters, currentTimeSec, 'next');
    lastHadNextChapter = Boolean(nextChapter);

    const allSegs = deps.getSkipSegments();
    const skipSegs = allSegs.filter(
      (s) => s.category !== 'chapter' && s.category !== 'poi_highlight' && !s.disabled
    );
    const highlightSeg = allSegs.find((s) => s.category === 'poi_highlight');
    const highlightSec = highlightSeg ? highlightSeg.startTime : null;
    const peakSec = deps.getTopPeakSec();
    const lastSkip = deps.getLastSkip();
    const currentRate = normalizePlaybackRate(deps.getCurrentRate());
    const paceMode = deps.getPaceMode();

    const model = buildPlayerRailModel({
      availableWidthPx: computeAvailableRailWidth(player.clientWidth || 0),
      chapterCount: chapters.length,
      activeChapterIndex,
      activeChapterTitle: activeChapter?.title ?? null,
      nextChapter: nextChapter ? { title: nextChapter.title, startTime: nextChapter.startTime } : null,
      currentRate,
      paceMode,
      crispOn: Boolean(currentSettings.crispVoiceEnabled),
      skipSegmentCount: skipSegs.length,
      skipTotalSec: Math.round(skipSegs.reduce((sum, s) => sum + Math.max(0, s.endTime - s.startTime), 0)),
      autoSkipOn: Boolean(currentSettings.autoSkipIgnoredChapters),
      ignoreTopicCount: currentSettings.topicsIgnore.length,
      lastSkip,
      snapEnabled: currentSettings.frameArtifactsEnabled === true,
      highlightSec,
      peakSec,
      collapsed,
    });

    if (
      openPopover &&
      (collapsed || !model.actions.some((a) => a.popover === openPopover))
    ) {
      openPopover = null;
    }

    syncAutohide(player);

    activeShadow.textContent = '';

    const style = doc.createElement('style');
    style.textContent = PLAYER_RAIL_CSS;

    const root = doc.createElement('div');
    root.className = 'cm-rail-root';
    for (const ev of ISOLATED_POINTER_EVENTS) {
      root.addEventListener(ev, stopPropagation);
    }
    for (const ev of ISOLATED_KEY_EVENTS) {
      root.addEventListener(ev, isolateKeyEvent);
    }
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && openPopover !== null) {
        e.preventDefault();
        e.stopPropagation();
        setOpenPopover(null, 'trigger');
      }
    });

    if (openPopover) {
      const popover = doc.createElement('div');
      popover.id = `cm-rail-popover-${openPopover}`;
      popover.className = 'cm-rail-popover';
      popover.dataset.railPopover = openPopover;
      popover.setAttribute('role', 'menu');
      popover.setAttribute('aria-label', `ChapterMind ${openPopover} menu`);

      buildPopoverContent(
        popover,
        openPopover,
        model,
        chapters,
        activeChapter,
        skipSegs,
        highlightSec,
        peakSec,
        currentTimeSec,
        currentRate
      );

      popover.addEventListener('keydown', (e) => {
        e.stopPropagation();
        const items = getMenuItems(popover);
        const idx = items.indexOf(shadow?.activeElement as HTMLElement);
        const res = menuKeyAction(e.key, idx, items.length);
        if (res.kind === 'none') return;
        if (res.kind === 'focus') {
          e.preventDefault();
          items[res.index]?.focus();
        } else {
          if (res.preventDefault) e.preventDefault();
          setOpenPopover(null, 'trigger');
        }
      });

      root.appendChild(popover);
    }

    const toolbar = doc.createElement('div');
    toolbar.className = 'cm-rail-pill';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'ChapterMind video controls');

    if (model.collapsed) {
      const expandBtn = doc.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'cm-rail-btn cm-rail-btn--mint';
      expandBtn.dataset.cmRailId = 'expand';
      expandBtn.title = 'Expand ChapterMind toolbar';
      expandBtn.setAttribute('aria-label', 'Expand ChapterMind toolbar');
      expandBtn.appendChild(createSvgIcon(doc, 'expand'));
      const label = doc.createElement('span');
      label.className = 'cm-rail-text';
      label.textContent = 'CM';
      expandBtn.appendChild(label);
      expandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        collapsed = false;
        render();
      });
      toolbar.appendChild(expandBtn);
    } else {
      for (const action of model.actions) {
        toolbar.appendChild(createActionButton(action, chapters, currentTimeSec));
      }
    }

    toolbar.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || openPopover !== null) e.stopPropagation();
      const buttons = Array.from(toolbar.querySelectorAll<HTMLElement>('.cm-rail-btn'));
      const idx = buttons.indexOf(activeShadow.activeElement as HTMLElement);
      const res = toolbarKeyAction(e.key, idx, buttons.length);
      if (res.kind === 'focus') {
        e.preventDefault();
        buttons[res.index]?.focus();
      }
    });

    root.appendChild(toolbar);
    activeShadow.append(style, root);

    if (focusedId) {
      const again = Array.from(activeShadow.querySelectorAll<HTMLElement>('[data-cm-rail-id]')).find(
        (el) => el.dataset.cmRailId === focusedId
      );
      again?.focus();
    }
  }

  function sync() {
    if (disposed) return;
    const player = deps.getPlayer();
    observePlayer(player);
    if (!isEligible(player) || !player) {
      unmount();
      return;
    }
    if (!host || !shadow || host.parentElement !== player) {
      render();
      return;
    }
    syncBottomOffset(player);
    syncAutohide(player);
  }

  function updateActiveOnly() {
    if (disposed || !host || !shadow) return;
    const player = deps.getPlayer();
    if (!isEligible(player)) {
      unmount();
      return;
    }
    const chapters = deps.getChapters();
    const currentTimeSec = deps.getCurrentTimeSec();
    const activeChapter = getActiveChapter(chapters, currentTimeSec);
    const activeIdx = activeChapter ? chapters.findIndex((c) => c.id === activeChapter.id) : -1;
    const hasNextNow = Boolean(getAdjacentChapter(chapters, currentTimeSec, 'next'));

    // If next-chapter availability changed and no popover is open, refresh the pill buttons.
    if (hasNextNow !== lastHadNextChapter && openPopover === null) {
      render();
      return;
    }

    const chaptersBtn = shadow.querySelector<HTMLElement>('[data-cm-rail-id="chapters"]');
    if (chaptersBtn) {
      const tip = formatChaptersTooltip(chapters.length, activeIdx, activeChapter?.title ?? null);
      chaptersBtn.title = tip;
      chaptersBtn.setAttribute('aria-label', tip);
    }

    if (openPopover === 'chapters') {
      const rows = shadow.querySelectorAll<HTMLElement>('.cm-ch-row');
      rows.forEach((row) => {
        const isActive = Boolean(activeChapter && row.dataset.chapterId === activeChapter.id);
        row.classList.toggle('active', isActive);
        if (isActive) row.setAttribute('aria-current', 'true');
        else row.removeAttribute('aria-current');
      });
      const meta = shadow.querySelector<HTMLElement>('.cm-rail-pop-meta');
      if (meta && chapters.length > 0 && activeIdx >= 0) {
        meta.textContent = `${activeIdx + 1}/${chapters.length}`;
      }
    }
  }

  function handleNavigation() {
    if (disposed) return;
    openPopover = null;
    sync();
    if (host) render();
  }

  const onFullscreenChange = () => {
    if (disposed) return;
    const player = deps.getPlayer();
    if (!isEligible(player)) {
      unmount();
    } else {
      render();
    }
  };

  const onDocumentPointerDown = (e: Event) => {
    if (disposed || !openPopover) return;
    const { popover, trigger } = getPopoverParts();
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (!popover || !trigger || isOutsideClick(path, popover, trigger)) {
      setOpenPopover(null, null);
    }
  };

  const onDocumentKeydown = (e: KeyboardEvent) => {
    if (disposed || !openPopover) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpenPopover(null, 'trigger');
    }
  };

  function init() {
    if (initialized || disposed) return;
    initialized = true;
    deps.doc.addEventListener('fullscreenchange', onFullscreenChange);
    deps.doc.addEventListener('webkitfullscreenchange', onFullscreenChange);
    deps.doc.addEventListener('pointerdown', onDocumentPointerDown, true);
    deps.doc.addEventListener('keydown', onDocumentKeydown, true);
    sync();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    disconnectPlayerObservers();
    deps.doc.removeEventListener('fullscreenchange', onFullscreenChange);
    deps.doc.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    deps.doc.removeEventListener('pointerdown', onDocumentPointerDown, true);
    deps.doc.removeEventListener('keydown', onDocumentKeydown, true);
    unmount();
  }

  return {
    init,
    sync,
    render,
    updateActiveOnly,
    handleNavigation,
    dispose,
    getHost: () => host,
    getShadow: () => shadow,
    getOpenPopover: () => openPopover,
    isCollapsed: () => collapsed,
  };
}

let defaultController: FullscreenPlayerRailController | null = null;

export function findFullscreenRailPlayer(doc: Document): HTMLElement | null {
  const fsPlayer = doc.querySelector<HTMLElement>('.html5-video-player.ytp-fullscreen');
  if (fsPlayer) return fsPlayer;
  const moviePlayer = doc.getElementById('movie_player');
  if (moviePlayer) return moviePlayer;
  return doc.querySelector<HTMLElement>('.html5-video-player');
}

function getDefaultController(): FullscreenPlayerRailController {
  if (!defaultController) {
    defaultController = createFullscreenPlayerRailController({
      doc: document,
      win: window,
      getPlayer: () => findFullscreenRailPlayer(document),
      getSettings: () => settings,
      isHeadlessTab: () => IS_HEADLESS_TAB,
      getChapters: () => getEffectiveChapters(),
      getSkipSegments: () => getAllSkipSegments(),
      getCurrentTimeSec: () => getVideoElement()?.currentTime ?? state.currentTimeSec,
      getCurrentRate: () => state.playbackRate ?? getVideoElement()?.playbackRate ?? 1,
      getPaceMode: () => getEffectivePaceMode(),
      getLastSkip: () => skipHistory.peek() ?? null,
      getTopPeakSec: () => {
        const top = [...(state.heatmapPeaks ?? [])].sort((a, b) => b.intensity - a.intensity)[0];
        return top ? top.startSec : null;
      },
      getTranscriptStatus: () => state.transcriptStatus,
      getTranscriptCount: () => state.transcript.length,
      isRagConfigured: () => isRagConfigured(settings),
      onSeek: (sec) => seekTo(sec),
      onPerformSkip: (fromSec, toSec, reason, undoType, undoId) =>
        performSkip(fromSec, toSec, reason, undoType, undoId),
      onUndoLastSkip: () => undoLastSkip(),
      onToggleAutoSkip: () => {
        void saveStripSettings({ autoSkipIgnoredChapters: !settings.autoSkipIgnoredChapters });
      },
      onTriggerSnap: (mode) => {
        void triggerQuickSnapFromPage(mode);
      },
      onOpenSidePanel: () => {
        void sendRuntimeMessage({ type: 'OPEN_SIDEPANEL' }).catch(() => {});
      },
      buildSpeedMenu: (menu, chapters, currentRate, options) =>
        buildSpeedMenuContent(menu, chapters, currentRate, options),
    });
  }
  return defaultController;
}

export function initFullscreenPlayerRail() {
  getDefaultController().init();
}

export function syncFullscreenPlayerRail() {
  getDefaultController().sync();
}

export function renderFullscreenPlayerRail() {
  getDefaultController().render();
}

export function renderFullscreenPlayerRailActiveOnly() {
  getDefaultController().updateActiveOnly();
}

export function handleFullscreenRailNavigation() {
  getDefaultController().handleNavigation();
}

export function disposeFullscreenPlayerRail() {
  defaultController?.dispose();
  defaultController = null;
}
