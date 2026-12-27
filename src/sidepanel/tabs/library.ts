/** Library tab: search and Ask, filter chips, cards, Trash, sync menus, queue and logs panels. */
import type { ExtensionSettings, KnowledgeEntry, SubscriptionProvider, WatchStatus } from '../../shared/types';
import { formatTimestamp, parseTimestamp } from '../../shared/chapters';
import {
  countByWatchStatus,
  effectiveWatchStatus,
  nextWatchStatus,
} from '../../shared/watch-status';
import {
  STANCE_META,
  cloneDefaultSpaces,
  resolveEntrySpaceId,
  type Space,
  type VideoStance,
} from '../../shared/spaces';
import {
  collectTagCounts,
  exportAllToMarkdown,
  exportEntryToMarkdown,
  getActiveEntries,
  getCategoryDepth,
  getCategoryLeaf,
  getTrashedEntries,
  normalizeCategoryPath,
  normalizeTag,
  searchKnowledgeBase,
} from '../../shared/kb-storage';
import type { ActivityLogEntry, QueueJob } from '../../shared/types';
import { formatActivityLogsText, formatLogTimestamp } from '../../shared/logs';
import { addUniqueTopic } from '../../shared/interests';
import { parseGithubRepo } from '../../shared/github-sync';
import { FRIENDLY_ACTION_LABELS, friendlyError } from '../friendly-error';
import { extractAllYouTubeVideoIds } from '../../shared/youtube-url';
import {
  settings,
  kbEntries,
  queueJobs,
  activityLogs,
  setKbEntries,
  setKbLoaded,
  setSettings,
  setQueueJobs,
  setActivityLogs,
} from '../store';
import { sendMessage, openOrSeekVideo } from '../messaging';
import { refreshAccountClips, refreshAccountLibrary } from '../account-sync';
import { reviewedClipVersion } from '../../shared/account-clips';
import { downloadTextFile, preserveFocus, sanitizeFilename } from '../dom-utils';
import { stickyScrollMargin } from '../ui-logic';
import { mountSavedLines, previewRange, savedRange } from '../components/saved-lines';
import { captionTracks } from '../components/saved-captions';
import { S } from '../strings';
import { icon } from '../icons';
import { type BannerAction, showBanner, showErrorBanner, friendlyActionHandler } from '../components/banner';
import { confirmAction } from '../components/confirm-dialog';
import { renderSetupCard } from '../components/setup-card';
import { sendToWebTab, webTabSignal } from '../components/web-tabs';
import { button, iconButton } from '../components/button';
import { chip, pill, removableChip, setChipPressed } from '../components/chip';
import { bindMenu, createMenu, renderMenuItems, setMenuItemChecked, type MenuEntry } from '../components/menu';
import { emptyState } from '../components/empty-state';
import { renderFrameList } from '../components/frame-artifact';
import { sanitizeFrameArtifacts } from '../../shared/frame-artifact';
import { mountDigest } from '../components/digest-view';
import { bindMeaningSearch } from '../components/meaning-search';
import {
  addToCollectionEntries,
  clipInputFromTakeaway,
  mountClipCollections,
  type ClipCollectionsHandle,
} from '../components/clip-collections';
import {
  CLIP_COLLECTIONS_STORAGE_KEY, sanitizeClipCollections, type ClipCollection, type ClipItemInput,
} from '../../shared/clip-collections';
import type { JobKind, JobView } from '../../shared/job-store';
import type { RuntimeMessage } from '../../shared/types';
import {
  DISMISSED_JOBS_KEY,
  finishedJobsToShow,
  isJobFinished,
  jobDoneBanner,
  jobLabel,
  orderJobs,
  renderJobRow,
  withDismissedJob,
} from '../components/bulk-jobs';
import { renderOpenTabsBar, saveInterestUpdate } from './now';
import { renderSettingsTab, aiProviderLabels } from './settings';

const expandedKbIds = new Set<string>();
let kbSearch = '';
type LibraryEntityFilter = keyof typeof S.entityLabels;
let kbEntityFilter: LibraryEntityFilter = 'all';
let kbCategoryFilter = 'all';
let kbTagFilter = 'all';
let kbWatchFilter: 'all' | WatchStatus = 'all';
let kbViewingTrash = false;
let addingCategory = false;
let kbBulkMode = false;
let queueOpen = false;
let logsOpen = false;
const selectedKbIds = new Set<string>();
let lastVisibleKbIds: string[] = [];
/** Weekly digest panel: mounted on open, destroyed on close (each open builds a fresh digest). */
let digestHandle: { destroy: () => void } | null = null;
/** Clip collections panel: mounted on first open, then kept (it follows CLIP_COLLECTIONS_UPDATED). */
let collectionsHandle: ClipCollectionsHandle | null = null;
/** Current collections, for the "Add to collection" menus on Library cards. */
let clipCollections: ClipCollection[] = [];

/** How many category chips sit in the filter row; the rest go in the Filter menu. */
const VISIBLE_CATEGORY_CHIPS = 3;
const DEFAULT_CATEGORIES = ['Work', 'AI & Tech', 'AI & Tech / Coding Agents', 'Learning', 'Personal'];
const CATEGORY_ICON_CHOICES = ['📁', '🤖', '⚡', '💼', '📚', '🌿', '🔥', '🧪'];
const CATEGORY_COLOR_CHOICES = ['#10b981', '#38bdf8', '#a78bfa', '#f59e0b', '#f43f5e', '#ec4899'];
const ENTITY_TYPES = Object.keys(S.entityLabels) as LibraryEntityFilter[];

function libraryCategories(): string[] {
  return settings.kbCategories?.length ? settings.kbCategories : DEFAULT_CATEGORIES;
}

/** Category icon and colour are the user's own choices (emoji included), shown as data. */
function getCategoryStyle(cat: string): { icon: string; color: string } {
  const norm = normalizeCategoryPath(cat);
  const direct = settings.kbCategoryMeta?.[norm];
  if (direct?.icon || direct?.color) {
    return { icon: direct.icon || '📁', color: direct.color || '#38bdf8' };
  }
  const parent = norm.split(' / ')[0] ?? '';
  const parentMeta = parent ? settings.kbCategoryMeta?.[parent] : undefined;
  return { icon: parentMeta?.icon || '📁', color: parentMeta?.color || '#38bdf8' };
}

function findCitedVideo(rawTitle: string, candidates: KnowledgeEntry[]): KnowledgeEntry | undefined {
  const needle = rawTitle.trim().toLowerCase().replace(/^["'`]+|["'`]+$/g, '');
  if (!needle) return candidates[0];
  const pool = candidates.length > 0 ? [...candidates, ...kbEntries] : kbEntries;
  const exact = pool.find((e) => e.title.toLowerCase() === needle);
  if (exact) return exact;
  const contains = pool.find(
    (e) => e.title.toLowerCase().includes(needle) || needle.includes(e.title.toLowerCase().slice(0, 24))
  );
  if (contains) return contains;
  const words = needle.split(/\s+/).filter((w) => w.length >= 3);
  let best: { entry: KnowledgeEntry; hits: number } | null = null;
  for (const e of pool) {
    const t = e.title.toLowerCase();
    const hits = words.filter((w) => t.includes(w)).length;
    if (hits > 0 && (!best || hits > best.hits)) best = { entry: e, hits };
  }
  return best?.entry ?? candidates[0];
}

function answerHeader(ansBox: HTMLElement) {
  const head = document.createElement('div');
  head.className = 'answer-head';
  const title = document.createElement('span');
  title.className = 'section-title';
  title.textContent = 'Answer';
  head.append(
    title,
    iconButton({
      icon: 'close',
      label: S.askClose,
      onClick: () => {
        ansBox.classList.add('hidden');
        ansBox.textContent = '';
        document.getElementById('kb-search-input')?.focus();
      },
    })
  );
  ansBox.appendChild(head);
}

export function renderKbAnswer(ansBox: HTMLElement, answerText: string, matchedEntries: KnowledgeEntry[] = []) {
  ansBox.classList.remove('hidden', 'is-error');
  ansBox.textContent = '';
  answerHeader(ansBox);

  const textWrap = document.createElement('div');
  textWrap.className = 'answer-text';

  // Turn [Video Title @ MM:SS] or [Video Title @ H:MM:SS] into buttons that open the video there.
  const citeRe = /\[([^\]]+?)\s*@\s*(\d{1,2}:\d{2}(?::\d{2})?)\]/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = citeRe.exec(answerText)) !== null) {
    if (m.index > lastIdx) textWrap.appendChild(document.createTextNode(answerText.slice(lastIdx, m.index)));
    const citedTitle = m[1]!.trim();
    const tsStr = m[2]!;
    const sec = parseTimestamp(tsStr) ?? 0;
    const target = findCitedVideo(citedTitle, matchedEntries);
    if (target) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cite-pill';
      btn.appendChild(icon('play', 11));
      btn.appendChild(
        document.createTextNode(`${citedTitle.slice(0, 34)}${citedTitle.length > 34 ? '…' : ''} @ ${tsStr}`)
      );
      btn.title = S.citeJump(target.title, tsStr);
      btn.addEventListener('click', () => void openOrSeekVideo(target.videoId, sec));
      textWrap.appendChild(btn);
    } else {
      textWrap.appendChild(document.createTextNode(m[0]));
    }
    lastIdx = citeRe.lastIndex;
  }
  if (lastIdx < answerText.length) textWrap.appendChild(document.createTextNode(answerText.slice(lastIdx)));
  ansBox.appendChild(textWrap);
}

function selectCategory(value: string) {
  kbViewingTrash = false;
  kbCategoryFilter = value;
  renderKbTab();
}

function categoryChipLabel(cat: string): string {
  const depth = getCategoryDepth(cat);
  return depth > 0 ? getCategoryLeaf(cat) : cat;
}

/** Filter row: All + a few categories as chips; Trash chip; the rest in the Filter menu. */
function renderFilterRow(activeEntries: KnowledgeEntry[], trashedCount: number) {
  const wrap = document.getElementById('kb-category-chips');
  if (!wrap) return;
  const categories = libraryCategories();
  // The selected category always has a visible chip, so the filter state is never hidden.
  const visible = categories.filter((c) => getCategoryDepth(c) === 0).slice(0, VISIBLE_CATEGORY_CHIPS);
  if (kbCategoryFilter !== 'all' && kbCategoryFilter !== 'uncategorized' && !visible.includes(kbCategoryFilter)) {
    visible.push(kbCategoryFilter);
  }

  preserveFocus(wrap, () => {
    wrap.textContent = '';
    const all = chip({
      label: S.allCategories,
      pressed: !kbViewingTrash && kbCategoryFilter === 'all',
      onClick: () => selectCategory('all'),
    });
    all.dataset.focusKey = 'cat:all';
    wrap.appendChild(all);
    for (const cat of visible) {
      const style = getCategoryStyle(cat);
      const c = chip({
        label: `${style.icon} ${categoryChipLabel(cat)}`,
        title: cat,
        pressed: !kbViewingTrash && kbCategoryFilter === cat,
        onClick: () => selectCategory(cat),
      });
      const dot = document.createElement('span');
      dot.className = 'cat-dot';
      dot.style.background = style.color;
      dot.setAttribute('aria-hidden', 'true');
      c.prepend(dot);
      c.dataset.focusKey = `cat:${cat}`;
      wrap.appendChild(c);
    }
    if (kbCategoryFilter === 'uncategorized') {
      const u = chip({ label: S.uncategorized, pressed: !kbViewingTrash, onClick: () => selectCategory('uncategorized') });
      u.dataset.focusKey = 'cat:uncategorized';
      wrap.appendChild(u);
    }
  });

  fitFilterChips(wrap);

  const trashBtn = document.getElementById('kb-trash-tab-btn');
  if (trashBtn) {
    trashBtn.textContent = S.trashChip(trashedCount);
    setChipPressed(trashBtn, kbViewingTrash);
  }

  // Active filters that have no chip of their own (entity type, tag) as removable tokens.
  const tokens = document.getElementById('kb-active-filters');
  if (tokens) {
    preserveFocus(tokens, () => {
      tokens.textContent = '';
      if (kbViewingTrash) {
        tokens.classList.add('hidden');
        return;
      }
      if (kbEntityFilter !== 'all') {
        const label = S.entityLabels[kbEntityFilter];
        const t = removableChip({
          label,
          removeLabel: S.clearFilter(label),
          tone: 'info',
          onRemove: () => {
            kbEntityFilter = 'all';
            renderKbTab();
            document.getElementById('kb-filter-btn')?.focus();
          },
        });
        tokens.appendChild(t);
      }
      if (kbTagFilter !== 'all') {
        const label = `#${kbTagFilter}`;
        tokens.appendChild(
          removableChip({
            label,
            removeLabel: S.clearFilter(label),
            tone: 'info',
            onRemove: () => {
              kbTagFilter = 'all';
              renderKbTab();
              document.getElementById('kb-filter-btn')?.focus();
            },
          })
        );
      }
      tokens.classList.toggle('hidden', tokens.childElementCount === 0);
    });
  }

  const filterBtn = document.getElementById('kb-filter-btn');
  const moreActive = kbEntityFilter !== 'all' || kbTagFilter !== 'all' || kbCategoryFilter === 'uncategorized';
  filterBtn?.classList.toggle('active', moreActive);
  void activeEntries;
}

/**
 * Keeps the filter row to one line without clipping a chip: category chips that do not fit are
 * hidden (every category is also in the Filter menu). The "All" chip and the selected one stay.
 */
function fitFilterChips(wrap: HTMLElement) {
  const chips = Array.from(wrap.querySelectorAll<HTMLElement>('.chip'));
  chips.forEach((c) => c.classList.remove('hidden'));
  if (wrap.clientWidth === 0) return; // tab not visible yet; refitted when the Library opens
  for (let i = chips.length - 1; i > 0 && wrap.scrollWidth > wrap.clientWidth + 1; i--) {
    const c = chips[i]!;
    if (c.getAttribute('aria-pressed') === 'true') continue;
    c.classList.add('hidden');
  }
}

/** Entries for the Filter menu (built each time it opens, so counts are current). */
function filterMenuEntries(): MenuEntry[] {
  const activeEntries = getActiveEntries(kbEntries);
  const categories = libraryCategories();
  const entries: MenuEntry[] = [{ group: S.categories }];
  for (const cat of categories) {
    const style = getCategoryStyle(cat);
    const depth = getCategoryDepth(cat);
    entries.push({
      label: `${depth > 0 ? '   ' : ''}${style.icon} ${categoryChipLabel(cat)}`,
      kind: 'radio',
      checked: !kbViewingTrash && kbCategoryFilter === cat,
      title: cat,
      onSelect: () => selectCategory(cat),
    });
  }
  entries.push({
    label: S.uncategorized,
    kind: 'radio',
    checked: !kbViewingTrash && kbCategoryFilter === 'uncategorized',
    onSelect: () => selectCategory('uncategorized'),
  });
  entries.push({ label: `${S.newCategory}…`, icon: 'plus', onSelect: () => openCategoryCreator() });

  entries.push({ group: S.entityTypes });
  for (const type of ENTITY_TYPES) {
    entries.push({
      label: S.entityLabels[type],
      kind: 'radio',
      checked: kbEntityFilter === type,
      onSelect: () => {
        kbViewingTrash = false;
        kbEntityFilter = type;
        renderKbTab();
      },
    });
  }

  const counts = collectTagCounts(activeEntries).slice(0, 14);
  if (counts.length > 0) {
    entries.push({ group: S.tags });
    for (const { tag, count } of counts) {
      entries.push({
        label: `#${tag}`,
        hint: String(count),
        kind: 'radio',
        checked: kbTagFilter === tag,
        title: S.filterTag(tag),
        onSelect: () => {
          kbViewingTrash = false;
          kbTagFilter = kbTagFilter === tag ? 'all' : tag;
          renderKbTab();
        },
      });
    }
    if (kbTagFilter !== 'all') {
      const n = counts.find((c) => c.tag === kbTagFilter)?.count ?? 0;
      const tag = kbTagFilter;
      entries.push({ separator: true });
      entries.push({
        label: S.removeTagEverywhere(tag, n),
        icon: 'trash',
        danger: true,
        onSelect: () => void removeTagEverywhere(tag, n),
      });
    }
  }
  return entries;
}

async function removeTagEverywhere(tag: string, count: number) {
  if (
    count > 1 &&
    !(await confirmAction({
      title: S.removeTagTitle(tag),
      message: S.removeTagBody(count),
      confirmLabel: S.removeTagConfirm,
    }))
  ) {
    return;
  }
  try {
    const res = await sendMessage<{ updatedCount: number }>({ type: 'KB_DELETE_TAG_GLOBAL', tag });
    if (res.updatedCount) refreshAfterLibraryChange();
    if (kbTagFilter === tag) kbTagFilter = 'all';
    await loadKb();
    showBanner(S.removedTag(tag, res.updatedCount), 'info');
  } catch (err) {
    showErrorBanner(err, S.removeTagFailed);
  }
}

function openCategoryCreator() {
  addingCategory = true;
  renderCategoryCreator();
}

function renderCategoryCreator() {
  const box = document.getElementById('kb-cat-creator');
  if (!box) return;
  box.textContent = '';
  if (!addingCategory) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  let pickedIcon = CATEGORY_ICON_CHOICES[0]!;
  let pickedColor = CATEGORY_COLOR_CHOICES[0]!;

  const close = () => {
    addingCategory = false;
    renderCategoryCreator();
    document.getElementById('lib-organize-btn')?.focus();
  };

  const title = document.createElement('h3');
  title.className = 'section-title';
  title.textContent = S.newCategory;

  const nameRow = document.createElement('div');
  nameRow.className = 'inline-add';
  const label = document.createElement('label');
  label.className = 'sr-only';
  label.htmlFor = 'kb-new-cat-input';
  label.textContent = S.newCategory;
  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'kb-new-cat-input';
  input.className = 'input';
  input.placeholder = S.newCategoryPlaceholder;
  const saveBtn = button({ label: S.addCategory, variant: 'primary', size: 'md' });
  const cancelBtn = button({ label: S.cancel, variant: 'ghost', size: 'md', onClick: close });
  nameRow.append(label, input, saveBtn, cancelBtn);

  const pickRow = (choices: string[], kind: 'icon' | 'color') => {
    const row = document.createElement('div');
    row.className = 'cat-creator-row';
    row.setAttribute('role', 'radiogroup');
    row.setAttribute('aria-label', kind === 'icon' ? 'Icon' : 'Colour');
    const btns: HTMLButtonElement[] = [];
    for (const val of choices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      const on = val === (kind === 'icon' ? pickedIcon : pickedColor);
      b.setAttribute('aria-checked', String(on));
      b.className = kind === 'icon' ? 'icon-pick-btn' : 'swatch-btn';
      if (kind === 'icon') b.textContent = val;
      else b.style.background = val;
      b.setAttribute('aria-label', kind === 'icon' ? S.categoryIcon(val) : S.categoryColour(val));
      b.title = kind === 'icon' ? val : val;
      b.addEventListener('click', () => {
        if (kind === 'icon') pickedIcon = val;
        else pickedColor = val;
        btns.forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      });
      btns.push(b);
      row.appendChild(b);
    }
    return row;
  };

  const commit = () => {
    const val = normalizeCategoryPath(input.value);
    if (!val) {
      input.focus();
      return;
    }
    addingCategory = false;
    const nextCats = addUniqueTopic(libraryCategories(), val);
    const nextMeta = { ...(settings.kbCategoryMeta ?? {}), [val]: { icon: pickedIcon, color: pickedColor } };
    kbCategoryFilter = val;
    kbViewingTrash = false;
    void saveInterestUpdate({ kbCategories: nextCats, kbCategoryMeta: nextMeta }).then(() => {
      renderCategoryCreator();
      renderKbTab();
    });
  };
  saveBtn.addEventListener('click', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    }
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  box.append(title, nameRow, pickRow(CATEGORY_ICON_CHOICES, 'icon'), pickRow(CATEGORY_COLOR_CHOICES, 'color'));
  input.focus();
}

function renderBulkBar(categories: string[]) {
  const bar = document.getElementById('kb-bulk-bar');
  setMenuItemChecked(document.getElementById('kb-bulk-toggle-btn'), kbBulkMode);
  if (!bar) return;
  bar.classList.toggle('hidden', !kbBulkMode || kbViewingTrash);
  if (!kbBulkMode || kbViewingTrash) return;

  const countEl = document.getElementById('kb-bulk-count');
  if (countEl) countEl.textContent = S.selected(selectedKbIds.size);

  const sel = document.getElementById('kb-bulk-cat-select') as HTMLSelectElement | null;
  if (sel) {
    const prev = sel.value;
    sel.textContent = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = S.uncategorized;
    sel.appendChild(none);
    for (const c of categories) {
      const st = getCategoryStyle(c);
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = `${st.icon} ${c}`;
      sel.appendChild(opt);
    }
    if (prev && categories.includes(prev)) sel.value = prev;
  }
}

// Coalesce quick edits and Trash → Undo. A closed panel picks up persisted changes on reopen.
let libraryChangeTimer: ReturnType<typeof setTimeout>;
function refreshAfterLibraryChange() {
  clearTimeout(libraryChangeTimer);
  libraryChangeTimer = setTimeout(() => void refreshAccountLibrary(), 750);
}

/** Banner action that restores a just-trashed entry via the existing KB_RESTORE message (U-3). */
function undoTrashAction(entry: KnowledgeEntry): BannerAction {
  return {
    label: 'Undo',
    onClick: async () => {
      try {
        await sendMessage({ type: 'KB_RESTORE', videoId: entry.videoId });
        refreshAfterLibraryChange();
        await loadKb();
        showBanner(S.restored(entry.title), 'success');
      } catch (err) {
        showErrorBanner(err, S.restoreFailed);
      }
    },
  };
}

async function moveToTrash(entry: KnowledgeEntry) {
  const retentionDays = settings.trashRetentionDays || 30;
  await sendMessage({ type: 'KB_TRASH', videoId: entry.videoId });
  refreshAfterLibraryChange();
  await loadKb();
  showBanner(S.movedToTrash(retentionDays), 'info', undoTrashAction(entry));
  document.getElementById('kb-search-input')?.focus();
}

function renderTrashCard(entry: KnowledgeEntry, retentionDays: number): HTMLElement {
  const card = document.createElement('div');
  card.className = 'item-card lib-card is-trashed';
  card.dataset.videoId = entry.videoId;

  const head = document.createElement('div');
  head.className = 'lib-card-head';
  const text = document.createElement('div');
  text.className = 'lib-card-text';
  const title = document.createElement('span');
  title.className = 'item-title';
  title.textContent = entry.title;
  const sub = document.createElement('span');
  sub.className = 'item-sub';
  sub.textContent = [entry.channelName, entry.category].filter(Boolean).join(' · ');
  text.append(title, sub);
  const daysLeft = Math.max(1, Math.ceil(retentionDays - (Date.now() - (entry.trashedAt ?? Date.now())) / 86_400_000));
  head.append(text, pill({ label: S.daysLeft(daysLeft), tone: 'neutral', className: 'pill-xs' }));

  const actions = document.createElement('div');
  actions.className = 'lib-card-actions';
  const restoreBtn = button({
    label: S.restore,
    icon: 'restore',
    variant: 'secondary',
    focusKey: `trash:${entry.videoId}:restore`,
    onClick: undoTrashAction(entry).onClick,
  });
  restoreBtn.setAttribute('aria-label', S.restoreLabel(entry.title));
  const delBtn = button({
    label: S.deleteForever,
    icon: 'trash',
    variant: 'danger',
    focusKey: `trash:${entry.videoId}:delete`,
    title: 'Permanently delete this browser copy',
    onClick: async () => {
      // U-3: permanent delete needs an explicit confirmation.
      const ok = await confirmAction({
        title: S.deleteConfirmTitle,
        message: S.deleteConfirmBody(entry.title),
        confirmLabel: S.deleteForever,
      });
      if (!ok) return;
      try {
        await sendMessage({ type: 'KB_DELETE', videoId: entry.videoId });
        refreshAfterLibraryChange();
        showBanner(S.deleted(entry.title), 'info');
      } catch (error) {
        showErrorBanner(error, 'Could not delete the browser copy. Review Trash and try again.');
      }
      await loadKb();
    },
  });
  delBtn.setAttribute('aria-label', S.deleteLabel(entry.title));
  actions.append(restoreBtn, delBtn);
  card.append(head, actions);
  return card;
}

function timedLink(video: string, seconds: number, text: string, secondary?: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'takeaway-link';
  button.addEventListener('click', () => void openOrSeekVideo(video, seconds));
  const badge = document.createElement('span');
  badge.className = 'ts-badge';
  badge.textContent = formatTimestamp(seconds);
  const label = document.createElement('span');
  label.textContent = text;
  if (secondary) {
    const translation = document.createElement('span');
    translation.className = 'phone-secondary';
    translation.textContent = secondary;
    label.append(translation);
  }
  button.append(badge, label);
  return button;
}

function buildCardDetail(entry: KnowledgeEntry, categories: string[]): HTMLElement {
  const detail = document.createElement('div');
  detail.className = 'kb-detail';
  detail.id = `kb-detail-${entry.videoId}`;

  const tldr = document.createElement('p');
  tldr.className = 'tldr';
  tldr.textContent = entry.tldr || S.noSummary;
  detail.appendChild(tldr);
  for (const analysis of captionTracks(entry)) {
    const phone = document.createElement('details');
    phone.className = 'phone-analysis';
    const title = document.createElement('summary');
    const range = savedRange(analysis.lines, entry.durationSec);
    const translated = analysis.lines.some(line => typeof line?.translation === 'string' && line.translation.trim());
    const heading = analysis.alternative === 'earlier' ? 'Earlier transcript'
      : analysis.alternative === 'translation' ? 'Other saved translation'
      : analysis.lines.length ? 'Saved transcript' : analysis.chapters.length ? 'Saved chapters' : 'Saved summary';
    title.textContent = heading + (translated && analysis.alternative !== 'translation'
      ? ' · Original & ' + (analysis.language || 'translation') : '');
    if (range) {
      const coverage = document.createElement('span');
      coverage.className = 'saved-caption-coverage';
      coverage.textContent = 'Saved cues ' + range;
      title.append(coverage);
    }
    phone.append(title);
    // Construct the cue list only when opened. Full transcripts can span thousands of lines.
    phone.addEventListener('toggle', () => {
      if (!phone.open || phone.childElementCount > 1) return;
      if (analysis.summary && analysis.summary !== entry.tldr) {
        const description = document.createElement('p');
        description.textContent = analysis.summary;
        phone.append(description);
      }
      const list = document.createElement('div');
      list.className = 'takeaways';
      for (const chapter of analysis.chapters ?? []) {
        list.append(timedLink(entry.videoId, chapter.startTime, chapter.title, chapter.summary));
      }
      if (list.childElementCount) {
        list.classList.add('saved-chapters');
        list.setAttribute('role', 'group');
        list.setAttribute('aria-label', 'Saved chapters');
        phone.append(list);
      }
      mountSavedLines(phone, entry, analysis, timedLink);
    });
    detail.append(phone);
  }

  const filteredEntities =
    kbEntityFilter !== 'all' ? entry.entities.filter((e) => e.type === kbEntityFilter) : entry.entities;
  if (filteredEntities.length > 0) {
    const entWrap = document.createElement('div');
    entWrap.className = 'chip-row';
    for (const ent of filteredEntities.slice(0, 30)) {
      const c = chip({
        label: `${ent.name} · ${ent.type} · ${formatTimestamp(ent.timestampSec)}`,
        className: 'chip-sm',
        title: ent.note,
        onClick: () => void openOrSeekVideo(entry.videoId, ent.timestampSec),
      });
      entWrap.appendChild(c);
    }
    detail.appendChild(entWrap);
  }

  // Tags: click filters the Library, x removes the tag from this video, input adds one.
  const saveTags = async (tags: string[]) => {
    try {
      await sendMessage({ type: 'KB_SET_TAGS', videoId: entry.videoId, previousTags: entry.tags, tags });
      refreshAfterLibraryChange();
    } catch (error) {
      showErrorBanner(error, 'Could not change tags. Check the latest video and try again.');
    }
    await loadKb();
  };
  const tagWrap = document.createElement('div');
  tagWrap.className = 'token-row';
  entry.tags.forEach((tag, i) => {
    const t = removableChip({
      label: `#${tag}`,
      removeLabel: S.removeTagFrom(tag),
      tone: 'neutral',
      labelTitle: S.filterTag(tag),
      onLabelClick: () => {
        kbTagFilter = tag;
        renderKbTab();
      },
      onRemove: () => saveTags(entry.tags.filter(x => x !== tag)),
    });
    const rm = t.querySelector<HTMLElement>('.token-remove');
    if (rm) rm.dataset.focusKey = `card:${entry.videoId}:tag:${i}`;
    tagWrap.appendChild(t);
  });
  const addLabel = document.createElement('label');
  addLabel.className = 'sr-only';
  addLabel.htmlFor = `kb-tag-add-${entry.videoId}`;
  addLabel.textContent = S.addTag;
  const addTagInput = document.createElement('input');
  addTagInput.type = 'text';
  addTagInput.id = `kb-tag-add-${entry.videoId}`;
  addTagInput.className = 'input input-sm kb-tag-add-input';
  addTagInput.placeholder = '+ tag';
  addTagInput.dataset.focusKey = `card:${entry.videoId}:tag-add`;
  addTagInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const clean = normalizeTag(addTagInput.value);
    if (!clean) return;
    if (entry.tags.some(tag => normalizeTag(tag) === clean)) {
      showBanner('This tag is already on the video.', 'info');
      return;
    }
    if (entry.tags.length >= 20) {
      showBanner('Remove a tag before adding another.', 'error');
      return;
    }
    await saveTags([...entry.tags, clean]);
  });
  tagWrap.append(addLabel, addTagInput);
  detail.appendChild(tagWrap);

  if (entry.keyTakeaways.length > 0) {
    const tkList = document.createElement('div');
    tkList.className = 'takeaways';
    entry.keyTakeaways.forEach((tk, i) => {
      const wrap = document.createElement('div');
      wrap.className = 'takeaway-row';
      const row = timedLink(entry.videoId, tk.timestampSec, tk.text);
      // F5: "Add to collection" menu (existing collections, then "New collection…").
      const clip = clipInputFromTakeaway(entry.videoId, tk);
      const collect = createMenu({
        label: S.addToCollectionFor(tk.text),
        icon: 'clip',
        className: 'takeaway-collect-btn',
        focusKey: `card:${entry.videoId}:tk:${i}:collect`,
        items: () =>
          addToCollectionEntries(clipCollections, clip, {
            add: (c) => void addClipToCollection(c, clip),
            create: () => openNewCollectionForm(wrap, clip, collect.trigger, `${entry.videoId}-${i}`),
          }),
      });
      wrap.append(row, collect.wrap);
      tkList.appendChild(wrap);
    });
    detail.appendChild(tkList);
  }

  // Preview (v0.4 Phase 5): text read from snapped frames, with seek links and Remove.
  const frames = renderFrameList(entry.videoId, sanitizeFrameArtifacts(entry.frameArtifacts), {
    onSeek: (sec) => void openOrSeekVideo(entry.videoId, sec),
    onRemove: async (art) => {
      const ts = formatTimestamp(art.timeSec);
      try {
        await sendMessage({ type: 'FRAME_ARTIFACT_DELETE', videoId: entry.videoId, artifactId: art.id });
        await loadKb();
        showBanner(S.frameRemoved(ts), 'info');
      } catch (err) {
        showErrorBanner(err, S.frameRemoveFailed);
      }
    },
  });
  if (frames) detail.appendChild(frames);

  // Space selector + quick Opinion / Stance pills (synced with Adaptive Spaces Studio)
  const spaceRow = document.createElement('div');
  spaceRow.className = 'field-inline';
  const spaceLabel = document.createElement('label');
  spaceLabel.className = 'field-label';
  spaceLabel.htmlFor = `kb-space-${entry.videoId}`;
  spaceLabel.textContent = 'Space';
  const spaceSel = document.createElement('select');
  spaceSel.id = `kb-space-${entry.videoId}`;
  spaceSel.className = 'input kb-cat-select kb-space-select';
  const currentSpaceId = resolveEntrySpaceId(entry, kbSpaces);
  for (const sp of kbSpaces) {
    const opt = document.createElement('option');
    opt.value = sp.id;
    opt.textContent = `${sp.name} (${sp.mode === 'full' ? 'Full' : 'Simple'})`;
    spaceSel.appendChild(opt);
  }
  spaceSel.value = currentSpaceId;
  spaceSel.addEventListener('change', async () => {
    const nextId = spaceSel.value;
    entry.spaceId = nextId;
    await sendMessage({ type: 'KB_SET_SPACE', videoId: entry.videoId, spaceId: nextId });
    refreshAfterLibraryChange();
    await loadKb();
  });
  spaceRow.append(spaceLabel, spaceSel);
  detail.appendChild(spaceRow);

  const stanceRow = document.createElement('div');
  stanceRow.className = 'field-inline lib-stance-row';
  const stanceLabel = document.createElement('span');
  stanceLabel.className = 'field-label';
  stanceLabel.textContent = 'Opinion';
  const stanceGroup = document.createElement('div');
  stanceGroup.className = 'token-row';
  stanceGroup.setAttribute('role', 'group');
  stanceGroup.setAttribute('aria-label', `Opinion for ${entry.title}`);
  for (const stKey of ['adopt', 'caveat', 'disagree', 'exclude'] as const satisfies readonly VideoStance[]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const active = entry.stance === stKey;
    btn.className = `chip chip-sm lib-stance-chip${active ? ' is-active' : ''}`;
    btn.dataset.stance = stKey;
    btn.setAttribute('aria-pressed', String(active));
    btn.textContent = STANCE_META[stKey].label;
    btn.title = STANCE_META[stKey].ragHint;
    btn.addEventListener('click', async () => {
      const nextStance: VideoStance | undefined = entry.stance === stKey ? undefined : stKey;
      entry.stance = nextStance;
      renderKbTab();
      try {
        const res = await sendMessage<{ entry?: KnowledgeEntry }>({
          type: 'KB_SET_STANCE',
          videoId: entry.videoId,
          stance: nextStance,
          myTake: entry.myTake,
        });
        if (res?.entry) {
          setKbEntries(kbEntries.map((e) => (e.videoId === entry.videoId ? res.entry! : e)));
          renderKbTab();
        }
        refreshAfterLibraryChange();
        showBanner(nextStance ? `Opinion: ${STANCE_META[nextStance].label}` : 'Opinion cleared', 'info');
      } catch (err) {
        showErrorBanner(err, 'Could not save opinion');
      }
    });
    stanceGroup.appendChild(btn);
  }
  stanceRow.append(stanceLabel, stanceGroup);
  detail.appendChild(stanceRow);

  const catRow = document.createElement('div');
  catRow.className = 'field-inline';
  const catLabel = document.createElement('label');
  catLabel.className = 'field-label';
  catLabel.htmlFor = `kb-cat-${entry.videoId}`;
  catLabel.textContent = S.category;
  const catSel = document.createElement('select');
  catSel.id = `kb-cat-${entry.videoId}`;
  catSel.className = 'input kb-cat-select';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = S.uncategorized;
  catSel.appendChild(noneOpt);
  const options = entry.category && !categories.includes(entry.category) ? [...categories, entry.category] : categories;
  for (const c of options) {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    catSel.appendChild(opt);
  }
  catSel.value = entry.category || '';
  catSel.addEventListener('change', async () => {
    await sendMessage({ type: 'KB_SET_CATEGORY', videoId: entry.videoId, category: catSel.value });
    refreshAfterLibraryChange();
    await loadKb();
  });
  catRow.append(catLabel, catSel);
  detail.appendChild(catRow);
  return detail;
}

async function setEntryWatchStatus(entry: KnowledgeEntry, watchStatus: WatchStatus) {
  const prevStatus = entry.watchStatus;
  const prevPct = entry.watchedPercent;
  const prevSec = entry.watchedSec;
  entry.watchStatus = watchStatus;
  if (watchStatus === 'watched') {
    entry.watchedPercent = 100;
    entry.watchedSec = entry.durationSec || entry.watchedSec;
  } else if (watchStatus === 'unwatched') {
    entry.watchedPercent = 0;
    entry.watchedSec = 0;
  }
  renderKbTab();
  try {
    const res = await sendMessage<{ ok?: boolean; entry?: KnowledgeEntry }>({
      type: 'KB_SET_WATCH_STATUS',
      videoId: entry.videoId,
      watchStatus,
    });
    if (res?.entry) {
      setKbEntries(kbEntries.map((e) => (e.videoId === entry.videoId ? res.entry! : e)));
      renderKbTab();
    }
    refreshAfterLibraryChange();
    showBanner(S.watchStatusUpdated(S.watchStatusLabel[watchStatus] ?? watchStatus), 'info');
  } catch (err) {
    entry.watchStatus = prevStatus;
    entry.watchedPercent = prevPct;
    entry.watchedSec = prevSec;
    renderKbTab();
    showErrorBanner(err, 'Could not update watch status');
  }
}

function renderWatchStatusRow(activeEntries: KnowledgeEntry[]) {
  const row = document.getElementById('kb-watch-status-row');
  if (!row) return;
  row.textContent = '';
  if (kbViewingTrash || activeEntries.length === 0) {
    row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  const counts = countByWatchStatus(activeEntries);
  const pills: Array<{ key: 'all' | WatchStatus; count: number }> = [
    { key: 'all', count: counts.all },
    { key: 'want', count: counts.want },
    { key: 'unwatched', count: counts.unwatched },
    { key: 'watched', count: counts.watched },
    { key: 'tldr_only', count: counts.tldr_only },
  ];
  for (const p of pills) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip chip-sm watch-filter-chip${kbWatchFilter === p.key ? ' is-active' : ''}`;
    btn.setAttribute('aria-pressed', String(kbWatchFilter === p.key));
    btn.dataset.watchStatus = p.key;
    if (p.key === 'want') btn.appendChild(icon('star', 11));
    else if (p.key === 'watched') btn.appendChild(icon('check', 11));
    const base = S.watchStatusShort[p.key] ?? p.key;
    btn.appendChild(document.createTextNode(p.key === 'all' ? `${base} (${p.count})` : `${base} ${p.count}`));
    btn.addEventListener('click', () => {
      kbWatchFilter = p.key;
      renderKbTab();
    });
    row.appendChild(btn);
  }
}

function renderEntryCard(
  entry: KnowledgeEntry,
  bestTimestampSec: number,
  matchSnippet: string,
  categories: string[]
): HTMLElement {
  const watchStatus = effectiveWatchStatus(entry);
  const card = document.createElement('div');
  card.className = `item-card lib-card is-${watchStatus}`;
  card.dataset.videoId = entry.videoId;
  card.dataset.watchStatus = watchStatus;
  const expanded = expandedKbIds.has(entry.videoId);

  const head = document.createElement('div');
  head.className = 'lib-card-head';

  if (kbBulkMode) {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'kb-bulk-check';
    cb.checked = selectedKbIds.has(entry.videoId);
    cb.setAttribute('aria-label', S.selectVideo(entry.title));
    cb.dataset.focusKey = `card:${entry.videoId}:select`;
    cb.addEventListener('change', () => {
      if (cb.checked) selectedKbIds.add(entry.videoId);
      else selectedKbIds.delete(entry.videoId);
      renderBulkBar(categories);
    });
    head.appendChild(cb);
  }

  // The header toggles details in place (no list re-render, so focus stays put).
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'lib-card-toggle';
  toggle.dataset.focusKey = `card:${entry.videoId}:toggle`;
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-controls', `kb-detail-${entry.videoId}`);

  if (settings.libraryShowThumbnails !== false) {
    const media = document.createElement('span');
    media.className = 'lib-card-media';
    const img = document.createElement('img');
    img.className = 'lib-thumb';
    img.src = `https://i.ytimg.com/vi/${encodeURIComponent(entry.videoId)}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';
    media.appendChild(img);
    if (entry.durationSec > 0) {
      const dur = document.createElement('span');
      dur.className = 'lib-thumb-dur mono';
      dur.textContent = formatTimestamp(entry.durationSec);
      media.appendChild(dur);
    }
    const pct = Math.max(0, Math.min(100, Math.round(entry.watchedPercent ?? (watchStatus === 'watched' ? 100 : 0))));
    if (pct > 0) {
      const bar = document.createElement('span');
      bar.className = 'lib-thumb-prog';
      const fill = document.createElement('span');
      fill.className = 'lib-thumb-prog-fill';
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      media.appendChild(bar);
    }
    toggle.appendChild(media);
  }

  const textCol = document.createElement('span');
  textCol.className = 'lib-card-text';
  const title = document.createElement('span');
  title.className = 'item-title';
  title.textContent = entry.title;
  const meta = document.createElement('span');
  meta.className = 'item-sub';
  const durLabel = entry.durationSec > 0 && settings.libraryShowThumbnails === false ? `${formatTimestamp(entry.durationSec)} · ` : '';
  meta.textContent = `${durLabel}${S.cardMeta(
    entry.channelName,
    entry.chapters.length,
    S.savedAgo(Date.now() - (entry.updatedAt || entry.savedAt || Date.now()))
  )}`;
  textCol.append(title, meta);
  const scope = previewRange(entry);
  if (scope) {
    const excerpt = document.createElement('span');
    excerpt.className = 'saved-caption-range';
    excerpt.textContent = 'Excerpt · ' + scope;
    textCol.append(excerpt);
  }
  toggle.appendChild(textCol);

  const menu = createMenu({
    label: S.cardMenu(entry.title),
    className: 'lib-card-menu-btn',
    focusKey: `card:${entry.videoId}:menu`,
    items: [
      {
        label: `Mark: ${S.watchStatusLabel.want}`,
        icon: 'star',
        onSelect: () => void setEntryWatchStatus(entry, 'want'),
      },
      {
        label: `Mark: ${S.watchStatusLabel.watched}`,
        icon: 'check',
        onSelect: () => void setEntryWatchStatus(entry, 'watched'),
      },
      {
        label: `Mark: ${S.watchStatusLabel.tldr_only}`,
        icon: 'list',
        onSelect: () => void setEntryWatchStatus(entry, 'tldr_only'),
      },
      {
        label: `Mark: ${S.watchStatusLabel.unwatched}`,
        icon: 'undo',
        onSelect: () => void setEntryWatchStatus(entry, 'unwatched'),
      },
      { separator: true },
      {
        label: S.exportMd,
        icon: 'download',
        onSelect: () =>
          downloadTextFile(`${sanitizeFilename(entry.title)}.md`, exportEntryToMarkdown(entry), 'text/markdown'),
      },
      { separator: true },
      {
        label: S.moveToTrash,
        icon: 'trash',
        danger: true,
        className: 'kb-trash-btn',
        title: S.moveToTrashLabel(entry.title),
        onSelect: () => void moveToTrash(entry),
      },
    ],
  });
  head.append(toggle, menu.wrap);
  card.appendChild(head);

  if (kbSearch.trim() && matchSnippet) {
    const snip = document.createElement('p');
    snip.className = 'item-sub lib-snippet';
    snip.textContent = matchSnippet.slice(0, 140);
    card.appendChild(snip);
  } else if (settings.libraryShowTldrPreview !== false && entry.tldr?.trim() && !expanded) {
    const tldrPrev = document.createElement('p');
    tldrPrev.className = 'lib-tldr-preview';
    tldrPrev.textContent = entry.tldr.trim();
    card.appendChild(tldrPrev);
  }

  const actions = document.createElement('div');
  actions.className = 'lib-card-actions';

  const leftBadges = document.createElement('div');
  leftBadges.className = 'lib-card-badges';

  const statusBtn = document.createElement('button');
  statusBtn.type = 'button';
  statusBtn.className = `chip chip-sm lib-status-btn is-${watchStatus}`;
  statusBtn.dataset.focusKey = `card:${entry.videoId}:status`;
  const statusLabel = S.watchStatusShort[watchStatus] ?? watchStatus;
  statusBtn.title = S.watchStatusTitle(S.watchStatusLabel[watchStatus] ?? watchStatus);
  statusBtn.setAttribute('aria-label', statusBtn.title);
  if (watchStatus === 'want') statusBtn.appendChild(icon('star', 11));
  else if (watchStatus === 'watched') statusBtn.appendChild(icon('check', 11));
  else if (watchStatus === 'tldr_only') statusBtn.appendChild(icon('list', 11));
  statusBtn.appendChild(document.createTextNode(statusLabel));
  statusBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void setEntryWatchStatus(entry, nextWatchStatus(watchStatus));
  });
  leftBadges.appendChild(statusBtn);

  if (entry.category?.trim()) {
    const st = getCategoryStyle(entry.category);
    const cat = document.createElement('span');
    cat.className = 'cat-badge';
    const dot = document.createElement('span');
    dot.className = 'cat-dot';
    dot.style.background = st.color;
    dot.setAttribute('aria-hidden', 'true');
    cat.append(dot, document.createTextNode(`${st.icon} ${getCategoryLeaf(entry.category)}`));
    cat.title = entry.category;
    leftBadges.appendChild(cat);
  }
  actions.appendChild(leftBadges);

  const resumeSec =
    bestTimestampSec > 0
      ? bestTimestampSec
      : entry.watchedSec && entry.watchedSec > 15 && watchStatus !== 'watched'
        ? entry.watchedSec
        : 0;
  const ts = formatTimestamp(resumeSec);
  const openBtn = button({
    label: S.openAt(ts),
    icon: 'play',
    variant: 'secondary',
    className: 'lib-open-btn',
    focusKey: `card:${entry.videoId}:open`,
    title: S.openAtTitle(ts, entry.title),
    onClick: () => void openOrSeekVideo(entry.videoId, resumeSec),
  });
  actions.appendChild(openBtn);
  card.appendChild(actions);

  let detail: HTMLElement | null = expanded ? buildCardDetail(entry, categories) : null;
  if (detail) card.appendChild(detail);
  toggle.addEventListener('click', () => {
    const open = !expandedKbIds.has(entry.videoId);
    if (open) expandedKbIds.add(entry.videoId);
    else expandedKbIds.delete(entry.videoId);
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      if (!detail) {
        detail = buildCardDetail(entry, categories);
        card.appendChild(detail);
      }
      detail.classList.remove('hidden');
    } else {
      detail?.classList.add('hidden');
    }
  });
  return card;
}

export function renderKbTab() {
  const activeEntries = getActiveEntries(kbEntries);
  const trashedEntries = getTrashedEntries(kbEntries);
  const entityCount = activeEntries.reduce((acc, e) => acc + e.entities.length, 0);
  const strippedSec = activeEntries.reduce((acc, e) => acc + (e.sponsorTimeStrippedSec || 0), 0);

  (document.getElementById('stat-videos') as HTMLElement).textContent = String(activeEntries.length);
  (document.getElementById('stat-entities') as HTMLElement).textContent = String(entityCount);
  (document.getElementById('stat-saved-time') as HTMLElement).textContent = `${Math.round(strippedSec / 60)}m`;
  const vNoun = document.getElementById('stat-videos-noun');
  if (vNoun) vNoun.textContent = activeEntries.length === 1 ? 'video' : 'videos';
  const eNoun = document.getElementById('stat-entities-noun');
  if (eNoun) eNoun.textContent = entityCount === 1 ? 'entity' : 'entities';

  renderFilterRow(activeEntries, trashedEntries.length);
  renderWatchStatusRow(activeEntries);

  const autoCatBtn = document.getElementById('kb-autocat-btn') as HTMLButtonElement | null;
  const autoCatLabel = autoCatBtn?.querySelector('.menu-label');
  if (autoCatBtn && autoCatLabel && !autoCatBtn.disabled) {
    const uncatCount = activeEntries.filter((e) => !e.category).length;
    autoCatLabel.textContent = S.autoCat(uncatCount);
  }

  const retentionDays = settings.trashRetentionDays || 30;
  const trashBanner = document.getElementById('kb-trash-banner');
  const trashInfo = document.getElementById('kb-trash-info');
  trashBanner?.classList.toggle('hidden', !kbViewingTrash);
  if (trashInfo) trashInfo.textContent = S.trashInfo(trashedEntries.length, retentionDays);
  const emptyTrashBtn = document.getElementById('kb-empty-trash-btn') as HTMLButtonElement | null;
  if (emptyTrashBtn) emptyTrashBtn.disabled = trashedEntries.length === 0;

  const list = document.getElementById('kb-list') as HTMLElement;
  const categories = libraryCategories();

  preserveFocus(list, () => {
    list.textContent = '';

    if (kbViewingTrash) {
      renderBulkBar(categories);
      const filteredTrash = searchKnowledgeBase(trashedEntries, kbSearch, 'all', 'all');
      if (filteredTrash.length === 0) {
        list.appendChild(
          emptyState(
            trashedEntries.length === 0
              ? { title: S.trashEmptyTitle, body: S.trashEmptyBody }
              : { title: S.libNoMatchTitle, body: S.libNoMatchBody }
          )
        );
        return;
      }
      for (const { entry } of filteredTrash) list.appendChild(renderTrashCard(entry, retentionDays));
      return;
    }

    const baseResults = searchKnowledgeBase(activeEntries, kbSearch, kbEntityFilter, kbCategoryFilter, kbTagFilter);
    const results =
      kbWatchFilter === 'all'
        ? baseResults
        : baseResults.filter((r) => effectiveWatchStatus(r.entry) === kbWatchFilter);
    lastVisibleKbIds = results.map((r) => r.entry.videoId);
    renderBulkBar(categories);
    if (results.length === 0) {
      if (activeEntries.length === 0) {
        list.appendChild(
          emptyState({
            title: S.libEmptyTitle,
            body: S.libEmptyBody,
            actions: [
              button({ label: S.queueOpenTabsAction, variant: 'secondary', onClick: () => openQueuePanel() }),
              button({
                label: S.importJson,
                variant: 'ghost',
                onClick: () => (document.getElementById('import-json-input') as HTMLInputElement | null)?.click(),
              }),
            ],
          })
        );
      } else {
        list.appendChild(
          emptyState({
            title: S.libNoMatchTitle,
            body: S.libNoMatchBody,
            actions: [
              button({
                label: S.clearFilters,
                variant: 'secondary',
                onClick: () => {
                  kbSearch = '';
                  kbEntityFilter = 'all';
                  kbCategoryFilter = 'all';
                  kbTagFilter = 'all';
                  kbWatchFilter = 'all';
                  const input = document.getElementById('kb-search-input') as HTMLInputElement | null;
                  if (input) input.value = '';
                  renderKbTab();
                  input?.focus();
                },
              }),
            ],
          })
        );
      }
      return;
    }

    for (const { entry, bestTimestampSec, matchSnippet } of results) {
      list.appendChild(renderEntryCard(entry, bestTimestampSec, matchSnippet, categories));
    }
  });
}

let manualStatusRequest = 0;
async function refreshGithubSyncPill() {
  const syncPill = document.getElementById('git-sync-pill');
  if (!syncPill) return;
  const request = ++manualStatusRequest;
  try {
    const res = await sendMessage<{ configured: boolean; unsyncedCount: number; lastSyncedAt: number }>({
      type: 'GITHUB_SYNC_STATUS',
    });
    if (request !== manualStatusRequest) return;
    if (!res.configured) {
      syncPill.classList.add('hidden');
      return;
    }
    syncPill.classList.remove('hidden');
    syncPill.textContent = '';
    syncPill.classList.toggle('unsynced', res.unsyncedCount > 0);
    syncPill.classList.toggle('unverified', !res.lastSyncedAt && !res.unsyncedCount);
    if (res.unsyncedCount > 0) {
      syncPill.append(icon('upload', 12), document.createTextNode(S.unsynced(res.unsyncedCount)));
      syncPill.title = S.unsyncedTitle(res.unsyncedCount);
    } else if (res.lastSyncedAt) {
      syncPill.append(icon('check', 12), document.createTextNode(S.synced));
      syncPill.title = S.syncedTitle(new Date(res.lastSyncedAt).toLocaleString());
    } else {
      syncPill.append(icon('git', 12), document.createTextNode(S.manualGitHub));
      syncPill.title = S.manualGitHubUnchecked;
    }
    syncPill.setAttribute('aria-label', syncPill.title);
  } catch {
    if (request === manualStatusRequest) syncPill.classList.add('hidden');
  }
}

let kbSpaces: Space[] = cloneDefaultSpaces();

export async function loadKb() {
  const [res, spRes] = await Promise.all([
    sendMessage<{ entries: KnowledgeEntry[] }>({ type: 'KB_LIST' }),
    sendMessage<{ spaces?: Space[] }>({ type: 'SPACES_GET' }).catch(() => ({ spaces: undefined })),
  ]);
  if (Array.isArray(spRes?.spaces) && spRes.spaces.length > 0) {
    kbSpaces = spRes.spaces;
  }
  setKbEntries(res.entries ?? []);
  setKbLoaded(true);
  renderKbTab();
  renderSetupCard();
  renderOpenTabsBar();
  void refreshGithubSyncPill();
}

/**
 * Cloud push as a persisted bulk job (#23): returns once the job is started; progress shows in the
 * Library (#bulk-jobs) and the result banner comes when it finishes. From Settings (no Library in
 * view) a short banner says where the progress is.
 */
export const runCloudPush = async (btn?: HTMLButtonElement | null) => {
  const started = await startBulkJob('cloud-sync-push');
  if (started && btn && !btn.closest('#tab-kb')) showBanner(S.jobStartedElsewhere(jobLabel('cloud-sync-push')), 'info');
};

export const runCloudPull = async (btn: HTMLButtonElement) => {
  btn.disabled = true;
  showBanner(S.cfPulling, 'info');
  try {
    const res = await sendMessage<{ saved: number; totalRemote: number }>({ type: 'CLOUD_SYNC_PULL' });
    const settingsRes = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
    setSettings(settingsRes.settings);
    renderSettingsTab();
    await loadKb();
    showBanner(S.cfPulled(res.saved, res.totalRemote), 'success');
  } catch (err) {
    showErrorBanner(err, S.cfPullFailed);
  } finally {
    btn.disabled = false;
  }
};

export const openConfiguredGithubRepo = () => {
  const formRepo = (document.getElementById('set-gh-repo') as HTMLInputElement | null)?.value.trim();
  const formBranch = (document.getElementById('set-gh-branch') as HTMLInputElement | null)?.value.trim();
  const formFolder = (document.getElementById('set-gh-folder') as HTMLInputElement | null)?.value.trim();

  const repoInput = formRepo || settings.githubRepo;
  if (!repoInput.trim()) {
    showBanner(S.gitRepoMissing, 'error');
    return;
  }
  try {
    const { owner, repo } = parseGithubRepo(repoInput);
    const branch = formBranch || settings.githubBranch || 'main';
    const folder = (formFolder || settings.githubFolder || 'knowledge-base').replace(/^\/+|\/+$/g, '');
    const url = folder
      ? `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}/${folder}`
      : `https://github.com/${owner}/${repo}`;
    void chrome.tabs.create({ url });
  } catch (err) {
    showErrorBanner(err, S.gitRepoInvalid);
  }
};

// ---- Queue panel ------------------------------------------------------------------

let queueElapsedTimer: number | null = null;

function isActiveJob(j: QueueJob): boolean {
  return j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing';
}

function formatActiveQueueText(status: QueueJob['status'], sinceMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  const suffix = sec >= 1 ? ` ${sec}s` : '';
  if (status === 'queued') return `${S.queueQueued}${suffix}`;
  if (status === 'fetching_transcript') return `${S.queueFetching}${suffix}`;
  if (status === 'analyzing') return `${S.queueAnalyzing}${suffix}`;
  return '';
}

function syncQueueElapsedTimer() {
  const hasRunning = queueJobs.some(isActiveJob);
  if (hasRunning && queueElapsedTimer === null) {
    queueElapsedTimer = window.setInterval(() => {
      document.querySelectorAll<HTMLElement>('.queue-badge[data-queue-since]').forEach((el) => {
        const st = el.dataset.queueStatus as QueueJob['status'] | undefined;
        const since = Number(el.dataset.queueSince);
        if (st && Number.isFinite(since)) el.textContent = formatActiveQueueText(st, since);
      });
    }, 1000);
  } else if (!hasRunning && queueElapsedTimer !== null) {
    window.clearInterval(queueElapsedTimer);
    queueElapsedTimer = null;
  }
}

/**
 * Scrolls a Library panel (queue, logs, digest, collections, job rows) into view below the sticky
 * tabs and Library toolbar. Opened from Organize while scrolled down the list, plain
 * scrollIntoView would park the panel's heading under that toolbar.
 */
function revealInLibrary(el: HTMLElement | null) {
  if (!el) return;
  const bar = document.querySelector<HTMLElement>('#tab-kb .lib-top');
  el.style.scrollMarginTop = bar ? `${stickyScrollMargin(bar.getBoundingClientRect().bottom)}px` : '';
  el.scrollIntoView({ block: 'nearest' });
}

function openQueuePanel() {
  queueOpen = true;
  renderQueueCard();
  revealInLibrary(document.getElementById('queue-card'));
  document.getElementById('queue-url-input')?.focus();
}

export function renderQueueCard() {
  const card = document.getElementById('queue-card');
  const badge = document.getElementById('queue-summary-badge');
  const list = document.getElementById('queue-list');
  if (!card || !badge || !list) return;

  const activeCount = queueJobs.filter(isActiveJob).length;
  // Visible while something is running or when the user opened it from Organize.
  card.classList.toggle('hidden', !queueOpen && activeCount === 0);
  badge.textContent = activeCount > 0 ? S.queueActive(activeCount) : String(queueJobs.length);

  preserveFocus(list, () => {
    list.textContent = '';
    if (queueJobs.length === 0) {
      list.appendChild(emptyState({ title: S.queueEmpty, compact: true }));
      return;
    }
    for (const job of queueJobs) {
      const name = job.title || job.videoId;
      const item = document.createElement('div');
      item.className = 'queue-item';

      const head = document.createElement('div');
      head.className = 'queue-item-head';
      const title = document.createElement('span');
      title.className = 'queue-item-title';
      title.textContent = name;
      title.title = name;

      const headActions = document.createElement('div');
      headActions.className = 'row-actions';
      if (job.status === 'fetching_transcript' || job.status === 'analyzing') {
        headActions.appendChild(
          iconButton({
            icon: 'refresh',
            label: S.queueRetryNow(name),
            focusKey: `queue:${job.videoId}:retry-now`,
            onClick: async () => {
              await sendMessage({ type: 'QUEUE_REMOVE', videoId: job.videoId });
              const res = await sendMessage<{ jobs: QueueJob[] }>({
                type: 'QUEUE_ADD',
                urlOrId: job.videoId,
                title: job.title,
                channelName: job.channelName,
              });
              setQueueJobs(res.jobs ?? []);
              renderQueueCard();
            },
          })
        );
      }
      headActions.appendChild(
        iconButton({
          icon: 'close',
          label: S.queueRemove(name),
          focusKey: `queue:${job.videoId}:remove`,
          onClick: () => {
            void sendMessage<{ jobs: QueueJob[] }>({ type: 'QUEUE_REMOVE', videoId: job.videoId }).then((res) => {
              setQueueJobs(res.jobs ?? []);
              renderQueueCard();
            });
          },
        })
      );
      head.append(title, headActions);

      const meta = document.createElement('div');
      meta.className = 'queue-item-meta';
      const since = job.updatedAt || job.addedAt || Date.now();
      const status = document.createElement('span');
      if (isActiveJob(job)) {
        status.className = 'pill pill-info queue-badge';
        status.textContent = formatActiveQueueText(job.status, since);
        status.dataset.queueStatus = job.status;
        status.dataset.queueSince = String(since);
      } else if (job.status === 'done') {
        status.className = 'pill pill-ok queue-badge';
        status.textContent = S.queueDone(job.chapterCount ?? 0, job.entityCount ?? 0);
      } else {
        status.className = 'pill pill-danger queue-badge';
        status.textContent = S.queueFailed;
      }
      if (job.error) status.title = job.error;
      meta.appendChild(status);

      if (job.status === 'error') {
        meta.appendChild(
          button({
            label: S.queueRetry,
            variant: 'ghost',
            onClick: () => {
              void sendMessage<{ jobs: QueueJob[] }>({
                type: 'QUEUE_ADD',
                urlOrId: job.videoId,
                title: job.title,
                channelName: job.channelName,
              }).then((res) => {
                setQueueJobs(res.jobs ?? []);
                renderQueueCard();
              });
            },
          })
        );
      } else if (job.status === 'done') {
        meta.appendChild(
          button({
            label: S.queueOpen,
            trailingIcon: 'external',
            variant: 'ghost',
            onClick: () => void chrome.tabs.create({ url: job.url, active: true }),
          })
        );
      } else if (job.channelName) {
        const ch = document.createElement('span');
        ch.className = 'muted-small';
        ch.textContent = job.channelName;
        meta.appendChild(ch);
      }

      item.append(head, meta);
      if (job.error) {
        const errEl = document.createElement('div');
        errEl.className = 'muted-small queue-error';
        errEl.textContent = job.error;
        item.appendChild(errEl);
      }
      list.appendChild(item);
    }
  });
  syncQueueElapsedTimer();
}

export async function loadQueue() {
  try {
    const res = await sendMessage<{ jobs?: QueueJob[] }>({ type: 'QUEUE_LIST' });
    setQueueJobs(res.jobs ?? []);
    renderQueueCard();
  } catch {
    // ignore
  }
}

// ---- Logs panel -------------------------------------------------------------------

/** Opens the Activity logs panel on the Library tab (also used from Settings, Advanced). */
export function openLogsPanel() {
  logsOpen = true;
  renderLogsDrawer();
  document.getElementById('tabbtn-kb')?.click();
  const drawer = document.getElementById('logs-drawer');
  revealInLibrary(drawer);
  document.getElementById('logs-copy-btn')?.focus();
}

export function renderLogsDrawer() {
  const drawer = document.getElementById('logs-drawer');
  const badge = document.getElementById('logs-count-badge');
  const list = document.getElementById('logs-list');
  const menuCount = document.getElementById('logs-menu-count');
  if (!badge || !list) return;

  drawer?.classList.toggle('hidden', !logsOpen);
  badge.textContent = String(activityLogs.length);
  if (menuCount) menuCount.textContent = activityLogs.length ? String(activityLogs.length) : '';
  list.textContent = '';

  if (activityLogs.length === 0) {
    list.appendChild(emptyState({ title: S.logsEmpty, compact: true }));
    return;
  }
  for (const entry of activityLogs) {
    const row = document.createElement('div');
    row.className = `log-row is-${entry.level}`;
    const timeEl = document.createElement('span');
    timeEl.className = 'log-time';
    timeEl.textContent = formatLogTimestamp(entry.ts);
    const scopeEl = document.createElement('span');
    scopeEl.className = 'log-scope';
    scopeEl.textContent = `[${entry.scope}]`;
    const msgEl = document.createElement('span');
    msgEl.className = 'log-msg';
    msgEl.textContent = entry.videoId ? `${entry.message} (${entry.videoId})` : entry.message;
    row.append(timeEl, scopeEl, msgEl);
    list.appendChild(row);
  }
}

export async function loadLogs() {
  try {
    const res = await sendMessage<{ logs?: ActivityLogEntry[] }>({ type: 'LOGS_GET' });
    setActivityLogs(res.logs ?? []);
    renderLogsDrawer();
  } catch {
    // ignore
  }
}

// ---- Weekly digest and clip collections panels (F3, F5) ------------------------------

const copyText = (text: string) => navigator.clipboard.writeText(text);
const downloadMarkdown = (filename: string, content: string) => downloadTextFile(filename, content, 'text/markdown');
const openVideoAt = (videoId: string, sec: number) => void openOrSeekVideo(videoId, sec);

function setClipCollections(next: ClipCollection[]) {
  clipCollections = next;
}

async function loadClipCollectionsCache() {
  try {
    const res = await sendMessage<{ collections?: ClipCollection[] }>({ type: 'CLIP_COLLECTIONS_GET' });
    if (Array.isArray(res.collections)) setClipCollections(res.collections);
  } catch {
    // The menus still offer "New collection…"; the cache fills on the next update.
  }
}

export function openDigestPanel() {
  const panel = document.getElementById('digest-panel');
  const mount = document.getElementById('digest-mount');
  if (!panel || !mount) return;
  digestHandle?.destroy();
  panel.classList.remove('hidden');
  digestHandle = mountDigest(mount, {
    sendMessage: (msg) => sendMessage(msg),
    download: downloadMarkdown,
    copy: copyText,
    openVideoAt,
  });
  revealInLibrary(panel);
  mount.querySelector<HTMLElement>('select')?.focus();
}

function closeDigestPanel() {
  digestHandle?.destroy();
  digestHandle = null;
  document.getElementById('digest-panel')?.classList.add('hidden');
  document.getElementById('lib-organize-btn')?.focus();
}

function ensureCollectionsView(): ClipCollectionsHandle | null {
  if (collectionsHandle) return collectionsHandle;
  const mount = document.getElementById('collections-mount');
  if (!mount) return null;
  collectionsHandle = mountClipCollections(mount, {
    sendMessage: (msg) => sendMessage(msg),
    download: downloadMarkdown,
    copy: copyText,
    confirm: confirmAction,
    openVideoAt,
    titleFor: (videoId) => kbEntries.find((e) => e.videoId === videoId)?.title,
    onCollections: setClipCollections,
  });
  return collectionsHandle;
}

export function openCollectionsPanel() {
  const panel = document.getElementById('collections-panel');
  if (!panel) return;
  const existed = Boolean(collectionsHandle);
  panel.classList.remove('hidden');
  const view = ensureCollectionsView();
  if (existed) void view?.refresh();
  revealInLibrary(panel);
  view?.focusCreate();
}

function closeCollectionsPanel() {
  document.getElementById('collections-panel')?.classList.add('hidden');
  document.getElementById('lib-organize-btn')?.focus();
}

async function addClipToCollection(c: ClipCollection, clip: ClipItemInput): Promise<boolean> {
  try {
    const res = await sendMessage<{ collections?: ClipCollection[] }>({
      type: 'CLIP_COLLECTION_ITEM_ADD',
      collectionId: c.id,
      expected: await reviewedClipVersion(c),
      item: clip,
    });
    if (Array.isArray(res.collections)) {
      setClipCollections(res.collections);
      collectionsHandle?.update(res.collections);
    }
    showBanner(S.addedToCollection(c.name), 'success');
    return true;
  } catch (err) {
    showErrorBanner(err, S.addToCollectionFailed);
    return false;
  }
}

/** Inline "name + Create and add" form under a takeaway, opened from its "New collection…" item. */
function openNewCollectionForm(row: HTMLElement, clip: ClipItemInput, trigger: HTMLElement, key: string) {
  const next = row.nextElementSibling;
  if (next?.classList.contains('takeaway-new-collection')) {
    next.querySelector<HTMLInputElement>('input')?.focus();
    return;
  }
  const form = document.createElement('form');
  form.className = 'inline-add takeaway-new-collection';
  const inputId = `kb-new-collection-${key}`;
  const label = document.createElement('label');
  label.className = 'sr-only';
  label.htmlFor = inputId;
  label.textContent = S.collectionNameField;
  const input = document.createElement('input');
  input.type = 'text';
  input.id = inputId;
  input.className = 'input input-sm';
  input.maxLength = 80;
  input.placeholder = S.collectionNewPlaceholder;
  const close = () => {
    form.remove();
    trigger.focus();
  };
  const createBtn = button({ label: S.addToCollectionCreate, variant: 'primary' });
  createBtn.type = 'submit';
  const cancelBtn = button({ label: S.cancel, variant: 'ghost', onClick: close });
  form.append(label, input, createBtn, cancelBtn);
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) {
      input.focus();
      return;
    }
    createBtn.disabled = true;
    try {
      const res = await sendMessage<{ collection?: ClipCollection; collections?: ClipCollection[] }>({
        type: 'CLIP_COLLECTION_SAVE',
        name,
      });
      if (Array.isArray(res.collections)) setClipCollections(res.collections);
      if (!res.collection) throw new Error(S.somethingWrong);
      if (await addClipToCollection(res.collection, clip)) close();
      else createBtn.disabled = false;
    } catch (err) {
      showErrorBanner(err, S.addToCollectionFailed);
      createBtn.disabled = false;
      input.focus();
    }
  });
  row.after(form);
  input.focus();
}

function bindLibraryFeaturePanels() {
  document.getElementById('digest-open-btn')?.addEventListener('click', () => openDigestPanel());
  document.getElementById('digest-close-btn')?.addEventListener('click', () => closeDigestPanel());
  document.getElementById('collections-open-btn')?.addEventListener('click', () => openCollectionsPanel());
  document.getElementById('collections-close-btn')?.addEventListener('click', () => closeCollectionsPanel());
  // Esc inside a panel closes it (a menu or dialog inside handles its own Esc first).
  const escCloses = (id: string, close: () => void) =>
    document.getElementById(id)?.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      close();
    });
  escCloses('digest-panel', closeDigestPanel);
  escCloses('collections-panel', closeCollectionsPanel);

  // Account merges write local storage directly. Refresh all open views without starting another sync.
  chrome.storage?.onChanged?.addListener((changes, area) => {
    const change = changes[CLIP_COLLECTIONS_STORAGE_KEY];
    if (area !== 'local' || !change) return;
    const next = sanitizeClipCollections(change.newValue).collections;
    setClipCollections(next);
    collectionsHandle?.update(next);
  });
  let clipTimer: ReturnType<typeof setTimeout>;
  // Only edits committed by the local worker need a sync. Batch quick reorder taps.
  // Persisted bulk jobs report every change as JOB_UPDATED.
  chrome.runtime?.onMessage?.addListener((msg: unknown) => {
    const m = msg as { type?: unknown; collections?: unknown; job?: unknown } | null;
    if (m?.type === 'CLIP_COLLECTIONS_UPDATED' && Array.isArray(m.collections)) {
      clearTimeout(clipTimer);
      clipTimer = setTimeout(() => void refreshAccountClips(), 750);
    } else if (m?.type === 'JOB_UPDATED' && m.job && typeof m.job === 'object') {
      if (upsertJob(m.job as JobView)) renderBulkJobs();
    }
  });
  void loadClipCollectionsCache();
  void loadBulkJobs();
  // Library opened: pick up the current progress of anything still running.
  document.getElementById('tabbtn-kb')?.addEventListener('click', () => void loadBulkJobs());
}

// ---- Persisted bulk jobs (#23) -----------------------------------------------------

/** Every job the worker reported, by id. */
const bulkJobs = new Map<string, JobView>();
/**
 * Jobs with a row: seen queued/running in this panel, revealed by a refused JOB_START, or finished
 * recently and not dismissed when the panel opened.
 */
const shownJobIds = new Set<string>();
/** Finished jobs whose banner was already shown. */
const announcedJobIds = new Set<string>();

/** chrome.runtime.sendMessage without messaging.sendMessage's reject-on-error (JOB_START's refusal carries `job`). */
function sendRaw<T>(msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(res as T);
    });
  });
}

function onJobFinished(job: JobView) {
  if (announcedJobIds.has(job.id)) return;
  announcedJobIds.add(job.id);
  if (job.kind === 'kb-auto-tag-all' || job.kind === 'kb-auto-categorize-all') {
    if (job.kind === 'kb-auto-tag-all' && job.state === 'done') kbTagFilter = 'all';
    void loadKb().catch(() => {});
  }
  if (job.state === 'done') showBanner(jobDoneBanner(job), job.failedCount > 0 ? 'info' : 'success');
  else if (job.state === 'failed') showErrorBanner(new Error(job.error || S.somethingWrong), S.jobFailedBanner(jobLabel(job.kind)));
}

/** Stores one job; returns true when its row needs drawing. */
function upsertJob(job: JobView, reveal = false): boolean {
  if (!job || typeof job.id !== 'string') return false;
  const prev = bulkJobs.get(job.id);
  bulkJobs.set(job.id, job);
  if (reveal || !isJobFinished(job.state)) shownJobIds.add(job.id);
  if (!shownJobIds.has(job.id)) return false;
  if (isJobFinished(job.state)) cancellingJobIds.delete(job.id);
  if (isJobFinished(job.state) && (!prev || !isJobFinished(prev.state))) onJobFinished(job);
  return true;
}

/** Row element and the job snapshot it was drawn from, so unchanged rows (and open disclosures) stay. */
const jobRowEls = new Map<string, { el: HTMLElement; job: JobView }>();

function renderBulkJobs() {
  const box = document.getElementById('bulk-jobs');
  if (!box) return;
  const jobs = orderJobs([...shownJobIds].map((id) => bulkJobs.get(id)).filter((j): j is JobView => Boolean(j)));
  const keep = new Set(jobs.map((j) => j.id));
  for (const [id, r] of jobRowEls) {
    if (!keep.has(id)) {
      r.el.remove();
      jobRowEls.delete(id);
    }
  }
  jobs.forEach((job, i) => {
    let entry = jobRowEls.get(job.id);
    if (!entry || entry.job !== job) {
      const el = renderJobRow(job, {
        onCancel: (j) => void cancelBulkJob(j.id),
        isCancelling: (id) => cancellingJobIds.has(id),
        onDismiss: (j) => {
          shownJobIds.delete(j.id);
          renderBulkJobs();
          document.getElementById('lib-organize-btn')?.focus();
          void rememberDismissedJob(j.id);
        },
      });
      const old = entry?.el;
      if (old) {
        // Keep focus on the same control of a redrawn row (e.g. Cancel while progress ticks).
        const hadFocus = old.contains(document.activeElement);
        const key = hadFocus ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
        old.replaceWith(el);
        if (hadFocus) {
          // Same control if it still exists; else (Cancel on a now finished row) the Dismiss button.
          const target =
            (key ? el.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null) ??
            el.querySelector<HTMLElement>('[data-focus-key$=":dismiss"]');
          target?.focus({ preventScroll: true });
        }
      }
      entry = { el, job };
      jobRowEls.set(job.id, entry);
    }
    if (box.children[i] !== entry.el) box.insertBefore(entry.el, box.children[i] ?? null);
  });
  box.classList.toggle('hidden', jobs.length === 0);
}

/** Jobs whose Cancel was pressed and that have not finished yet. */
const cancellingJobIds = new Set<string>();

async function cancelBulkJob(jobId: string) {
  cancellingJobIds.add(jobId);
  try {
    await sendMessage({ type: 'CANCEL_JOB', jobId });
  } catch (err) {
    cancellingJobIds.delete(jobId);
    // Redraw the row so its Cancel button is usable again.
    jobRowEls.delete(jobId);
    document.querySelector(`#bulk-jobs [data-job-id="${CSS.escape(jobId)}"]`)?.remove();
    renderBulkJobs();
    showErrorBanner(err, S.jobCancelFailed);
  }
}

async function readDismissedJobIds(): Promise<Set<string>> {
  try {
    const stored = (await chrome.storage.local.get(DISMISSED_JOBS_KEY))[DISMISSED_JOBS_KEY];
    return new Set(Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** A dismissed row stays dismissed when the panel opens again. */
async function rememberDismissedJob(jobId: string) {
  try {
    const stored = (await chrome.storage.local.get(DISMISSED_JOBS_KEY))[DISMISSED_JOBS_KEY];
    await chrome.storage.local.set({ [DISMISSED_JOBS_KEY]: withDismissedJob(stored, jobId) });
  } catch {
    // Only costs the row coming back on the next open.
  }
}

/**
 * JOBS_GET: a job still running when the panel (re)opens reappears with its current progress, and
 * one that finished recently (e.g. while the panel was closed) shows how it ended until dismissed.
 */
export async function loadBulkJobs() {
  try {
    const res = await sendMessage<{ jobs?: JobView[] }>({ type: 'JOBS_GET' });
    const jobs = res.jobs ?? [];
    const dismissed = await readDismissedJobIds();
    const reveal = new Set(finishedJobsToShow(jobs, dismissed, Date.now()).map((j) => j.id));
    for (const job of jobs) {
      // Already finished before this panel saw it run: show the row, but no "finished" banner.
      if (!bulkJobs.has(job.id) && isJobFinished(job.state)) announcedJobIds.add(job.id);
      upsertJob(job, reveal.has(job.id) && !shownJobIds.has(job.id) && !bulkJobs.has(job.id));
    }
    renderBulkJobs();
  } catch {
    // Older worker or not ready yet; JOB_UPDATED broadcasts still fill the rows.
  }
}

/**
 * Starts a persisted bulk job and returns at once (the row shows progress; the banner comes when
 * it finishes). When one of that kind already runs, its row is revealed instead. Returns whether
 * a new job started.
 */
export async function startBulkJob(kind: JobKind, params?: { onlyUncategorized?: boolean }): Promise<boolean> {
  const label = jobLabel(kind);
  try {
    const res = await sendRaw<{ ok?: boolean; jobId?: string; job?: JobView; error?: string } | undefined>({
      type: 'JOB_START',
      kind,
      ...(params ? { params } : {}),
    });
    if (res?.job) upsertJob(res.job, true);
    renderBulkJobs();
    if (res?.ok) {
      revealInLibrary(document.getElementById('bulk-jobs'));
      return true;
    }
    if (res?.job) {
      showBanner(S.jobAlreadyRunning(label), 'info');
      return false;
    }
    throw new Error(res?.error || S.jobStartFailed);
  } catch (err) {
    showErrorBanner(err, S.jobStartFailed);
    return false;
  }
}

// ---- Events ----------------------------------------------------------------------

async function askLibrary(btn: HTMLButtonElement) {
  const q = (document.getElementById('kb-search-input') as HTMLInputElement).value.trim();
  if (!q) {
    showBanner(S.askEmpty, 'error');
    document.getElementById('kb-search-input')?.focus();
    return;
  }
  btn.disabled = true;
  const ansBox = document.getElementById('kb-answer-box') as HTMLElement;
  ansBox.classList.remove('hidden', 'is-error');
  ansBox.removeAttribute('title');
  ansBox.textContent = settings.ragEnabled ? S.askSearchingIndex : S.askSearchingLocal;
  try {
    const res = await sendMessage<{ answer: string; entries?: KnowledgeEntry[]; ragUsed?: boolean }>({
      type: 'ASK_KB_API',
      question: q,
      categoryFilter: kbCategoryFilter,
      tagFilter: kbTagFilter,
      entityTypeFilter: kbEntityFilter,
    });
    renderKbAnswer(ansBox, res.answer, res.entries ?? []);
    if (res.ragUsed) showBanner(S.askIndexUsed, 'success');
  } catch (err) {
    const fe = friendlyError(err, { labels: aiProviderLabels(), fallback: S.askFailed });
    ansBox.textContent = '';
    answerHeader(ansBox);
    const msg = document.createElement('p');
    msg.className = 'answer-text';
    msg.textContent = fe.message;
    ansBox.appendChild(msg);
    ansBox.classList.add('is-error');
    if (fe.raw && fe.raw !== fe.message) ansBox.title = fe.raw;
    if (fe.action) {
      const handler = friendlyActionHandler(fe.action, () => btn.click());
      if (handler) {
        ansBox.appendChild(
          button({ label: FRIENDLY_ACTION_LABELS[fe.action], variant: 'secondary', className: 'answer-action', onClick: handler })
        );
      }
    }
  } finally {
    btn.disabled = false;
  }
}

export function bindLibraryEvents() {
  bindMeaningSearch();
  window.addEventListener('resize', () => {
    const wrap = document.getElementById('kb-category-chips');
    if (wrap) fitFilterChips(wrap);
  });
  // Static menus
  const pairs: Array<[string, string]> = [
    ['lib-sync-btn', 'lib-sync-menu'],
    ['lib-organize-btn', 'lib-organize-menu'],
  ];
  for (const [b, m] of pairs) {
    const trigger = document.getElementById(b) as HTMLButtonElement | null;
    const menu = document.getElementById(m);
    if (trigger && menu) bindMenu(trigger, menu);
  }
  const filterBtn = document.getElementById('kb-filter-btn') as HTMLButtonElement | null;
  const filterMenu = document.getElementById('kb-filter-menu');
  if (filterBtn && filterMenu) {
    bindMenu(filterBtn, filterMenu, { onOpen: () => renderMenuItems(filterMenu, filterMenuEntries()) });
  }

  document.getElementById('kb-autotag-btn')?.addEventListener('click', async () => {
    const activeEntries = getActiveEntries(kbEntries);
    if (activeEntries.length === 0) return;
    const ok = await confirmAction({
      title: S.autoTagTitle,
      message: S.autoTagBody(activeEntries.length),
      confirmLabel: S.autoTagConfirm,
      danger: false,
    });
    if (!ok) return;
    // Runs as a persisted job: progress and Cancel in #bulk-jobs; the Library reloads when done.
    await startBulkJob('kb-auto-tag-all');
  });

  document.getElementById('kb-autocat-btn')?.addEventListener('click', async () => {
    const activeEntries = getActiveEntries(kbEntries);
    const uncatCount = activeEntries.filter((x) => !x.category).length;
    const onlyUncategorized = uncatCount > 0;
    if (
      !onlyUncategorized &&
      !(await confirmAction({
        title: S.autoCatAllTitle,
        message: S.autoCatAllBody(activeEntries.length),
        confirmLabel: S.autoCatAllConfirm,
        danger: false,
      }))
    ) {
      return;
    }
    // Runs as a persisted job: progress and Cancel in #bulk-jobs; the Library reloads when done.
    await startBulkJob('kb-auto-categorize-all', { onlyUncategorized });
  });

  document.getElementById('kb-new-category-btn')?.addEventListener('click', () => openCategoryCreator());

  document.getElementById('kb-search-input')?.addEventListener('input', (e) => {
    kbSearch = (e.target as HTMLInputElement).value;
    renderKbTab();
  });
  document.getElementById('kb-search-input')?.addEventListener('keydown', (e) => {
    // Ctrl/Cmd+Enter asks; plain Enter keeps filtering as you type.
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      (document.getElementById('ask-kb-api-btn') as HTMLButtonElement | null)?.click();
    }
  });

  document.getElementById('ask-kb-api-btn')?.addEventListener('click', (e) => {
    void askLibrary(e.currentTarget as HTMLButtonElement);
  });

  document.querySelectorAll<HTMLElement>('[data-ask-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!webTabSignal()) return;
      const q = (document.getElementById('kb-search-input') as HTMLInputElement).value.trim();
      if (!q) {
        showBanner(S.askEmpty, 'error');
        document.getElementById('kb-search-input')?.focus();
        return;
      }
      void sendToWebTab({
        type: 'START_SUBSCRIPTION_BRIDGE',
        provider: btn.dataset.askSub as SubscriptionProvider,
        kind: 'ask_kb',
        question: q,
        categoryFilter: kbCategoryFilter,
        tagFilter: kbTagFilter,
        entityTypeFilter: kbEntityFilter,
      });
    });
  });

  document.getElementById('git-push-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    showBanner(S.gitPushing, 'info');
    try {
      const res = await sendMessage<{
        pushedFiles: number;
        skippedFiles: number;
        deltaSkippedVideos?: number;
        videoCount: number;
      }>({ type: 'GITHUB_PUSH_ALL' });
      showBanner(S.gitPushed(res.videoCount, res.pushedFiles, res.deltaSkippedVideos ?? 0), 'success');
      void refreshGithubSyncPill();
    } catch (err) {
      showErrorBanner(err, S.gitPushFailed);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('git-sync-pill')?.addEventListener('click', () => {
    (document.getElementById('git-push-btn') as HTMLButtonElement | null)?.click();
  });

  document.getElementById('cf-sync-push-btn')?.addEventListener('click', () => {
    void runCloudPush(document.getElementById('lib-sync-btn') as HTMLButtonElement);
  });
  document.getElementById('cf-sync-pull-btn')?.addEventListener('click', (e) => {
    void runCloudPull(e.currentTarget as HTMLButtonElement);
  });

  document.getElementById('git-fetch-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    showBanner(S.gitFetching, 'info');
    try {
      const res = await sendMessage<{ fetchedCount: number; totalRemote: number }>({ type: 'GITHUB_FETCH_ALL' });
      const settingsRes = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
      setSettings(settingsRes.settings);
      renderSettingsTab();
      await loadKb();
      showBanner(S.gitFetched(res.fetchedCount, res.totalRemote), 'success');
    } catch (err) {
      showErrorBanner(err, S.gitFetchFailed);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('git-open-btn')?.addEventListener('click', openConfiguredGithubRepo);

  document.getElementById('export-all-md-btn')?.addEventListener('click', () => {
    const active = getActiveEntries(kbEntries);
    if (active.length === 0) return;
    downloadTextFile('chaptermind-library.md', exportAllToMarkdown(active), 'text/markdown');
  });
  document.getElementById('export-all-json-btn')?.addEventListener('click', () => {
    const active = getActiveEntries(kbEntries);
    if (active.length === 0) return;
    downloadTextFile('chaptermind-library.json', JSON.stringify(active, null, 2), 'application/json');
  });
  document.getElementById('import-json-btn')?.addEventListener('click', () => {
    (document.getElementById('import-json-input') as HTMLInputElement | null)?.click();
  });

  document.getElementById('kb-trash-tab-btn')?.addEventListener('click', () => {
    kbViewingTrash = !kbViewingTrash;
    renderKbTab();
  });

  document.getElementById('kb-empty-trash-btn')?.addEventListener('click', async () => {
    const count = getTrashedEntries(kbEntries).length;
    if (count === 0) {
      showBanner(S.emptyTrashAlready, 'info');
      return;
    }
    // U-3: confirm with a count before deleting everything in Trash.
    const ok = await confirmAction({
      title: S.emptyTrashTitle,
      message: S.emptyTrashBody(count),
      confirmLabel: S.emptyTrashConfirm(count),
    });
    if (!ok) return;
    try {
      const res = await sendMessage<{ ok: boolean; deletedCount: number }>({ type: 'KB_EMPTY_TRASH' });
      refreshAfterLibraryChange();
      showBanner(S.emptiedTrash(res.deletedCount), 'info');
    } catch (error) {
      showErrorBanner(error, 'Could not empty every local copy. Review Trash and try again.');
    }
    await loadKb();
  });

  document.getElementById('import-json-input')?.addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as KnowledgeEntry[];
      if (!Array.isArray(parsed)) throw new Error(S.jsonExpected);
      await sendMessage({ type: 'KB_IMPORT_BULK', entries: parsed });
      await loadKb();
      showBanner(S.jsonImported(parsed.length), 'success');
    } catch (err) {
      showErrorBanner(err, S.jsonImportFailed);
    } finally {
      input.value = '';
    }
  });

  // Select several
  document.getElementById('kb-bulk-toggle-btn')?.addEventListener('click', () => {
    kbBulkMode = !kbBulkMode;
    if (!kbBulkMode) selectedKbIds.clear();
    renderKbTab();
    if (kbBulkMode) document.getElementById('kb-bulk-all-btn')?.focus();
  });
  document.getElementById('kb-bulk-cancel-btn')?.addEventListener('click', () => {
    kbBulkMode = false;
    selectedKbIds.clear();
    renderKbTab();
    document.getElementById('lib-organize-btn')?.focus();
  });
  document.getElementById('kb-bulk-all-btn')?.addEventListener('click', () => {
    const allSelected = lastVisibleKbIds.length > 0 && lastVisibleKbIds.every((id) => selectedKbIds.has(id));
    if (allSelected) lastVisibleKbIds.forEach((id) => selectedKbIds.delete(id));
    else lastVisibleKbIds.forEach((id) => selectedKbIds.add(id));
    renderKbTab();
  });
  document.getElementById('kb-bulk-apply-btn')?.addEventListener('click', async () => {
    if (selectedKbIds.size === 0) {
      showBanner(S.selectOneFirst, 'error');
      return;
    }
    const sel = document.getElementById('kb-bulk-cat-select') as HTMLSelectElement | null;
    const cat = sel?.value ?? '';
    const ids = Array.from(selectedKbIds);
    const res = await sendMessage<{ updatedCount: number }>({ type: 'KB_BULK_SET_CATEGORY', videoIds: ids, category: cat });
    if (res.updatedCount) refreshAfterLibraryChange();
    selectedKbIds.clear();
    kbBulkMode = false;
    await loadKb();
    showBanner(S.bulkDone(res.updatedCount, cat || S.uncategorized), 'success');
  });

  // Queue panel
  document.getElementById('queue-open-btn')?.addEventListener('click', () => openQueuePanel());
  document.getElementById('queue-close-btn')?.addEventListener('click', () => {
    queueOpen = false;
    renderQueueCard();
    document.getElementById('lib-organize-btn')?.focus();
  });
  document.getElementById('queue-clear-done-btn')?.addEventListener('click', () => {
    void sendMessage<{ jobs: QueueJob[] }>({ type: 'QUEUE_CLEAR_DONE' }).then((res) => {
      setQueueJobs(res.jobs ?? []);
      renderQueueCard();
    });
  });
  document.getElementById('queue-add-btn')?.addEventListener('click', async () => {
    const input = document.getElementById('queue-url-input') as HTMLInputElement | null;
    const raw = input?.value.trim() ?? '';
    if (!raw) return;
    const ids = extractAllYouTubeVideoIds(raw);
    if (ids.length === 0) {
      showBanner(S.queueBadUrl, 'error');
      return;
    }
    if (ids.length === 1) {
      const res = await sendMessage<{ ok: boolean; jobs: QueueJob[] }>({ type: 'QUEUE_ADD', urlOrId: ids[0]! });
      if (!res.ok) {
        showBanner(S.queueBadUrl, 'error');
        return;
      }
      setQueueJobs(res.jobs ?? []);
      showBanner(S.queueAddedOne, 'success');
    } else {
      const res = await sendMessage<{ ok: boolean; addedCount: number; jobs: QueueJob[] }>({
        type: 'QUEUE_ADD_BATCH',
        items: ids.map((id) => ({ urlOrId: id })),
      });
      setQueueJobs(res.jobs ?? []);
      showBanner(S.queueAddedMany(res.addedCount), 'success');
    }
    if (input) input.value = '';
    renderQueueCard();
    renderOpenTabsBar();
  });
  document.getElementById('queue-url-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('queue-add-btn')?.click();
    }
  });

  // Weekly digest and clip collections panels
  bindLibraryFeaturePanels();

  // Open Library in a wide browser tab
  document.getElementById('lib-open-wide-btn')?.addEventListener('click', () => {
    const url = chrome.runtime.getURL('sidepanel.html?tab=kb');
    if (chrome.tabs?.create) {
      void chrome.tabs.create({ url });
    } else {
      window.open(url, '_blank', 'noopener');
    }
  });

  // Logs panel
  document.getElementById('logs-open-btn')?.addEventListener('click', () => openLogsPanel());
  document.getElementById('logs-close-btn')?.addEventListener('click', () => {
    logsOpen = false;
    renderLogsDrawer();
    document.getElementById('lib-organize-btn')?.focus();
  });
  document.getElementById('logs-copy-btn')?.addEventListener('click', async () => {
    if (activityLogs.length === 0) {
      showBanner(S.logsNone, 'info');
      return;
    }
    await navigator.clipboard.writeText(formatActivityLogsText(activityLogs));
    showBanner(S.logsCopied(activityLogs.length), 'success');
  });
  document.getElementById('logs-clear-btn')?.addEventListener('click', async () => {
    if (activityLogs.length === 0) return;
    // U-3: confirm before discarding the activity history.
    const n = activityLogs.length;
    const ok = await confirmAction({
      title: S.logsClearTitle,
      message: S.logsClearBody(n),
      confirmLabel: S.logsClearConfirm,
    });
    if (!ok) return;
    await sendMessage({ type: 'LOGS_CLEAR' });
    setActivityLogs([]);
    renderLogsDrawer();
  });
}
