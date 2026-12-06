/** Library tab: Knowledge Base list, filters, Ask, sync buttons, headless queue and logs. */
import type { ExtensionSettings, KnowledgeEntry, SubscriptionProvider } from '../../shared/types';
import { formatTimestamp, parseTimestamp } from '../../shared/chapters';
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
  kbLoaded,
  queueJobs,
  activityLogs,
  setKbEntries,
  setKbLoaded,
  setSettings,
  setQueueJobs,
  setActivityLogs,
} from '../store';
import { sendMessage, openOrSeekVideo } from '../messaging';
import { downloadTextFile, sanitizeFilename } from '../dom-utils';
import {
  type BannerAction,
  showBanner,
  showErrorBanner,
  friendlyActionHandler,
} from '../components/banner';
import { confirmAction } from '../components/confirm-dialog';
import { JOB_WAIT_MS, runLongJob } from '../components/job-row';
import { makeActivatable } from '../components/glyph-buttons';
import { renderSetupCard } from '../components/setup-card';
import { renderOpenTabsBar, saveInterestUpdate } from './now';
import { renderSettingsTab, aiProviderLabels } from './settings';

let expandedKbIds = new Set<string>();
let kbSearch = '';
let kbEntityFilter = 'all';
let kbCategoryFilter = 'all';
let kbTagFilter = 'all';
let kbViewingTrash = false;
let addingCategoryInline = false;
let kbBulkMode = false;
const selectedKbIds = new Set<string>();
let lastVisibleKbIds: string[] = [];

const CATEGORY_ICON_CHOICES = ['📁', '🤖', '⚡', '💼', '📚', '🌿', '🔥', '🧪'];
const CATEGORY_COLOR_CHOICES = ['#10b981', '#38bdf8', '#a78bfa', '#f59e0b', '#f43f5e', '#ec4899'];

function getCategoryStyle(cat: string): { icon: string; color: string } {
  const norm = normalizeCategoryPath(cat);
  const direct = settings.kbCategoryMeta?.[norm];
  if (direct?.icon || direct?.color) {
    return { icon: direct.icon || '📁', color: direct.color || '#38bdf8' };
  }
  const parent = norm.split(' / ')[0] ?? '';
  const parentMeta = parent ? settings.kbCategoryMeta?.[parent] : undefined;
  return {
    icon: parentMeta?.icon || '📁',
    color: parentMeta?.color || '#38bdf8',
  };
}

function findCitedVideo(
  rawTitle: string,
  candidates: KnowledgeEntry[]
): KnowledgeEntry | undefined {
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

export function renderKbAnswer(ansBox: HTMLElement, answerText: string, matchedEntries: KnowledgeEntry[] = []) {
  ansBox.classList.remove('hidden');
  ansBox.textContent = '';

  const textWrap = document.createElement('div');
  textWrap.className = 'answer-text';

  // Turn [Video Title @ MM:SS] or [Video Title @ H:MM:SS] into clickable jump pills
  const citeRe = /\[([^\]]+?)\s*@\s*(\d{1,2}:\d{2}(?::\d{2})?)\]/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = citeRe.exec(answerText)) !== null) {
    if (m.index > lastIdx) {
      textWrap.appendChild(document.createTextNode(answerText.slice(lastIdx, m.index)));
    }
    const citedTitle = m[1]!.trim();
    const tsStr = m[2]!;
    const sec = parseTimestamp(tsStr) ?? 0;
    const target = findCitedVideo(citedTitle, matchedEntries);

    if (target) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cite-pill';
      btn.textContent = `▶ ${citedTitle.slice(0, 34)}${citedTitle.length > 34 ? '…' : ''} @ ${tsStr}`;
      btn.title = `Jump to ${target.title} @ ${tsStr}`;
      btn.addEventListener('click', () => {
        void openOrSeekVideo(target.videoId, sec);
      });
      textWrap.appendChild(btn);
    } else {
      textWrap.appendChild(document.createTextNode(m[0]));
    }
    lastIdx = citeRe.lastIndex;
  }
  if (lastIdx < answerText.length) {
    textWrap.appendChild(document.createTextNode(answerText.slice(lastIdx)));
  }
  ansBox.appendChild(textWrap);
}

function renderCategoryChips() {
  const wrap = document.getElementById('kb-category-chips');
  if (!wrap) return;
  wrap.innerHTML = '';

  const categories = settings.kbCategories?.length
    ? settings.kbCategories
    : ['Work', 'AI & Tech', 'AI & Tech / Coding Agents', 'Learning', 'Personal'];

  const makeChip = (label: string, value: string, opts?: { color?: string; icon?: string; isSub?: boolean; title?: string }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip${opts?.isSub ? ' chip-subcat' : ''}${!kbViewingTrash && kbCategoryFilter === value ? ' active' : ''}`;
    if (opts?.title) btn.title = opts.title;
    if (opts?.color) {
      const dot = document.createElement('span');
      dot.className = 'cat-dot';
      dot.style.background = opts.color;
      btn.appendChild(dot);
    }
    btn.appendChild(document.createTextNode(opts?.icon ? `${opts.icon} ${label}` : label));
    btn.addEventListener('click', () => {
      kbViewingTrash = false;
      kbCategoryFilter = value;
      renderKbTab();
    });
    return btn;
  };

  wrap.appendChild(makeChip('All', 'all'));
  for (const cat of categories) {
    const style = getCategoryStyle(cat);
    const depth = getCategoryDepth(cat);
    const displayLabel = depth > 0 ? `↳ ${getCategoryLeaf(cat)}` : cat;
    wrap.appendChild(
      makeChip(displayLabel, cat, {
        color: style.color,
        icon: style.icon,
        isSub: depth > 0,
        title: depth > 0 ? `${cat} (nested subcategory)` : `${cat} (includes subcategories)`,
      })
    );
  }
  wrap.appendChild(makeChip('Uncategorized', 'uncategorized'));

  if (addingCategoryInline) {
    const creator = document.createElement('div');
    creator.className = 'cat-creator';

    let pickedIcon = CATEGORY_ICON_CHOICES[0]!;
    let pickedColor = CATEGORY_COLOR_CHOICES[0]!;

    const nameRow = document.createElement('div');
    nameRow.className = 'inline-add';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input input-sm';
    input.placeholder = 'Name or Parent / Sub (e.g. Work / AI)';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-primary btn-xs';
    saveBtn.textContent = 'Add';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-xs';
    cancelBtn.textContent = '✕';
    cancelBtn.title = 'Cancel new category';
    cancelBtn.setAttribute('aria-label', 'Cancel new category');
    nameRow.append(input, saveBtn, cancelBtn);

    const iconRow = document.createElement('div');
    iconRow.className = 'cat-creator-row';
    const iconBtns: HTMLButtonElement[] = [];
    for (const ico of CATEGORY_ICON_CHOICES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `icon-pick-btn${ico === pickedIcon ? ' active' : ''}`;
      b.textContent = ico;
      b.setAttribute('aria-label', `Category icon ${ico}`);
      b.addEventListener('click', () => {
        pickedIcon = ico;
        iconBtns.forEach((x) => x.classList.toggle('active', x === b));
      });
      iconBtns.push(b);
      iconRow.appendChild(b);
    }

    const colorRow = document.createElement('div');
    colorRow.className = 'cat-creator-row';
    const colorBtns: HTMLButtonElement[] = [];
    for (const col of CATEGORY_COLOR_CHOICES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `swatch-btn${col === pickedColor ? ' active' : ''}`;
      b.style.background = col;
      b.title = col;
      b.setAttribute('aria-label', `Category colour ${col}`);
      b.addEventListener('click', () => {
        pickedColor = col;
        colorBtns.forEach((x) => x.classList.toggle('active', x === b));
      });
      colorBtns.push(b);
      colorRow.appendChild(b);
    }

    const commit = () => {
      const val = normalizeCategoryPath(input.value);
      addingCategoryInline = false;
      if (val) {
        const nextCats = addUniqueTopic(categories, val);
        const nextMeta = {
          ...(settings.kbCategoryMeta ?? {}),
          [val]: { icon: pickedIcon, color: pickedColor },
        };
        kbCategoryFilter = val;
        kbViewingTrash = false;
        void saveInterestUpdate({ kbCategories: nextCats, kbCategoryMeta: nextMeta }).then(() => {
          renderKbTab();
        });
      } else {
        renderKbTab();
      }
    };

    saveBtn.addEventListener('click', commit);
    cancelBtn.addEventListener('click', () => {
      addingCategoryInline = false;
      renderKbTab();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        addingCategoryInline = false;
        renderKbTab();
      }
    });

    creator.append(nameRow, iconRow, colorRow);
    wrap.appendChild(creator);
    window.setTimeout(() => input.focus(), 0);
  } else {
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'chip';
    addBtn.textContent = '+';
    addBtn.title = 'Add category or nested subcategory (e.g. AI & Tech / Agents)';
    addBtn.setAttribute('aria-label', 'Add category');
    addBtn.addEventListener('click', () => {
      addingCategoryInline = true;
      renderKbTab();
    });
    wrap.appendChild(addBtn);
  }
}

function renderTagFilterBar(activeEntries: KnowledgeEntry[]) {
  const bar = document.getElementById('kb-tag-chips');
  if (!bar) return;
  bar.textContent = '';
  const counts = collectTagCounts(activeEntries).slice(0, 14);
  if (counts.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  if (kbTagFilter !== 'all') {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'kb-tag-filter-chip active';
    clear.textContent = `#${kbTagFilter} ×`;
    clear.title = 'Clear tag filter';
    clear.addEventListener('click', () => {
      kbTagFilter = 'all';
      renderKbTab();
    });
    bar.appendChild(clear);
  }
  for (const { tag, count } of counts) {
    if (tag === kbTagFilter) continue;
    // Two sibling buttons in one pill: filter, and remove-everywhere (keyboard reachable).
    const group = document.createElement('span');
    group.className = 'kb-tag-filter-group';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'kb-tag-filter-chip';
    btn.textContent = `#${tag} (${count})`;
    btn.title = `Show videos tagged #${tag}`;
    btn.addEventListener('click', () => {
      kbViewingTrash = false;
      kbTagFilter = tag;
      renderKbTab();
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'kb-tag-del-btn';
    del.textContent = '×';
    const delLabel = `Remove #${tag} from all ${count} video${count === 1 ? '' : 's'} in Library`;
    del.title = delLabel;
    del.setAttribute('aria-label', delLabel);
    del.addEventListener('click', async () => {
      if (
        count > 1 &&
        !(await confirmAction({
          title: `Remove #${tag}?`,
          message: `The tag will be removed from all ${count} videos in your Library.`,
          confirmLabel: 'Remove tag',
        }))
      ) {
        return;
      }
      try {
        const res = await sendMessage<{ updatedCount: number }>({
          type: 'KB_DELETE_TAG_GLOBAL',
          tag,
        });
        if (kbTagFilter === tag) kbTagFilter = 'all';
        await loadKb();
        showBanner(`Removed #${tag} from ${res.updatedCount} video(s).`, 'info');
        document.querySelector<HTMLElement>('#kb-tag-chips button')?.focus();
      } catch (err) {
        showErrorBanner(err, 'Could not remove the tag');
      }
    });

    group.append(btn, del);
    bar.appendChild(group);
  }
}

function renderBulkBar(categories: string[]) {
  const bar = document.getElementById('kb-bulk-bar');
  const toggleBtn = document.getElementById('kb-bulk-toggle-btn');
  toggleBtn?.classList.toggle('active', kbBulkMode);
  if (!bar) return;
  bar.classList.toggle('hidden', !kbBulkMode || kbViewingTrash);
  if (!kbBulkMode || kbViewingTrash) return;

  const countEl = document.getElementById('kb-bulk-count');
  if (countEl) countEl.textContent = `${selectedKbIds.size} selected`;

  const sel = document.getElementById('kb-bulk-cat-select') as HTMLSelectElement | null;
  if (sel) {
    const prev = sel.value;
    sel.textContent = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = 'Uncategorized';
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

/** Banner action that restores a just-trashed entry via the existing KB_RESTORE message (U-3). */
function undoTrashAction(entry: KnowledgeEntry): BannerAction {
  return {
    label: 'Undo',
    onClick: async () => {
      try {
        await sendMessage({ type: 'KB_RESTORE', videoId: entry.videoId });
        await loadKb();
        showBanner(`Restored "${entry.title.slice(0, 36)}" to Library.`, 'success');
      } catch (err) {
        showErrorBanner(err, 'Restore failed');
      }
    },
  };
}

function renderKbTab() {
  const activeEntries = getActiveEntries(kbEntries);
  const trashedEntries = getTrashedEntries(kbEntries);
  const entityCount = activeEntries.reduce((acc, e) => acc + e.entities.length, 0);
  const strippedSec = activeEntries.reduce((acc, e) => acc + (e.sponsorTimeStrippedSec || 0), 0);

  (document.getElementById('stat-videos') as HTMLElement).textContent = String(activeEntries.length);
  (document.getElementById('stat-entities') as HTMLElement).textContent = String(entityCount);
  (document.getElementById('stat-saved-time') as HTMLElement).textContent =
    `${Math.round(strippedSec / 60)}m`;

  renderCategoryChips();

  const autoCatBtn = document.getElementById('kb-autocat-btn') as HTMLButtonElement | null;
  if (autoCatBtn && !autoCatBtn.disabled) {
    const uncatCount = activeEntries.filter((e) => !e.category).length;
    autoCatBtn.textContent = uncatCount > 0 ? `✨ Auto-Cat (${uncatCount})` : '✨ Auto-Cat';
    autoCatBtn.title =
      uncatCount > 0
        ? `Use AI to auto-categorize ${uncatCount} uncategorized video(s)`
        : 'Re-run AI auto-categorization across all Library videos';
  }

  const trashBtn = document.getElementById('kb-trash-tab-btn');
  if (trashBtn) {
    trashBtn.textContent = `🗑 Trash (${trashedEntries.length})`;
    trashBtn.classList.toggle('active', kbViewingTrash);
  }
  const trashBanner = document.getElementById('kb-trash-banner');
  const trashInfo = document.getElementById('kb-trash-info');
  const entityChips = document.getElementById('kb-entity-chips');
  const retentionDays = settings.trashRetentionDays || 30;
  trashBanner?.classList.toggle('hidden', !kbViewingTrash);
  entityChips?.classList.toggle('hidden', kbViewingTrash);
  if (trashInfo) {
    trashInfo.textContent = `${trashedEntries.length} in Recycle Bin (kept ${retentionDays}d before auto-purge).`;
  }

  const list = document.getElementById('kb-list') as HTMLElement;
  list.textContent = '';

  if (kbViewingTrash) {
    const filteredTrash = searchKnowledgeBase(trashedEntries, kbSearch, 'all', 'all');
    if (filteredTrash.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted-small';
      p.textContent = 'Recycle Bin is empty.';
      list.appendChild(p);
      return;
    }

    for (const { entry } of filteredTrash) {
      const card = document.createElement('div');
      card.className = 'item-card';

      const top = document.createElement('div');
      top.className = 'item-top';

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = entry.title;

      const daysLeft = Math.max(
        1,
        Math.ceil(retentionDays - (Date.now() - (entry.trashedAt ?? Date.now())) / 86_400_000)
      );
      const rowActions = document.createElement('div');
      rowActions.className = 'kb-row-actions';

      const daysBadge = document.createElement('span');
      daysBadge.className = 'muted-small';
      daysBadge.textContent = `${daysLeft}d left`;

      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'btn btn-xs';
      restoreBtn.textContent = '↩ Restore';
      restoreBtn.setAttribute('aria-label', `Restore "${entry.title}" to Library`);
      restoreBtn.addEventListener('click', async () => {
        await sendMessage({ type: 'KB_RESTORE', videoId: entry.videoId });
        await loadKb();
        showBanner(`Restored "${entry.title.slice(0, 36)}" to Library!`, 'success');
      });

      const delPermBtn = document.createElement('button');
      delPermBtn.type = 'button';
      delPermBtn.className = 'btn btn-xs btn-danger';
      delPermBtn.textContent = 'Delete';
      delPermBtn.title = 'Delete permanently now';
      delPermBtn.setAttribute('aria-label', `Delete "${entry.title}" permanently`);
      delPermBtn.addEventListener('click', async () => {
        // U-3: permanent delete needs an explicit confirmation.
        const ok = await confirmAction({
          title: 'Delete permanently?',
          message: `"${entry.title.slice(0, 80)}" will be removed from the Recycle Bin. This cannot be undone.`,
          confirmLabel: 'Delete',
        });
        if (!ok) return;
        await sendMessage({ type: 'KB_DELETE', videoId: entry.videoId });
        await loadKb();
        showBanner(`Permanently deleted "${entry.title.slice(0, 36)}".`, 'info');
      });

      rowActions.append(daysBadge, restoreBtn, delPermBtn);
      top.append(title, rowActions);

      const sub = document.createElement('div');
      sub.className = 'item-sub';
      sub.textContent = `${entry.channelName}${entry.category ? ` · ${entry.category}` : ''}`;

      card.append(top, sub);
      list.appendChild(card);
    }
    return;
  }

  const results = searchKnowledgeBase(
    activeEntries,
    kbSearch,
    kbEntityFilter,
    kbCategoryFilter,
    kbTagFilter
  );
  const categories = settings.kbCategories?.length
    ? settings.kbCategories
    : ['Work', 'AI & Tech', 'AI & Tech / Coding Agents', 'Learning', 'Personal'];
  renderTagFilterBar(activeEntries);
  lastVisibleKbIds = results.map((r) => r.entry.videoId);
  renderBulkBar(categories);
  if (results.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent =
      activeEntries.length === 0
        ? 'No saved videos yet. Analyze a YouTube video to build your AI Knowledge Base.'
        : 'No matching entries found.';
    list.appendChild(p);
    return;
  }

  for (const { entry, bestTimestampSec, matchSnippet } of results) {
    const card = document.createElement('div');
    card.className = 'item-card';

    const top = document.createElement('div');
    top.className = 'item-top';

    const left = document.createElement('div');
    left.className = 'item-left';

    if (kbBulkMode) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'kb-bulk-check';
      cb.checked = selectedKbIds.has(entry.videoId);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) selectedKbIds.add(entry.videoId);
        else selectedKbIds.delete(entry.videoId);
        renderBulkBar(categories);
      });
      left.appendChild(cb);
    }

    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(bestTimestampSec);
    ts.title = 'Jump to matched timestamp';
    ts.addEventListener('click', (e) => {
      e.stopPropagation();
      void openOrSeekVideo(entry.videoId, bestTimestampSec);
    });
    makeActivatable(ts, `Jump to ${formatTimestamp(bestTimestampSec)} in ${entry.title}`);

    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = entry.title;

    left.append(ts, title);

    const rowActions = document.createElement('div');
    rowActions.className = 'kb-row-actions';

    if (entry.category?.trim()) {
      const st = getCategoryStyle(entry.category);
      const catBadge = document.createElement('span');
      catBadge.className = 'kb-cat-badge';
      catBadge.style.borderColor = st.color;
      catBadge.style.color = st.color;
      catBadge.textContent = `${st.icon} ${getCategoryLeaf(entry.category)}`;
      catBadge.title = entry.category;
      rowActions.appendChild(catBadge);
    }

    const metaBadge = document.createElement('span');
    metaBadge.className = 'src-badge src-ai';
    metaBadge.textContent = `${entry.chapters.length} ch`;

    const quickTrashBtn = document.createElement('button');
    quickTrashBtn.type = 'button';
    quickTrashBtn.className = 'kb-trash-btn';
    quickTrashBtn.textContent = '🗑';
    quickTrashBtn.title = `Move to Recycle Bin (kept ${retentionDays} days)`;
    quickTrashBtn.setAttribute('aria-label', `Move "${entry.title}" to Recycle Bin`);
    quickTrashBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await sendMessage({ type: 'KB_TRASH', videoId: entry.videoId });
      await loadKb();
      showBanner(`Moved to Recycle Bin (kept ${retentionDays}d).`, 'info', undoTrashAction(entry));
    });

    rowActions.append(metaBadge, quickTrashBtn);
    top.append(left, rowActions);

    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = `${entry.channelName} · ${matchSnippet.slice(0, 120)}`;

    card.append(top, sub);

    card.addEventListener('click', () => {
      if (expandedKbIds.has(entry.videoId)) expandedKbIds.delete(entry.videoId);
      else expandedKbIds.add(entry.videoId);
      renderKbTab();
      // Re-render replaced the node: keep keyboard focus on this card.
      document
        .querySelector<HTMLElement>(
          `#kb-list [data-video-id="${CSS.escape(entry.videoId)}"] .item-title`
        )
        ?.focus();
    });
    card.dataset.videoId = entry.videoId;
    // Keyboard target is the title (clicks bubble to the card's toggle handler).
    makeActivatable(title);
    title.setAttribute('aria-expanded', String(expandedKbIds.has(entry.videoId)));

    if (expandedKbIds.has(entry.videoId)) {
      const detail = document.createElement('div');
      detail.className = 'kb-detail';
      detail.addEventListener('click', (e) => e.stopPropagation());

      const tldr = document.createElement('div');
      tldr.className = 'tldr';
      tldr.textContent = entry.tldr || 'No summary.';
      detail.appendChild(tldr);

      const filteredEntities =
        kbEntityFilter && kbEntityFilter !== 'all'
          ? entry.entities.filter((e) => e.type === kbEntityFilter)
          : entry.entities;

      if (filteredEntities.length > 0) {
        const entWrap = document.createElement('div');
        entWrap.className = 'chip-group';
        for (const ent of filteredEntities.slice(0, 30)) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'entity-chip';
          chip.textContent = `${ent.name} (${ent.type}) @ ${formatTimestamp(ent.timestampSec)}`;
          chip.title = ent.note;
          chip.addEventListener('click', () => {
            void openOrSeekVideo(entry.videoId, ent.timestampSec);
          });
          entWrap.appendChild(chip);
        }
        detail.appendChild(entWrap);
      }

      // Interactive inline tag editor (filter, remove, add)
      const tagWrap = document.createElement('div');
      tagWrap.className = 'chip-group';
      for (const tag of entry.tags) {
        const pill = document.createElement('span');
        pill.className = 'kb-tag-editable';

        const textBtn = document.createElement('button');
        textBtn.type = 'button';
        textBtn.className = 'kb-tag-text';
        textBtn.textContent = `#${tag}`;
        textBtn.title = `Filter Library by #${tag}`;
        textBtn.addEventListener('click', () => {
          kbTagFilter = tag;
          renderKbTab();
        });

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'kb-tag-rm';
        rmBtn.textContent = '×';
        rmBtn.title = `Remove #${tag}`;
        rmBtn.setAttribute('aria-label', `Remove tag ${tag}`);
        rmBtn.addEventListener('click', async () => {
          const nextTags = entry.tags.filter((t) => t !== tag);
          await sendMessage({ type: 'KB_SET_TAGS', videoId: entry.videoId, tags: nextTags });
          await loadKb();
        });

        pill.append(textBtn, rmBtn);
        tagWrap.appendChild(pill);
      }

      const addTagInput = document.createElement('input');
      addTagInput.type = 'text';
      addTagInput.className = 'kb-tag-add-input';
      addTagInput.placeholder = '+ tag';
      addTagInput.title = 'Type a tag and press Enter';
      addTagInput.addEventListener('keydown', async (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const clean = normalizeTag(addTagInput.value);
        addTagInput.value = '';
        if (!clean || entry.tags.includes(clean)) return;
        await sendMessage({
          type: 'KB_SET_TAGS',
          videoId: entry.videoId,
          tags: [...entry.tags, clean],
        });
        await loadKb();
      });
      tagWrap.appendChild(addTagInput);
      detail.appendChild(tagWrap);

      if (entry.keyTakeaways.length > 0) {
        const tkList = document.createElement('div');
        tkList.className = 'stack-sm';
        for (const tk of entry.keyTakeaways) {
          const row = document.createElement('div');
          row.className = 'takeaway-link';
          row.title = 'Jump to timestamp';
          row.addEventListener('click', () => {
            void openOrSeekVideo(entry.videoId, tk.timestampSec);
          });
          makeActivatable(row);
          const tkTs = document.createElement('span');
          tkTs.className = 'ts-badge';
          tkTs.textContent = formatTimestamp(tk.timestampSec);
          const tkText = document.createElement('span');
          tkText.textContent = tk.text;
          row.append(tkTs, tkText);
          tkList.appendChild(row);
        }
        detail.appendChild(tkList);
      }

      const catRow = document.createElement('div');
      catRow.className = 'kb-cat-select-row';
      const catLabel = document.createElement('span');
      catLabel.textContent = 'Category';
      const catSel = document.createElement('select');
      catSel.className = 'input kb-cat-select';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'Uncategorized';
      catSel.appendChild(noneOpt);
      for (const c of categories) {
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        catSel.appendChild(opt);
      }
      if (entry.category && !categories.includes(entry.category)) {
        const extraOpt = document.createElement('option');
        extraOpt.value = entry.category;
        extraOpt.textContent = entry.category;
        catSel.appendChild(extraOpt);
      }
      catSel.value = entry.category || '';
      catSel.addEventListener('change', async () => {
        await sendMessage({
          type: 'KB_SET_CATEGORY',
          videoId: entry.videoId,
          category: catSel.value,
        });
        await loadKb();
      });
      catRow.append(catLabel, catSel);
      detail.appendChild(catRow);

      const actions = document.createElement('div');
      actions.className = 'row-end';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-xs';
      openBtn.textContent = 'Jump / Open';
      openBtn.addEventListener('click', () => {
        void openOrSeekVideo(entry.videoId, bestTimestampSec);
      });

      const mdBtn = document.createElement('button');
      mdBtn.type = 'button';
      mdBtn.className = 'btn btn-xs';
      mdBtn.textContent = 'Export .md';
      mdBtn.addEventListener('click', () => {
        downloadTextFile(
          `${sanitizeFilename(entry.title)}.md`,
          exportEntryToMarkdown(entry),
          'text/markdown'
        );
      });

      const trashBtnCard = document.createElement('button');
      trashBtnCard.type = 'button';
      trashBtnCard.className = 'btn btn-xs btn-danger';
      trashBtnCard.textContent = 'Move to Trash';
      trashBtnCard.addEventListener('click', async () => {
        await sendMessage({ type: 'KB_TRASH', videoId: entry.videoId });
        await loadKb();
        showBanner(
          `Moved "${entry.title.slice(0, 36)}" to Recycle Bin.`,
          'info',
          undoTrashAction(entry)
        );
      });

      actions.append(openBtn, mdBtn, trashBtnCard);
      detail.appendChild(actions);
      card.appendChild(detail);
    }

    list.appendChild(card);
  }
}

async function refreshGithubSyncPill() {
  const pill = document.getElementById('git-sync-pill');
  if (!pill) return;
  try {
    const res = await sendMessage<{
      configured: boolean;
      unsyncedCount: number;
      lastSyncedAt: number;
    }>({ type: 'GITHUB_SYNC_STATUS' });
    if (!res.configured) {
      pill.classList.add('hidden');
      return;
    }
    pill.classList.remove('hidden');
    if (res.unsyncedCount > 0) {
      pill.classList.add('unsynced');
      pill.textContent = `↑ ${res.unsyncedCount} unsynced`;
      pill.title = `${res.unsyncedCount} video(s) changed since last push — click to push now`;
    } else {
      pill.classList.remove('unsynced');
      pill.textContent = '✓ Synced';
      pill.title = res.lastSyncedAt
        ? `Last synced at ${new Date(res.lastSyncedAt).toLocaleTimeString()}`
        : 'All videos synced with GitHub';
    }
  } catch {
    pill.classList.add('hidden');
  }
}

export async function loadKb() {
  const res = await sendMessage<{ entries: KnowledgeEntry[] }>({ type: 'KB_LIST' });
  setKbEntries(res.entries ?? []);
  setKbLoaded(true);
  renderKbTab();
  renderSetupCard();
  renderOpenTabsBar();
  void refreshGithubSyncPill();
}

export const runCloudPush = async (btn: HTMLButtonElement) => {
  try {
    const res = await runLongJob(
      { label: 'Pushing to Cloudflare and indexing', trigger: btn, timeoutMs: JOB_WAIT_MS.bulk },
      () =>
        sendMessage<{
          syncedCount: number;
          skippedCount: number;
          indexedCount: number;
          githubBackupQueued: boolean;
        }>({ type: 'CLOUD_SYNC_PUSH' })
    );
    const ghNote = res.githubBackupQueued ? ' + GitHub backup queued' : '';
    showBanner(
      `Cloud Sync done: ${res.syncedCount} synced, ${res.skippedCount} unchanged, ${res.indexedCount} RAG-indexed${ghNote}!`,
      'success'
    );
  } catch (err) {
    showErrorBanner(err, 'Cloud Sync push failed', { retry: () => void runCloudPush(btn) });
  }
};

export const runCloudPull = async (btn: HTMLButtonElement) => {
  btn.disabled = true;
  showBanner('Pulling Library & Profile from Cloudflare D1...', 'info');
  try {
    const res = await sendMessage<{ saved: number; totalRemote: number }>({
      type: 'CLOUD_SYNC_PULL',
    });
    const settingsRes = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
    setSettings(settingsRes.settings);
    renderSettingsTab();
    await loadKb();
    showBanner(
      `Pulled ${res.saved} new/updated video(s) from Cloudflare D1 (${res.totalRemote} total).`,
      'success'
    );
  } catch (err) {
    showErrorBanner(err, 'Cloud Sync pull failed');
  } finally {
    btn.disabled = false;
  }
};

export const openConfiguredGithubRepo = () => {
  const formRepo = (document.getElementById('set-gh-repo') as HTMLInputElement | null)?.value.trim();
  const formBranch = (
    document.getElementById('set-gh-branch') as HTMLInputElement | null
  )?.value.trim();
  const formFolder = (
    document.getElementById('set-gh-folder') as HTMLInputElement | null
  )?.value.trim();

  const repoInput = formRepo || settings.githubRepo;
  if (!repoInput.trim()) {
    showBanner('Set your GitHub repo in Settings → GitHub Knowledge Base Sync first.', 'error');
    return;
  }

  try {
    const { owner, repo } = parseGithubRepo(repoInput);
    const branch = formBranch || settings.githubBranch || 'main';
    const folder = (formFolder || settings.githubFolder || 'knowledge-base').replace(
      /^\/+|\/+$/g,
      ''
    );
    const url = folder
      ? `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}/${folder}`
      : `https://github.com/${owner}/${repo}`;
    void chrome.tabs.create({ url });
  } catch (err) {
    showErrorBanner(err, 'Invalid GitHub repository');
  }
};
let queueElapsedTimer: number | null = null;

function formatActiveQueueText(status: QueueJob['status'], sinceMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  const suffix = sec >= 1 ? ` ${sec}s` : '';
  if (status === 'queued') return `Queued${suffix}`;
  if (status === 'fetching_transcript') return `Extracting captions…${suffix}`;
  if (status === 'analyzing') return `Analyzing AI…${suffix}`;
  return '';
}

function formatQueueStatusLabel(job: QueueJob): { label: string; cls: string; activeSince?: number } {
  const since = job.updatedAt || job.addedAt || Date.now();
  if (job.status === 'queued' || job.status === 'fetching_transcript' || job.status === 'analyzing') {
    return { label: formatActiveQueueText(job.status, since), cls: 'is-running', activeSince: since };
  }
  if (job.status === 'done') {
    const ch = job.chapterCount ?? 0;
    const ent = job.entityCount ?? 0;
    return { label: `✓ ${ch} ch · ${ent} ent`, cls: 'is-done' };
  }
  return { label: 'Failed', cls: 'is-error' };
}

function syncQueueElapsedTimer() {
  const hasRunning = queueJobs.some(
    (j) => j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing'
  );
  if (hasRunning && queueElapsedTimer === null) {
    queueElapsedTimer = window.setInterval(() => {
      document.querySelectorAll<HTMLElement>('.queue-badge[data-queue-since]').forEach((el) => {
        const st = el.dataset.queueStatus as QueueJob['status'] | undefined;
        const since = Number(el.dataset.queueSince);
        if (st && Number.isFinite(since)) {
          el.textContent = formatActiveQueueText(st, since);
        }
      });
    }, 1000);
  } else if (!hasRunning && queueElapsedTimer !== null) {
    window.clearInterval(queueElapsedTimer);
    queueElapsedTimer = null;
  }
}

export function renderQueueCard() {
  const card = document.getElementById('queue-card') as HTMLDetailsElement | null;
  const badge = document.getElementById('queue-summary-badge');
  const list = document.getElementById('queue-list');
  if (!card || !badge || !list) return;

  if (queueJobs.length === 0) {
    card.classList.add('hidden');
    badge.textContent = '0';
    list.innerHTML = '';
    syncQueueElapsedTimer();
    return;
  }

  card.classList.remove('hidden');
  const activeCount = queueJobs.filter(
    (j) => j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing'
  ).length;
  if (activeCount > 0) {
    card.open = true;
  }
  badge.textContent = activeCount > 0 ? `${activeCount} active` : `${queueJobs.length}`;

  list.innerHTML = '';
  for (const job of queueJobs) {
    const item = document.createElement('div');
    item.className = 'queue-item';

    const head = document.createElement('div');
    head.className = 'queue-item-head';

    const title = document.createElement('span');
    title.className = 'queue-item-title';
    title.textContent = job.title || job.videoId;
    title.title = job.title || job.videoId;

    const headActions = document.createElement('div');
    headActions.className = 'kb-row-actions';

    if (job.status === 'fetching_transcript' || job.status === 'analyzing') {
      const forceRetryBtn = document.createElement('button');
      forceRetryBtn.type = 'button';
      forceRetryBtn.className = 'btn btn-ghost btn-xs';
      forceRetryBtn.textContent = '↻';
      forceRetryBtn.title = 'Cancel stuck attempt & retry now';
      forceRetryBtn.setAttribute('aria-label', `Retry ${job.title || job.videoId} now`);
      forceRetryBtn.addEventListener('click', async () => {
        await sendMessage({ type: 'QUEUE_REMOVE', videoId: job.videoId });
        const res = await sendMessage<{ jobs: QueueJob[] }>({
          type: 'QUEUE_ADD',
          urlOrId: job.videoId,
          title: job.title,
          channelName: job.channelName,
        });
        setQueueJobs(res.jobs ?? []);
        renderQueueCard();
      });
      headActions.appendChild(forceRetryBtn);
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'btn btn-ghost btn-xs';
    rmBtn.textContent = '✕';
    rmBtn.title = 'Remove / cancel from queue';
    rmBtn.setAttribute('aria-label', `Remove ${job.title || job.videoId} from queue`);
    rmBtn.addEventListener('click', () => {
      void sendMessage<{ jobs: QueueJob[] }>({
        type: 'QUEUE_REMOVE',
        videoId: job.videoId,
      }).then((res) => {
        setQueueJobs(res.jobs ?? []);
        renderQueueCard();
      });
    });

    headActions.appendChild(rmBtn);
    head.append(title, headActions);

    const meta = document.createElement('div');
    meta.className = 'queue-item-meta';

    const statusInfo = formatQueueStatusLabel(job);
    const pill = document.createElement('span');
    pill.className = `queue-badge ${statusInfo.cls}`;
    pill.textContent = statusInfo.label;
    if (statusInfo.activeSince) {
      pill.dataset.queueStatus = job.status;
      pill.dataset.queueSince = String(statusInfo.activeSince);
    }
    if (job.error) pill.title = job.error;

    const actions = document.createElement('span');
    if (job.status === 'error') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-ghost btn-xs';
      retryBtn.textContent = 'Retry';
      retryBtn.addEventListener('click', () => {
        void sendMessage<{ jobs: QueueJob[] }>({
          type: 'QUEUE_ADD',
          urlOrId: job.videoId,
          title: job.title,
          channelName: job.channelName,
        }).then((res) => {
          setQueueJobs(res.jobs ?? []);
          renderQueueCard();
        });
      });
      actions.appendChild(retryBtn);
    } else if (job.status === 'done') {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-ghost btn-xs';
      openBtn.textContent = 'Open ↗';
      openBtn.addEventListener('click', () => {
        void chrome.tabs.create({ url: job.url, active: true });
      });
      actions.appendChild(openBtn);
    } else if (job.channelName) {
      actions.textContent = job.channelName;
    }

    meta.append(pill, actions);
    item.append(head, meta);
    if (job.error) {
      const errEl = document.createElement('div');
      errEl.className = 'muted-small';
      errEl.textContent = job.error;
      item.appendChild(errEl);
    }
    list.appendChild(item);
  }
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

export function renderLogsDrawer() {
  const badge = document.getElementById('logs-count-badge');
  const list = document.getElementById('logs-list');
  if (!badge || !list) return;

  badge.textContent = String(activityLogs.length);
  list.innerHTML = '';

  if (activityLogs.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent = 'No activity yet. Analyze or queue a video to see timing and debug logs.';
    list.appendChild(p);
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

export function bindLibraryEvents() {
  document.getElementById('kb-autotag-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const activeEntries = getActiveEntries(kbEntries);
    if (activeEntries.length === 0) return;
    const ok = await confirmAction({
      title: 'Auto-tag the Library?',
      message: `AI will standardize tags across all ${activeEntries.length} videos (merging duplicates and dropping generic or unneeded tags).`,
      confirmLabel: 'Auto-tag',
      danger: false,
    });
    if (!ok) return;
    btn.textContent = '🏷 Tagging…';
    try {
      const res = await runLongJob(
        {
          label: `Auto-tagging ${activeEntries.length} video(s)`,
          trigger: btn,
          timeoutMs: JOB_WAIT_MS.bulk,
        },
        () => sendMessage<{ updated: number; total: number }>({ type: 'KB_AUTO_TAG_ALL' })
      );
      kbTagFilter = 'all';
      await loadKb();
      showBanner(
        `Auto-tagged & cleaned ${res.updated}/${res.total} video(s)!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Auto-tag failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '🏷 Auto-Tags';
    }
  });

  document.getElementById('kb-autocat-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const activeEntries = getActiveEntries(kbEntries);
    const uncatCount = activeEntries.filter((x) => !x.category).length;
    const onlyUncategorized = uncatCount > 0;
    if (
      !onlyUncategorized &&
      !(await confirmAction({
        title: 'Re-categorize every video?',
        message: `All ${activeEntries.length} videos already have categories. AI auto-categorization will run on all of them again.`,
        confirmLabel: 'Re-categorize',
        danger: false,
      }))
    ) {
      return;
    }
    btn.textContent = '✨ Categorizing…';
    const n = onlyUncategorized ? uncatCount : activeEntries.length;
    try {
      const res = await runLongJob(
        { label: `Auto-categorizing ${n} video(s)`, trigger: btn, timeoutMs: JOB_WAIT_MS.bulk },
        () =>
          sendMessage<{ categorized: number; totalCandidates: number }>({
            type: 'KB_AUTO_CATEGORIZE_ALL',
            onlyUncategorized,
          })
      );
      await loadKb();
      showBanner(
        `Auto-categorized ${res.categorized}/${res.totalCandidates} video(s)!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Auto-categorize failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '✨ Auto-Cat';
      renderKbTab();
    }
  });

  // KB tab
  document.getElementById('kb-search-input')?.addEventListener('input', (e) => {
    kbSearch = (e.target as HTMLInputElement).value;
    renderKbTab();
  });

  document.querySelectorAll('#kb-entity-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      kbEntityFilter = (chip as HTMLElement).dataset.entity || 'all';
      document.querySelectorAll('#kb-entity-chips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      renderKbTab();
    });
  });

  document.getElementById('ask-kb-api-btn')?.addEventListener('click', async (e) => {
    const q = (document.getElementById('kb-question-input') as HTMLTextAreaElement).value.trim();
    if (!q) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    const ansBox = document.getElementById('kb-answer-box') as HTMLElement;
    ansBox.classList.remove('hidden', 'is-error');
    ansBox.removeAttribute('title');
    ansBox.textContent = settings.ragEnabled
      ? 'Searching Hybrid RAG index & querying AI...'
      : 'Searching Knowledge Base & querying AI API...';
    try {
      const res = await sendMessage<{ answer: string; entries?: KnowledgeEntry[]; ragUsed?: boolean }>({
        type: 'ASK_KB_API',
        question: q,
        categoryFilter: kbCategoryFilter,
        tagFilter: kbTagFilter,
        entityTypeFilter: kbEntityFilter,
      });
      renderKbAnswer(ansBox, res.answer, res.entries ?? []);
      if (res.ragUsed) {
        showBanner('Answered using Hybrid Semantic RAG (D1 FTS5 + vectors)!', 'success');
      }
    } catch (err) {
      const fe = friendlyError(err, { labels: aiProviderLabels(), fallback: 'Query failed' });
      ansBox.textContent = fe.message;
      ansBox.classList.add('is-error');
      if (fe.raw && fe.raw !== fe.message) ansBox.title = fe.raw;
      if (fe.action) {
        const handler = friendlyActionHandler(fe.action, () => btn.click());
        if (handler) {
          const act = document.createElement('button');
          act.type = 'button';
          act.className = 'btn btn-xs answer-action';
          act.textContent = FRIENDLY_ACTION_LABELS[fe.action];
          act.addEventListener('click', handler);
          ansBox.append(' ', act);
        }
      }
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-ask-sub]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const q = (document.getElementById('kb-question-input') as HTMLTextAreaElement).value.trim();
      if (!q) {
        showBanner('Enter a question for your Knowledge Base first.', 'error');
        return;
      }
      const provider = (btn as HTMLElement).dataset.askSub as SubscriptionProvider;
      try {
        const res = await sendMessage<{ prompt: string; ragUsed?: boolean }>({
          type: 'START_SUBSCRIPTION_BRIDGE',
          provider,
          kind: 'ask_kb',
          question: q,
          categoryFilter: kbCategoryFilter,
          tagFilter: kbTagFilter,
          entityTypeFilter: kbEntityFilter,
        });
        await navigator.clipboard.writeText(res.prompt).catch(() => {});
        showBanner(
          `Opened ${provider} with your ${res.ragUsed ? 'Hybrid Semantic RAG' : 'Knowledge Base'} context! Click "Paste Prompt" → "Capture Reply".`,
          'success'
        );
      } catch (err) {
        showErrorBanner(err, 'Bridge launch failed');
      }
    });
  });

  document.getElementById('git-push-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    showBanner('Pushing Knowledge Base JSON & Markdown to GitHub...', 'info');
    try {
      const res = await sendMessage<{
        pushedFiles: number;
        skippedFiles: number;
        deltaSkippedVideos?: number;
        videoCount: number;
      }>({ type: 'GITHUB_PUSH_ALL' });
      const deltaMsg = res.deltaSkippedVideos ? `, ${res.deltaSkippedVideos} delta-skipped` : '';
      showBanner(
        `Synced ${res.videoCount} video(s) to GitHub (${res.pushedFiles} updated${deltaMsg}).`,
        'success'
      );
      void refreshGithubSyncPill();
    } catch (err) {
      showErrorBanner(err, 'GitHub push failed');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('git-sync-pill')?.addEventListener('click', () => {
    (document.getElementById('git-push-btn') as HTMLButtonElement | null)?.click();
  });

  document.getElementById('cf-sync-push-btn')?.addEventListener('click', (e) => {
    void runCloudPush(e.currentTarget as HTMLButtonElement);
  });
  document.getElementById('cf-sync-pull-btn')?.addEventListener('click', (e) => {
    void runCloudPull(e.currentTarget as HTMLButtonElement);
  });

  document.getElementById('git-fetch-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    showBanner('Fetching Knowledge Base from GitHub...', 'info');
    try {
      const res = await sendMessage<{ fetchedCount: number; totalRemote: number }>({
        type: 'GITHUB_FETCH_ALL',
      });
      const settingsRes = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_GET',
      });
      setSettings(settingsRes.settings);
      renderSettingsTab();
      await loadKb();
      showBanner(
        `Fetched ${res.fetchedCount} new/updated video(s) from GitHub (${res.totalRemote} total remote).`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'GitHub fetch failed');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('git-open-btn')?.addEventListener('click', openConfiguredGithubRepo);

  document.getElementById('export-all-md-btn')?.addEventListener('click', () => {
    const active = getActiveEntries(kbEntries);
    if (active.length === 0) return;
    downloadTextFile('chaptermind-knowledge-base.md', exportAllToMarkdown(active), 'text/markdown');
  });

  document.getElementById('export-all-json-btn')?.addEventListener('click', () => {
    const active = getActiveEntries(kbEntries);
    if (active.length === 0) return;
    downloadTextFile(
      'chaptermind-knowledge-base.json',
      JSON.stringify(active, null, 2),
      'application/json'
    );
  });

  document.getElementById('kb-trash-tab-btn')?.addEventListener('click', () => {
    kbViewingTrash = !kbViewingTrash;
    renderKbTab();
  });

  document.getElementById('kb-empty-trash-btn')?.addEventListener('click', async () => {
    const count = getTrashedEntries(kbEntries).length;
    if (count === 0) {
      showBanner('Recycle Bin is already empty.', 'info');
      return;
    }
    // U-3: confirm with a count before deleting everything in the bin.
    const ok = await confirmAction({
      title: 'Empty Recycle Bin?',
      message: `${count} item${count === 1 ? '' : 's'} will be deleted permanently. This cannot be undone.`,
      confirmLabel: `Delete ${count}`,
    });
    if (!ok) return;
    const res = await sendMessage<{ ok: boolean; deletedCount: number }>({ type: 'KB_EMPTY_TRASH' });
    await loadKb();
    showBanner(`Permanently deleted ${res.deletedCount} trashed item(s).`, 'info');
  });

  document.getElementById('import-json-input')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as KnowledgeEntry[];
      if (!Array.isArray(parsed)) throw new Error('Expected JSON array of KnowledgeEntry items.');
      await sendMessage({ type: 'KB_IMPORT_BULK', entries: parsed });
      await loadKb();
      showBanner(`Imported ${parsed.length} Knowledge Base entries!`, 'success');
    } catch (err) {
      showErrorBanner(err, 'JSON import failed');
    }
  });

  // Bulk categorize controls in Library
  document.getElementById('kb-bulk-toggle-btn')?.addEventListener('click', () => {
    kbBulkMode = !kbBulkMode;
    if (!kbBulkMode) selectedKbIds.clear();
    renderKbTab();
  });

  document.getElementById('kb-bulk-all-btn')?.addEventListener('click', () => {
    const allSelected =
      lastVisibleKbIds.length > 0 && lastVisibleKbIds.every((id) => selectedKbIds.has(id));
    if (allSelected) {
      lastVisibleKbIds.forEach((id) => selectedKbIds.delete(id));
    } else {
      lastVisibleKbIds.forEach((id) => selectedKbIds.add(id));
    }
    renderKbTab();
  });

  document.getElementById('kb-bulk-apply-btn')?.addEventListener('click', async () => {
    if (selectedKbIds.size === 0) {
      showBanner('Select at least one video first.', 'error');
      return;
    }
    const sel = document.getElementById('kb-bulk-cat-select') as HTMLSelectElement | null;
    const cat = sel?.value ?? '';
    const ids = Array.from(selectedKbIds);
    const res = await sendMessage<{ updatedCount: number }>({
      type: 'KB_BULK_SET_CATEGORY',
      videoIds: ids,
      category: cat,
    });
    selectedKbIds.clear();
    kbBulkMode = false;
    await loadKb();
    showBanner(
      `Categorized ${res.updatedCount} video(s) as "${cat || 'Uncategorized'}".`,
      'success'
    );
  });

  document.getElementById('queue-clear-done-btn')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void sendMessage<{ jobs: QueueJob[] }>({ type: 'QUEUE_CLEAR_DONE' }).then((res) => {
      setQueueJobs(res.jobs ?? []);
      renderQueueCard();
    });
  });

  document.getElementById('logs-copy-btn')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activityLogs.length === 0) {
      showBanner('No activity logs to copy yet.', 'info');
      return;
    }
    await navigator.clipboard.writeText(formatActivityLogsText(activityLogs));
    showBanner(`Copied ${activityLogs.length} log entries to clipboard!`, 'success');
  });

  document.getElementById('logs-clear-btn')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activityLogs.length === 0) return;
    // U-3: confirm before discarding the activity history.
    const n = activityLogs.length;
    const ok = await confirmAction({
      title: 'Clear activity logs?',
      message: `${n} log ${n === 1 ? 'entry' : 'entries'} will be deleted. Use Copy first if you need them.`,
      confirmLabel: 'Clear logs',
    });
    if (!ok) return;
    await sendMessage({ type: 'LOGS_CLEAR' });
    setActivityLogs([]);
    renderLogsDrawer();
  });

  document.getElementById('queue-add-btn')?.addEventListener('click', async () => {
    const input = document.getElementById('queue-url-input') as HTMLInputElement | null;
    const raw = input?.value.trim() ?? '';
    if (!raw) return;
    const ids = extractAllYouTubeVideoIds(raw);
    if (ids.length === 0) {
      showBanner('Could not recognize a valid YouTube URL or 11-char video ID.', 'error');
      return;
    }

    if (ids.length === 1) {
      const res = await sendMessage<{ ok: boolean; jobs: QueueJob[] }>({
        type: 'QUEUE_ADD',
        urlOrId: ids[0]!,
      });
      if (!res.ok) {
        showBanner('Could not recognize a valid YouTube URL or 11-char video ID.', 'error');
        return;
      }
      setQueueJobs(res.jobs ?? []);
      showBanner('Queued video for headless background analysis!', 'success');
    } else {
      const res = await sendMessage<{ ok: boolean; addedCount: number; jobs: QueueJob[] }>({
        type: 'QUEUE_ADD_BATCH',
        items: ids.map((id) => ({ urlOrId: id })),
      });
      setQueueJobs(res.jobs ?? []);
      showBanner(`Queued ${res.addedCount} videos for headless analysis!`, 'success');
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
}
