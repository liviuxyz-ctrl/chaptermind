/**
 * ChapterMind Adaptive Spaces Studio (full-window extension page: studio.html).
 * Reads and updates the exact same IndexedDB Library, local frame thumbs, Spaces store,
 * settings, and Cloudflare D1 RAG pipeline as the 380px Side Panel.
 */

import type { ExtensionSettings, KnowledgeEntry, RuntimeMessage, WatchStatus } from '../shared/types';
import { DEFAULT_SETTINGS } from '../shared/types';
import { formatTimestamp } from '../shared/chapters';
import {
  AI_TASK_SLOTS,
  isVisionCapableModel,
  nodeOriginPatternForUrl,
  type AiRoutingConfig,
  type AiTaskSlot,
  type CustomAiNode,
  type NodePingResult,
  type TaskRouteOverride,
} from '../shared/ai-routing';
import {
  DEFAULT_SMART_JUNK_RULES,
  type JunkAction,
  type SmartJunkRules,
  type WorkFocusMode,
} from '../shared/focus-filter';
import { getFrameThumb } from '../shared/frame-thumbs';
import { getAllEntries } from '../shared/kb-storage';
import { WATCHLIST_REVISION_KEY } from '../shared/watchlist-scope';
import { sanitizeFrameArtifacts, type FrameArtifact } from '../shared/frame-artifact';
import { isMermaidSource, renderMermaidMiniSvg } from '../shared/mermaid-mini';
import {
  DEFAULT_SPACES,
  STANCE_META,
  cloneDefaultSpaces,
  assignedSpaceId,
  spaceEditPrecondition,
  readSpaceDirectory,
  SPACES_STORAGE_KEY,
  filterEntriesForSpaceAndStance,
  createSpace,
  setActiveSpaceId,
  updateSpace,
  resolveEntrySpaceId,
  type KnowledgeCard,
  type KnowledgeCardKind,
  type Space,
  type VideoStance,
} from '../shared/spaces';
import { normalizeWatchStatus, WATCH_STATUSES } from '../shared/watch-status';
import { mountChannel } from './channel';
import { mountChannelMorning } from './morning-channel';
import { mountRadar } from './radar-live';
import { renderRadarDemo } from './radar-demo';

type StudioView = 'library' | 'cards' | 'vault' | 'ask' | 'focus' | 'routes' | 'radar' | 'morning' | 'discovery';

interface AskMessage {
  role: 'user' | 'ai';
  text: string;
  entries?: KnowledgeEntry[];
  ragUsed?: boolean;
}

const STATUS_LABEL: Record<'all' | WatchStatus, string> = {
  all: 'All',
  want: 'Want',
  unwatched: 'Unwatched',
  watched: 'Watched',
  tldr_only: 'TL;DR',
};

const STATUS_CLASS: Record<WatchStatus, string> = {
  want: 'want',
  unwatched: '',
  watched: 'watched',
  tldr_only: 'tldr',
};

let spaces: Space[] = cloneDefaultSpaces();
let activeSpaceId = DEFAULT_SPACES[0]!.id;
let entries: KnowledgeEntry[] = [];
let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };

let closeDiscovery: (() => void) | undefined;
let closeRadar: (() => void) | undefined;
let closeMorning: (() => void) | undefined;
let currentView: StudioView = 'library';
let statusFilter: 'all' | WatchStatus = 'all';
let layoutMode: 'split' | 'grid' = 'split';
let selectedVideoId: string | null = null;
let readerTab: 'brief' | 'visuals' | 'chapters' = 'brief';
let cardKindFilter: 'all' | KnowledgeCardKind = 'all';
const cardShowCode: Record<string, boolean> = {};
let vaultKindFilter: 'all' | 'diagram' | 'code' | 'slide' = 'all';
let askAllSpaces = false;
const askDrafts = new Map<string | null, string>();
const askHistory = new Map<string | null, AskMessage[]>();

function selectSpace(id: string) {
  if (activeSpaceId !== id) askAllSpaces = false;
  activeSpaceId = id;
}
const thumbCache = new Map<string, string | null>();
const nodePingState: Record<string, { checking?: boolean; res?: NodePingResult }> = {};
const nodePermState: Record<string, boolean> = {};
let toastTimer: number | null = null;

function esc(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendMsg<T = Record<string, unknown>>(msg: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message || 'Extension message failed'));
        return;
      }
      resolve((resp ?? {}) as T);
    });
  });
}

function showToast(msg: string) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2200);
}

function openModal(id: string) {
  document.getElementById(id)?.classList.add('open');
}

function closeModal(id: string) {
  document.getElementById(id)?.classList.remove('open');
}

function closeAllModals() {
  for (const id of [
    'cmd-backdrop',
    'new-space-backdrop',
    'new-card-backdrop',
    'lightbox-backdrop',
    'export-backdrop',
    'keys-backdrop',
  ]) {
    closeModal(id);
  }
}

function curSpace(): Space {
  return spaces.find((s) => s.id === activeSpaceId) ?? spaces[0] ?? cloneDefaultSpaces()[0]!;
}

function activeEntries(): KnowledgeEntry[] {
  return entries.filter((e) => !e.trashedAt);
}

function spaceEntries(spaceId = curSpace().id): KnowledgeEntry[] {
  return activeEntries().filter((e) => resolveEntrySpaceId(e, spaces) === spaceId);
}

function collectSpaceCards(spaceId = curSpace().id): Array<{ entry: KnowledgeEntry; card: KnowledgeCard }> {
  const out: Array<{ entry: KnowledgeEntry; card: KnowledgeCard }> = [];
  for (const entry of spaceEntries(spaceId)) {
    for (const card of entry.knowledgeCards ?? []) {
      out.push({ entry, card });
    }
  }
  return out;
}

function collectSpaceVisuals(spaceId = curSpace().id): Array<{ entry: KnowledgeEntry; art: FrameArtifact }> {
  const out: Array<{ entry: KnowledgeEntry; art: FrameArtifact }> = [];
  for (const entry of spaceEntries(spaceId)) {
    for (const art of sanitizeFrameArtifacts(entry.frameArtifacts)) {
      out.push({ entry, art });
    }
  }
  return out;
}

function ytThumbUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`;
}

async function resolveLocalThumb(artifactId: string, videoId?: string): Promise<string | null> {
  if (thumbCache.has(artifactId)) return thumbCache.get(artifactId) ?? null;
  let url = await getFrameThumb(artifactId).catch(() => null);
  if (!url && videoId) {
    const res = await sendMsg<{ ok?: boolean; dataUrl?: string | null }>({
      type: 'FRAME_PHOTO_FETCH',
      videoId,
      artifactId,
    }).catch(() => ({ ok: false, dataUrl: null }));
    if (res?.ok && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) {
      url = res.dataUrl;
    }
  }
  thumbCache.set(artifactId, url);
  return url;
}

function syncSpaceChrome() {
  const sp = curSpace();
  const isFull = sp.mode === 'full';
  document.documentElement.style.setProperty('--space-color', sp.color);

  const navSpaceLabel = document.getElementById('nav-space-label');
  const navComplexity = document.getElementById('nav-complexity-tag');
  const navCardsLabel = document.getElementById('nav-cards-label');
  const navVaultBtn = document.getElementById('nav-vault-btn');
  const cmdPlaceholder = document.getElementById('cmd-placeholder');
  const headerPill = document.getElementById('header-space-pill');

  if (navSpaceLabel) navSpaceLabel.textContent = sp.name;
  if (navComplexity) navComplexity.textContent = isFull ? 'FULL' : 'SIMPLE';
  if (navCardsLabel) navCardsLabel.textContent = sp.cardsTabName;
  if (navVaultBtn) navVaultBtn.style.display = isFull ? 'flex' : 'none';
  if (cmdPlaceholder) cmdPlaceholder.textContent = `Search ${sp.name}...`;
  if (headerPill) {
    headerPill.innerHTML = `<span class="space-dot" style="background:${esc(sp.color)}"></span>${esc(sp.name)} <span class="mono" style="opacity:0.75;font-size:9.5px">${isFull ? 'FULL' : 'SIMPLE'}</span>`;
    headerPill.style.borderColor = sp.color;
    headerPill.style.color = sp.color;
  }

  const ncLib = document.getElementById('nc-lib');
  const ncCards = document.getElementById('nc-cards');
  const ncVault = document.getElementById('nc-vault');
  const ncFocus = document.getElementById('nc-focus');
  if (ncLib) ncLib.textContent = String(spaceEntries(sp.id).length);
  if (ncCards) ncCards.textContent = String(collectSpaceCards(sp.id).length);
  if (ncVault) ncVault.textContent = String(collectSpaceVisuals(sp.id).length);
  if (ncFocus) ncFocus.textContent = (settings.workFocusMode ?? 'off').toUpperCase();

  const listEl = document.getElementById('spaces-list');
  if (listEl) {
    listEl.innerHTML = spaces
      .map(
        (s) => `
      <button type="button" class="space-btn ${s.id === sp.id ? 'active' : ''}" data-space-id="${esc(s.id)}">
        <span class="space-btn-l">
          <span class="space-dot" style="background:${esc(s.color)}"></span>
          <span>${esc(s.name)}</span>
        </span>
        <span class="mode-mini">${s.mode === 'full' ? 'FULL' : 'SIMPLE'}</span>
      </button>`
      )
      .join('');
    listEl.querySelectorAll<HTMLButtonElement>('[data-space-id]').forEach((btn) => {
      btn.onclick = () => void switchSpace(btn.dataset.spaceId || sp.id);
    });
  }
}

async function switchSpace(spaceId: string, videoId?: string) {
  if (!spaces.some((s) => s.id === spaceId)) return;
  try {
    await setActiveSpaceId(spaceId);
  } catch {
    showToast('Could not switch Space. Refresh the Library and try again.');
    return;
  }
  selectSpace(spaceId);
  statusFilter = 'all';
  cardKindFilter = 'all';
  readerTab = 'brief';
  const sp = curSpace();
  if (sp.mode !== 'full' && currentView === 'vault') currentView = 'library';
  selectedVideoId = videoId ?? spaceEntries(sp.id)[0]?.videoId ?? null;
  if (videoId) currentView = 'library';
  syncSpaceChrome();
  switchView(currentView);
  showToast(`Space: ${sp.name} (${sp.mode === 'full' ? 'Full' : 'Simple'})`);
}

function switchView(view: StudioView) {
  const sp = curSpace();
  if (sp.mode !== 'full' && view === 'vault') view = 'library';
  closeRadar?.();
  closeRadar = undefined;
  closeDiscovery?.();
  closeDiscovery = undefined;
  closeMorning?.();
  closeMorning = undefined;
  currentView = view;
  if (view === 'discovery' || view === 'morning' || ['#discovery', '#morning'].includes(location.hash)) {
    history.replaceState(null, '', '#' + view);
  }

  const headers: Record<StudioView, [string, string]> = {
    library: [
      'Inbox & Brief',
      sp.mode === 'full'
        ? 'W Want · D Watched · T TL;DR · Full Dev Brief with stance, Mermaid & cards'
        : `W Want · D Watched · T TL;DR · Clean summary & notes for ${sp.name}`,
    ],
    morning: ['Morning brief', 'Discovery · ' + sp.name],
    discovery: ['Discovery', 'Channel snapshot · Decisions in ' + sp.name],
    radar: ['Radar', 'YouTube tabs + Discovery · ' + sp.name],
    cards: [sp.cardsTabName, `Isolated to ${sp.name} · Exports to ${sp.exportName}`],
    vault: ['Diagrams & Slides Vault', 'Local HD frame photos paired with searchable OCR & Mermaid'],
    ask: [`Ask ${sp.name}`, `Stance-aware RAG scoped to ${sp.name}`],
    focus: [`Work Mode & Junk (${sp.name})`, 'Hide distractions on YouTube · Skip fake hooks while keeping good jokes'],
    routes: ['AI Routes & Local Nodes', 'Per-task model routing (OpenRouter / DeepSeek / Ollama / separate SVG route)'],
  };

  document.querySelectorAll<HTMLElement>('.view-wrap').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${view}`);
  });
  document.querySelectorAll<HTMLButtonElement>('.nav-btn[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  const titleEl = document.getElementById('stage-title');
  const subEl = document.getElementById('stage-sub');
  if (titleEl) titleEl.textContent = headers[view][0];
  if (subEl) subEl.textContent = headers[view][1];

  if (view === 'library') renderLibrary();
  else if (view === 'morning') closeMorning = mountChannelMorning(document.getElementById('morning-root')!, sp.id, () => switchView('discovery'));
  else if (view === 'discovery') closeDiscovery = mountChannel(document.getElementById('discovery-root')!, sp.id);
  else if (view === 'radar') {
    closeRadar = mountRadar(document.getElementById('radar-live')!, sp.id);
    const demo = document.querySelector<HTMLDetailsElement>('#radar-lab')!;
    demo.ontoggle = () => { if (demo.open) renderRadarDemo(sp.id); };
    if (demo.open) renderRadarDemo(sp.id);
  }
  else if (view === 'cards') renderCards();
  else if (view === 'vault') void renderVault();
  else if (view === 'ask') renderAsk();
  else if (view === 'focus') renderFocusView();
  else if (view === 'routes') renderRoutesView();
}

async function cycleWatchStatus(entry: KnowledgeEntry) {
  const cur = normalizeWatchStatus(entry.watchStatus);
  const next: WatchStatus = WATCH_STATUSES[(WATCH_STATUSES.indexOf(cur) + 1) % WATCH_STATUSES.length]!;
  await setWatchStatus(entry, next);
}

async function setWatchStatus(entry: KnowledgeEntry, next: WatchStatus) {
  try {
    const result = await sendMsg<{ ok: boolean; entry?: KnowledgeEntry }>({
      type: 'KB_SET_WATCH_STATUS', videoId: entry.videoId, watchStatus: next,
    });
    if (!result.ok || result.entry?.videoId !== entry.videoId) throw new Error('Watch update failed');
    entry.watchStatus = result.entry.watchStatus;
    entry.watchedPercent = result.entry.watchedPercent;
    entry.watchedSec = result.entry.watchedSec;
    if (currentView === 'library') renderLibrary();
    showToast(`Marked as ${STATUS_LABEL[next]}`);
  } catch {
    showToast('Could not update watch status');
  }
}

function renderLibrary() {
  const sp = curSpace();
  const splitEl = document.getElementById('lib-split');
  const readerEl = document.getElementById('reader-pane');
  if (splitEl) splitEl.className = `lib-split ${layoutMode === 'grid' ? 'grid-full' : ''}`;
  if (readerEl) readerEl.style.display = layoutMode === 'grid' ? 'none' : 'flex';

  const pool = spaceEntries(sp.id);
  const counts: Record<'all' | WatchStatus, number> = {
    all: pool.length,
    want: 0,
    unwatched: 0,
    watched: 0,
    tldr_only: 0,
  };
  for (const e of pool) counts[normalizeWatchStatus(e.watchStatus)] += 1;

  const statusSeg = document.getElementById('status-seg');
  if (statusSeg) {
    statusSeg.innerHTML = (['all', 'want', 'unwatched', 'watched', 'tldr_only'] as const)
      .map(
        (k) =>
          `<button type="button" class="seg-btn ${statusFilter === k ? 'active' : ''}" data-sf="${k}">${
            k === 'all' ? `All (${counts.all})` : `${STATUS_LABEL[k]} ${counts[k]}`
          }</button>`
      )
      .join('');
    statusSeg.querySelectorAll<HTMLButtonElement>('[data-sf]').forEach((b) => {
      b.onclick = () => {
        statusFilter = (b.dataset.sf as 'all' | WatchStatus) || 'all';
        renderLibrary();
      };
    });
  }

  const list = pool.filter((e) => statusFilter === 'all' || normalizeWatchStatus(e.watchStatus) === statusFilter);
  const listEl = document.getElementById('video-list');
  if (!listEl) return;

  if (list.length === 0) {
    listEl.innerHTML = `<div class="empty-state">No videos in <strong>${esc(sp.name)}</strong> yet.<br/>Analyze or save a YouTube video, or move an existing video into this Space.</div>`;
    if (readerEl) {
      readerEl.innerHTML = `<div class="empty-state">Clean isolated Space ready for ${esc(sp.name)}.</div>`;
    }
    return;
  }

  if (!list.some((e) => e.videoId === selectedVideoId)) {
    selectedVideoId = list[0]!.videoId;
  }

  listEl.innerHTML = list
    .map((e) => {
      const st = normalizeWatchStatus(e.watchStatus);
      const pct = Math.max(0, Math.min(100, Math.round(e.watchedPercent ?? 0)));
      const dur = formatTimestamp(e.durationSec || 0);
      const stanceMeta = e.stance ? STANCE_META[e.stance] : null;
      const stanceCls =
        e.stance === 'adopt'
          ? 'watched'
          : e.stance === 'disagree'
            ? 'rose'
            : e.stance === 'caveat'
              ? 'blue'
              : 'want';
      const cardCount = (e.knowledgeCards ?? []).length;
      const snapCount = sanitizeFrameArtifacts(e.frameArtifacts).length;
      return `
        <div class="vrow is-${st} ${e.videoId === selectedVideoId && layoutMode === 'split' ? 'selected' : ''}" data-vid="${esc(e.videoId)}">
          <div class="vrow-thumb">
            <img src="${ytThumbUrl(e.videoId)}" alt="" loading="lazy" />
            <span class="thumb-dur mono">${esc(dur)}</span>
            ${pct > 0 ? `<span class="thumb-prog"><span style="width:${pct}%"></span></span>` : ''}
          </div>
          <div class="vrow-body">
            <div class="vrow-title">${esc(e.title)}</div>
            <div class="vrow-meta">
              <span>${esc(e.channelName)}</span>
              <span>·</span>
              <span>${e.chapters.length} ch</span>
              ${cardCount ? `<span>·</span><span>${cardCount} cards</span>` : ''}
              ${snapCount ? `<span>·</span><span>${snapCount} snaps</span>` : ''}
            </div>
            <div class="vrow-foot">
              <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap">
                <button type="button" class="pill clickable ${STATUS_CLASS[st]}" data-cycle-st="${esc(e.videoId)}">${STATUS_LABEL[st]}</button>
                ${stanceMeta ? `<span class="pill ${stanceCls}">${esc(stanceMeta.label)}</span>` : ''}
              </div>
              <span class="mono" style="font-size:10.5px;color:var(--muted)">${e.stance === 'exclude' ? 'RAG 0x' : `${pct}%`}</span>
            </div>
          </div>
        </div>`;
    })
    .join('');

  listEl.querySelectorAll<HTMLElement>('.vrow[data-vid]').forEach((row) => {
    row.onclick = () => {
      selectedVideoId = row.dataset.vid || null;
      if (layoutMode === 'grid') {
        layoutMode = 'split';
        document.querySelectorAll<HTMLButtonElement>('#mode-seg .seg-btn').forEach((b) => {
          b.classList.toggle('active', b.dataset.lmode === 'split');
        });
      }
      renderLibrary();
    };
  });

  listEl.querySelectorAll<HTMLButtonElement>('[data-cycle-st]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const entry = entries.find((x) => x.videoId === btn.dataset.cycleSt);
      if (entry) void cycleWatchStatus(entry);
    };
  });

  renderReader();
}

function renderReader() {
  if (layoutMode === 'grid') return;
  const pane = document.getElementById('reader-pane');
  const sp = curSpace();
  const isFull = sp.mode === 'full';
  const entry = entries.find((e) => e.videoId === selectedVideoId);
  if (!pane || !entry) return;

  const st = normalizeWatchStatus(entry.watchStatus);
  const artifacts = sanitizeFrameArtifacts(entry.frameArtifacts);
  const cards = entry.knowledgeCards ?? [];
  const stanceMeta = entry.stance ? STANCE_META[entry.stance] : null;
  const currentSpaceId = assignedSpaceId(entry, spaces);
  const placeholder = currentSpaceId === null ? '<option value="" selected disabled>Space unavailable · Choose a Space</option>' : '';
  const spaceOpts = placeholder + spaces
    .filter(s => s.id !== 'all')
    .map((s) => `<option value="${esc(s.id)}" ${currentSpaceId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`)
    .join('');

  let bodyHtml = '';
  if (readerTab === 'brief') {
    bodyHtml = `
      <div class="box-card ${entry.stance === 'disagree' ? 'stance-disagree' : entry.stance === 'adopt' ? 'stance-adopt' : ''}">
        <div class="reader-head-row">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong style="font-size:12px">My Opinion / Stance</strong>
            <span class="mono" style="font-size:10.5px;color:var(--subtle)">${esc(stanceMeta ? stanceMeta.ragHint : 'Unrated · default RAG weight')}</span>
          </div>
          <div class="seg-group" id="stance-seg">
            ${(['adopt', 'caveat', 'disagree', 'exclude'] as const)
              .map(
                (k) =>
                  `<button type="button" class="seg-btn ${entry.stance === k ? 'active' : ''}" data-stance="${k}">${esc(STANCE_META[k].label)}</button>`
              )
              .join('')}
          </div>
        </div>
        <div style="display:flex;gap:7px">
          <input id="my-take-input" type="text" class="select-sm" value="${esc(entry.myTake ?? '')}" placeholder="Why do you agree or disagree? (600 characters max)" aria-label="Opinion note, 600 characters max" />
          <button id="save-take-btn" type="button" class="btn btn-sm">Save Note</button>
          ${entry.stance === 'disagree' ? '<button id="save-counter-rule-btn" type="button" class="btn btn-sm">Save Counter-Rule</button>' : ''}
        </div>
      </div>

      <div>
        <div class="sec-head"><h4>Summary</h4></div>
        <div class="${sp.id === 'mindset' ? 'quote-box' : 'brief-box'}">${esc(entry.tldr || 'No summary yet.')}</div>
      </div>

      <div>
        <div class="sec-head">
          <h4>Saved ${esc(sp.cardsTabName)} (${cards.length})</h4>
          <div style="display:flex;gap:6px;align-items:center">
            <button id="reader-auto-cards-btn" type="button" class="btn btn-sm">Auto-Extract Cards</button>
            <button id="reader-add-card-btn" type="button" class="btn btn-ghost btn-sm">+ Add Card</button>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${
            cards.length > 0
              ? cards
                  .map((c) => {
                    const isMm = isMermaidSource(c.code);
                    const showRaw = Boolean(cardShowCode[c.id]);
                    return `
                    <div class="rule-chip">
                      <span class="rule-tag ${c.kind}">${esc(sp.kindLabels[c.kind] ?? 'Note')}</span>
                      <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                          <strong>${esc(c.title)}</strong>
                          ${
                            isMm
                              ? `<div class="seg-group"><button type="button" class="seg-btn ${!showRaw ? 'active' : ''}" data-mm-toggle="${esc(c.id)}" data-mm-raw="0">Preview</button><button type="button" class="seg-btn ${showRaw ? 'active' : ''}" data-mm-toggle="${esc(c.id)}" data-mm-raw="1">Code</button></div>`
                              : ''
                          }
                        </div>
                        <div style="color:var(--muted);font-size:12.5px">${esc(c.body)}</div>
                        ${
                          c.code && isFull
                            ? isMm && !showRaw
                              ? renderMermaidMiniSvg(c.code, sp.color)
                              : `<pre class="code-block">${esc(c.code)}</pre>`
                            : ''
                        }
                      </div>
                    </div>`;
                  })
                  .join('')
              : `<div class="subtle-note">No cards saved from this video yet. Promote any takeaway below or click + Add Card.</div>`
          }
        </div>
      </div>

      <div>
        <div class="sec-head"><h4>Key Takeaways (${entry.keyTakeaways.length})</h4></div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${entry.keyTakeaways
            .map(
              (t, idx) => `
            <div class="rule-chip">
              <span class="ts-tag">${esc(formatTimestamp(t.timestampSec))}</span>
              <div style="flex:1;color:var(--fg-2)">${esc(t.text)}</div>
              <button type="button" class="btn btn-ghost btn-sm" data-promote-tk="${idx}">+ Save Card</button>
            </div>`
            )
            .join('')}
        </div>
      </div>
    `;
  } else if (readerTab === 'visuals') {
    bodyHtml = artifacts.length
      ? `<div style="display:flex;flex-direction:column;gap:12px">${artifacts
          .map(
            (a) => `
          <div class="vnote-card">
            <div class="vnote-preview" data-open-lb="${esc(entry.videoId)}::${esc(a.id)}">
              <img data-thumb-id="${esc(a.id)}" data-thumb-vid="${esc(entry.videoId)}" alt="" style="display:none" />
              <span class="subtle-note" data-thumb-fb="${esc(a.id)}">${esc(a.kind.toUpperCase())} @ ${esc(formatTimestamp(a.timeSec))}</span>
              <span class="vnote-mode-tag">${esc(a.kind)} · ${esc(formatTimestamp(a.timeSec))}</span>
            </div>
            <div class="vnote-body">
              <div class="reader-head-row">
                <strong>${esc(a.summary || 'Captured frame')}</strong>
                <button type="button" class="btn btn-sm" data-gen-mermaid="${esc(entry.videoId)}::${esc(a.id)}">${isMermaidSource(a.text) ? 'Regenerate Mermaid' : 'Generate Mermaid'}</button>
              </div>
              ${isMermaidSource(a.text) ? renderMermaidMiniSvg(a.text, sp.color) : `<pre class="code-block">${esc(a.text.slice(0, 420))}</pre>`}
            </div>
          </div>`
          )
          .join('')}</div>`
      : `<div class="brief-box">No snapped frames saved for this video yet. Press Alt+V on YouTube or use Snap frame to capture slides.</div>`;
  } else {
    bodyHtml = `<div style="display:flex;flex-direction:column;gap:7px">${entry.chapters
      .map(
        (c) => `
        <a class="chap-item" href="https://www.youtube.com/watch?v=${encodeURIComponent(entry.videoId)}&t=${Math.floor(c.startTime)}s" target="_blank" rel="noopener noreferrer">
          <span class="ts-tag">${esc(formatTimestamp(c.startTime))}</span>
          <span style="flex:1;min-width:0">
            <div style="font-weight:620;font-size:13px">${esc(c.title)}</div>
            ${c.summary ? `<div style="font-size:11.5px;color:var(--muted)">${esc(c.summary)}</div>` : ''}
          </span>
          ${c.relevance === 'must_watch' ? '<span class="pill watched">Core</span>' : ''}
        </a>`
      )
      .join('')}</div>`;
  }

  pane.innerHTML = `
    <div class="reader-top">
      <div class="reader-head-row">
        <span style="font-size:12px;color:var(--muted)">${esc(entry.channelName)} · <span class="mono">${esc(formatTimestamp(entry.durationSec))}</span></span>
        <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap">
          <select id="reader-space-select" class="select-sm" style="width:auto" aria-label="Move video to Space">${spaceOpts}</select>
          <button id="reader-export-btn" type="button" class="btn btn-sm">Export</button>
          <button id="reader-status-btn" type="button" class="pill clickable ${STATUS_CLASS[st]}">${STATUS_LABEL[st]}</button>
          <a class="btn btn-primary btn-sm" href="https://www.youtube.com/watch?v=${encodeURIComponent(entry.videoId)}&t=${Math.floor(entry.watchedSec || 0)}s" target="_blank" rel="noopener noreferrer">Open Video</a>
        </div>
      </div>
      <h2 class="reader-title">${esc(entry.title)}</h2>
      <div class="reader-tabs">
        <button type="button" class="rtab ${readerTab === 'brief' ? 'active' : ''}" data-rt="brief">${isFull ? 'Brief & Rules' : 'Summary & Notes'}</button>
        ${isFull ? `<button type="button" class="rtab ${readerTab === 'visuals' ? 'active' : ''}" data-rt="visuals">Slides &amp; Diagrams <span class="nav-count">${artifacts.length}</span></button>` : ''}
        <button type="button" class="rtab ${readerTab === 'chapters' ? 'active' : ''}" data-rt="chapters">Chapters <span class="nav-count">${entry.chapters.length}</span></button>
      </div>
    </div>
    <div class="reader-body"><div class="reader-inner">${bodyHtml}</div></div>
  `;

  pane.querySelector<HTMLButtonElement>('#reader-status-btn')?.addEventListener('click', () => void cycleWatchStatus(entry));
  pane.querySelector<HTMLButtonElement>('#reader-export-btn')?.addEventListener('click', () => openExportModal(entry));
  pane.querySelector<HTMLSelectElement>('#reader-space-select')?.addEventListener('change', async (ev) => {
    const select = ev.currentTarget as HTMLSelectElement;
    const spaceId = select.value;
    select.disabled = true;
    try {
      const result = await sendMsg<{ ok: boolean; entry?: KnowledgeEntry }>({
        type: 'KB_SET_SPACE', videoId: entry.videoId, spaceId, expectedSpaceId: spaceEditPrecondition(entry),
      });
      if (!result.ok || result.entry?.spaceId !== spaceId) throw new Error('Space unavailable.');
      entry.spaceId = spaceId;
      syncSpaceChrome();
      if (currentView === 'library') renderLibrary();
      showToast(`Moved to ${spaces.find(s => s.id === spaceId)?.name ?? spaceId}`);
    } catch {
      select.value = currentSpaceId ?? '';
      showToast('Could not confirm the move. Refresh the Library and choose a Space again.');
    } finally {
      select.disabled = false;
    }
  });
  pane.querySelectorAll<HTMLButtonElement>('.rtab').forEach((b) => {
    b.onclick = () => {
      readerTab = (b.dataset.rt as 'brief' | 'visuals' | 'chapters') || 'brief';
      renderReader();
    };
  });

  const takeEl = pane.querySelector<HTMLInputElement>('#my-take-input');
  const saveTake = pane.querySelector<HTMLButtonElement>('#save-take-btn');
  const stanceButtons = pane.querySelectorAll<HTMLButtonElement>('[data-stance]');
  const setOpinionBusy = (busy: boolean) => {
    stanceButtons.forEach(button => { button.disabled = busy; });
    if (saveTake) saveTake.disabled = busy;
    if (takeEl) takeEl.readOnly = busy;
  };
  type OpinionResult = { ok?: boolean; entry?: KnowledgeEntry; error?: string };
  stanceButtons.forEach((b) => {
    b.onclick = async () => {
      const picked = b.dataset.stance as VideoStance;
      const nextStance = entry.stance === picked ? undefined : picked;
      const draft = takeEl?.value;
      const dirty = draft !== undefined && draft !== (entry.myTake ?? '');
      setOpinionBusy(true);
      try {
        const res = await sendMsg<OpinionResult>({ type: 'KB_SET_STANCE', videoId: entry.videoId, stance: nextStance });
        if (!res.ok || !res.entry) return showToast(res.error || 'Could not save stance');
        entry.stance = res.entry.stance;
        // Keep the draft and its original comparison value together.
        if (!dirty) entry.myTake = res.entry.myTake;
        if (selectedVideoId === entry.videoId && b.isConnected) {
          renderLibrary();
          const input = pane.querySelector<HTMLInputElement>('#my-take-input');
          if (dirty && input) input.value = draft;
        }
        showToast(nextStance ? `Stance: ${STANCE_META[nextStance].label}` : 'Stance cleared');
      } catch {
        showToast('Could not save stance');
      } finally {
        setOpinionBusy(false);
      }
    };
  });

  saveTake?.addEventListener('click', async () => {
    if (!takeEl) return;
    const myTake = takeEl.value.trim();
    if (myTake.length > 600) return showToast('Note exceeds 600 characters. Shorten it before saving.');
    setOpinionBusy(true);
    try {
      const res = await sendMsg<OpinionResult>({
        type: 'KB_SET_STANCE', videoId: entry.videoId, myTake, expectedMyTake: entry.myTake ?? '',
      });
      if (!res.ok || !res.entry) return showToast(res.error || 'Could not save opinion note');
      entry.myTake = res.entry.myTake;
      takeEl.value = entry.myTake ?? '';
      showToast('Saved opinion note');
    } catch {
      showToast('Could not save opinion note');
    } finally {
      setOpinionBusy(false);
    }
  });

  pane.querySelector<HTMLButtonElement>('#save-counter-rule-btn')?.addEventListener('click', async () => {
    const takeEl = pane.querySelector<HTMLInputElement>('#my-take-input');
    const card: KnowledgeCard = {
      id: `card_${Date.now()}`,
      kind: 't2',
      title: `Disagree: ${entry.title.slice(0, 64)}`,
      body: takeEl?.value.trim() || 'Rejected thesis — do not adopt.',
      ts: formatTimestamp(entry.watchedSec || 0),
      createdAt: Date.now(),
    };
    entry.knowledgeCards = [card, ...(entry.knowledgeCards ?? [])];
    await sendMsg({ type: 'KB_SAVE_CARD', videoId: entry.videoId, card }).catch(() => {});
    syncSpaceChrome();
    renderReader();
    showToast(`Saved Counter-Rule to ${sp.cardsTabName}`);
  });

  pane.querySelector<HTMLButtonElement>('#reader-add-card-btn')?.addEventListener('click', () => openNewCardModal(entry.videoId));
  pane.querySelector<HTMLButtonElement>('#reader-auto-cards-btn')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Extracting...';
    try {
      const res = await sendMsg<{ ok?: boolean; added?: number; entry?: KnowledgeEntry; error?: string }>({
        type: 'KB_EXTRACT_CARDS',
        videoId: entry.videoId,
      });
      if (!res?.ok || !res.entry) {
        showToast(res?.error || 'Could not extract cards');
        return;
      }
      entries = entries.map((e) => (e.videoId === res.entry!.videoId ? res.entry! : e));
      syncSpaceChrome();
      renderReader();
      showToast(`Extracted ${res.added ?? 0} card(s) into ${sp.cardsTabName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Card extraction failed');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Auto-Extract Cards';
    }
  });

  pane.querySelectorAll<HTMLButtonElement>('[data-promote-tk]').forEach((btn) => {
    btn.onclick = async () => {
      const tk = entry.keyTakeaways[Number(btn.dataset.promoteTk)];
      if (!tk) return;
      const card: KnowledgeCard = {
        id: `card_${Date.now()}`,
        kind: entry.stance === 'disagree' ? 't2' : 't1',
        title: tk.text.slice(0, 72),
        body: tk.text,
        ts: formatTimestamp(tk.timestampSec),
        createdAt: Date.now(),
      };
      entry.knowledgeCards = [card, ...(entry.knowledgeCards ?? [])];
      await sendMsg({ type: 'KB_SAVE_CARD', videoId: entry.videoId, card }).catch(() => {});
      syncSpaceChrome();
      renderReader();
      showToast(`Saved to ${sp.cardsTabName}`);
    };
  });

  pane.querySelectorAll<HTMLButtonElement>('[data-mm-toggle]').forEach((btn) => {
    btn.onclick = () => {
      cardShowCode[btn.dataset.mmToggle!] = btn.dataset.mmRaw === '1';
      renderReader();
    };
  });

  if (readerTab === 'visuals') {
    hydrateThumbs(pane);
    pane.querySelectorAll<HTMLElement>('[data-open-lb]').forEach((el) => {
      el.onclick = () => {
        const [vid, aid] = (el.dataset.openLb || '').split('::');
        if (vid && aid) void openVisualLightbox(vid, aid);
      };
    });
    pane.querySelectorAll<HTMLButtonElement>('[data-gen-mermaid]').forEach((btn) => {
      btn.onclick = () => {
        const [vid, aid] = (btn.dataset.genMermaid || '').split('::');
        if (vid && aid) void runArtifactToMermaid(vid, aid, btn);
      };
    });
  }
}

function renderCards() {
  const sp = curSpace();
  const isFull = sp.mode === 'full';
  const exportBtn = document.getElementById('export-space-btn');
  if (exportBtn) exportBtn.textContent = `Export ${sp.exportName}`;

  const seg = document.getElementById('card-kind-seg');
  if (seg) {
    seg.innerHTML =
      `<button type="button" class="seg-btn ${cardKindFilter === 'all' ? 'active' : ''}" data-ck="all">All</button>` +
      (Object.entries(sp.kindLabels) as Array<[KnowledgeCardKind, string]>)
        .map(
          ([k, lbl]) =>
            `<button type="button" class="seg-btn ${cardKindFilter === k ? 'active' : ''}" data-ck="${k}">${esc(lbl)}</button>`
        )
        .join('');
    seg.querySelectorAll<HTMLButtonElement>('[data-ck]').forEach((b) => {
      b.onclick = () => {
        cardKindFilter = (b.dataset.ck as 'all' | KnowledgeCardKind) || 'all';
        renderCards();
      };
    });
  }

  const items = collectSpaceCards(sp.id).filter(
    ({ card }) => cardKindFilter === 'all' || card.kind === cardKindFilter
  );
  const root = document.getElementById('cards-content');
  if (!root) return;

  if (items.length === 0) {
    root.innerHTML = `<div class="brief-box" style="margin-top:14px;text-align:center">No ${esc(sp.cardsTabName)} in <strong>${esc(sp.name)}</strong> yet. Click <strong>+ Add Card</strong> or promote any takeaway from Inbox &amp; Brief.</div>`;
    return;
  }

  root.innerHTML = `<div class="rule-grid">${items
    .map(({ entry, card }) => {
      const isMm = isMermaidSource(card.code);
      const showRaw = Boolean(cardShowCode[card.id]);
      return `
      <article class="box-card">
        <div class="reader-head-row">
          <span class="rule-tag ${card.kind}">${esc(sp.kindLabels[card.kind] ?? 'Note')}</span>
          <div style="display:flex;gap:5px;align-items:center">
            ${
              isMm
                ? `<div class="seg-group"><button type="button" class="seg-btn ${!showRaw ? 'active' : ''}" data-mmt="${esc(card.id)}" data-mmv="0">Preview</button><button type="button" class="seg-btn ${showRaw ? 'active' : ''}" data-mmt="${esc(card.id)}" data-mmv="1">Code</button></div>`
                : ''
            }
            <button type="button" class="btn btn-ghost btn-sm" data-del-card="${esc(entry.videoId)}::${esc(card.id)}">Remove</button>
          </div>
        </div>
        <strong style="font-size:14px">${esc(card.title)}</strong>
        <div style="font-size:12.5px;color:var(--muted)">${esc(card.body)}</div>
        ${
          card.code && (isFull || isMm)
            ? isMm && !showRaw
              ? renderMermaidMiniSvg(card.code, sp.color)
              : `<pre class="code-block">${esc(card.code)}</pre>`
            : ''
        }
        <div style="margin-top:auto;padding-top:6px;border-top:1px solid var(--border);display:flex;align-items:center;gap:6px">
          <span style="font-size:11px;color:var(--subtle)">Source:</span>
          <button type="button" class="pill clickable blue" data-jump-vid="${esc(entry.videoId)}">${esc(entry.channelName)}${card.ts ? ` · ${esc(card.ts)}` : ''}</button>
        </div>
      </article>`;
    })
    .join('')}</div>`;

  root.querySelectorAll<HTMLButtonElement>('[data-mmt]').forEach((b) => {
    b.onclick = () => {
      cardShowCode[b.dataset.mmt!] = b.dataset.mmv === '1';
      renderCards();
    };
  });
  root.querySelectorAll<HTMLButtonElement>('[data-jump-vid]').forEach((b) => {
    b.onclick = () => {
      selectedVideoId = b.dataset.jumpVid || null;
      switchView('library');
    };
  });
  root.querySelectorAll<HTMLButtonElement>('[data-del-card]').forEach((b) => {
    b.onclick = async () => {
      const [vid, cid] = (b.dataset.delCard || '').split('::');
      const entry = entries.find((e) => e.videoId === vid);
      if (!entry || !vid || !cid) return;
      entry.knowledgeCards = (entry.knowledgeCards ?? []).filter((c) => c.id !== cid);
      await sendMsg({ type: 'KB_DELETE_CARD', videoId: vid, cardId: cid }).catch(() => {});
      syncSpaceChrome();
      renderCards();
      showToast('Card removed');
    };
  });
}

function hydrateThumbs(container: ParentNode) {
  container.querySelectorAll<HTMLImageElement>('img[data-thumb-id]').forEach((img) => {
    const id = img.dataset.thumbId;
    const vid = img.dataset.thumbVid;
    if (!id) return;
    void resolveLocalThumb(id, vid).then((url) => {
      if (!url) return;
      img.src = url;
      img.style.display = 'block';
      const fb = container.querySelector<HTMLElement>(`[data-thumb-fb="${CSS.escape(id)}"]`);
      if (fb) fb.style.display = 'none';
    });
  });
}

async function runArtifactToMermaid(
  videoId: string,
  artifactId: string,
  btn?: HTMLButtonElement | null,
  reopenLightbox = false
) {
  const prevText = btn?.textContent ?? '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Generating...';
  }
  try {
    const res = await sendMsg<{ ok?: boolean; entry?: KnowledgeEntry; error?: string }>({
      type: 'FRAME_ARTIFACT_TO_MERMAID',
      videoId,
      artifactId,
    });
    if (!res?.ok || !res.entry) {
      showToast(res?.error || 'Could not generate Mermaid diagram');
      return;
    }
    entries = entries.map((e) => (e.videoId === res.entry!.videoId ? res.entry! : e));
    syncSpaceChrome();
    if (currentView === 'vault') void renderVault();
    else if (currentView === 'library') renderReader();
    showToast('Generated Mermaid diagram!');
    if (reopenLightbox) void openVisualLightbox(videoId, artifactId);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Diagram generation failed');
  } finally {
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = prevText || 'Generate Mermaid';
    }
  }
}

async function renderVault() {
  const sp = curSpace();
  const grid = document.getElementById('vault-grid');
  if (!grid) return;

  const visuals = collectSpaceVisuals(sp.id).filter(({ art }) => {
    if (vaultKindFilter === 'all') return true;
    if (vaultKindFilter === 'diagram') return art.kind === 'diagram' || isMermaidSource(art.text);
    if (vaultKindFilter === 'code') return art.kind === 'code' || art.kind === 'table';
    return art.kind === 'slide' || art.kind === 'other';
  });

  if (visuals.length === 0) {
    grid.innerHTML = `<div class="brief-box" style="grid-column:1/-1;text-align:center">No snapped frames or diagrams in <strong>${esc(sp.name)}</strong> yet. Use the Snap button on YouTube (Alt+V) to capture slides.</div>`;
    return;
  }

  grid.innerHTML = visuals
    .map(
      ({ entry, art }) => {
        const isMm = isMermaidSource(art.text);
        return `
      <article class="vnote-card">
        <div class="vnote-preview" data-open-lb="${esc(entry.videoId)}::${esc(art.id)}">
          <img data-thumb-id="${esc(art.id)}" data-thumb-vid="${esc(entry.videoId)}" alt="" style="display:none" />
          <div data-thumb-fb="${esc(art.id)}" style="width:100%;padding:8px">
            ${isMm ? renderMermaidMiniSvg(art.text, sp.color) : `<span class="subtle-note">${esc(art.kind.toUpperCase())} @ ${esc(formatTimestamp(art.timeSec))}</span>`}
          </div>
          <span class="vnote-mode-tag">${esc(art.kind)} · ${esc(formatTimestamp(art.timeSec))}</span>
        </div>
        <div class="vnote-body">
          <strong style="font-size:13px">${esc(art.summary || entry.title)}</strong>
          <div class="vrow-meta"><span>${esc(entry.title)}</span><span>·</span><span class="mono">${esc(formatTimestamp(art.timeSec))}</span></div>
          <pre class="code-block" style="max-height:80px;overflow:hidden">${esc(art.text.slice(0, 260))}</pre>
          <div class="reader-head-row" style="margin-top:auto;flex-wrap:wrap;gap:6px">
            <button type="button" class="btn btn-sm" data-gen-mermaid="${esc(entry.videoId)}::${esc(art.id)}">${isMm ? 'Regen Mermaid' : 'Generate Mermaid'}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-open-lb="${esc(entry.videoId)}::${esc(art.id)}">Inspect</button>
            <button type="button" class="btn btn-ghost btn-sm" data-jump-vid="${esc(entry.videoId)}">Open Talk</button>
          </div>
        </div>
      </article>`;
      }
    )
    .join('');

  hydrateThumbs(grid);
  grid.querySelectorAll<HTMLElement>('[data-open-lb]').forEach((el) => {
    el.onclick = () => {
      const [vid, aid] = (el.dataset.openLb || '').split('::');
      if (vid && aid) void openVisualLightbox(vid, aid);
    };
  });
  grid.querySelectorAll<HTMLButtonElement>('[data-gen-mermaid]').forEach((b) => {
    b.onclick = () => {
      const [vid, aid] = (b.dataset.genMermaid || '').split('::');
      if (vid && aid) void runArtifactToMermaid(vid, aid, b);
    };
  });
  grid.querySelectorAll<HTMLButtonElement>('[data-jump-vid]').forEach((b) => {
    b.onclick = () => {
      selectedVideoId = b.dataset.jumpVid || null;
      switchView('library');
    };
  });
}

async function openVisualLightbox(videoId: string, artifactId: string) {
  const entry = entries.find((e) => e.videoId === videoId);
  const art = sanitizeFrameArtifacts(entry?.frameArtifacts).find((a) => a.id === artifactId);
  const box = document.getElementById('lightbox-content');
  if (!entry || !art || !box) return;
  const thumb = await resolveLocalThumb(art.id, entry.videoId);
  const hasMermaid = isMermaidSource(art.text);
  let mode: 'photo' | 'diagram' = hasMermaid ? 'diagram' : 'photo';

  const draw = () => {
    box.innerHTML = `
      <div class="dialog-head">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <span class="pill blue">${esc(art.kind)} · ${esc(formatTimestamp(art.timeSec))}</span>
          <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(art.summary || entry.title)}</strong>
        </div>
        <div style="display:flex;gap:7px">
          ${
            hasMermaid
              ? `<div class="seg-group"><button type="button" class="seg-btn ${mode === 'diagram' ? 'active' : ''}" id="lb-diag">Vector SVG</button><button type="button" class="seg-btn ${mode === 'photo' ? 'active' : ''}" id="lb-raw">Original Frame</button></div>`
              : ''
          }
          <button type="button" class="btn btn-sm" id="lb-gen-mermaid">${hasMermaid ? 'Regen Mermaid' : 'Generate Mermaid'}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-close-modal="lightbox-backdrop">Close</button>
        </div>
      </div>
      <div class="dialog-body">
        ${
          mode === 'diagram' && hasMermaid
            ? renderMermaidMiniSvg(art.text, curSpace().color)
            : thumb
              ? `<img src="${thumb}" alt="" style="width:100%;border-radius:var(--r-md);border:1px solid var(--border)" />`
              : `<div class="brief-box">Local photo not stored on this browser profile (text &amp; OCR remain searchable below).</div>`
        }
        <div>
          <div class="sec-head">
            <h4>Extracted Text</h4>
            <button type="button" class="btn btn-ghost btn-sm" id="lb-copy-btn">Copy Text</button>
          </div>
          <pre class="code-block" style="max-height:220px;overflow:auto">${esc(art.text)}</pre>
        </div>
      </div>
    `;
    box.querySelector('#lb-diag')?.addEventListener('click', () => {
      mode = 'diagram';
      draw();
    });
    box.querySelector('#lb-raw')?.addEventListener('click', () => {
      mode = 'photo';
      draw();
    });
    box.querySelector<HTMLButtonElement>('#lb-gen-mermaid')?.addEventListener('click', (ev) => {
      void runArtifactToMermaid(entry.videoId, art.id, ev.currentTarget as HTMLButtonElement, true);
    });
    box.querySelector('#lb-copy-btn')?.addEventListener('click', () => {
      void navigator.clipboard?.writeText(art.text);
      showToast('Copied extracted text');
    });
    box.querySelectorAll<HTMLButtonElement>('[data-close-modal]').forEach((b) => {
      b.onclick = () => closeModal(b.dataset.closeModal!);
    });
  };
  draw();
  openModal('lightbox-backdrop');
}

function openLibraryVideo(videoId: string) {
  const entry = activeEntries().find((e) => e.videoId === videoId);
  if (!entry) {
    showToast('This source is no longer available.');
    return;
  }
  const id = resolveEntrySpaceId(entry, spaces);
  if (id !== activeSpaceId) {
    void switchSpace(id, videoId);
    return;
  }
  statusFilter = 'all';
  selectedVideoId = videoId;
  switchView('library');
}

function renderAsk() {
  const sp = curSpace();
  const bar = document.getElementById('ask-scope-bar');
  if (bar) {
    bar.innerHTML = `
      <span style="font-size:11.5px;color:var(--subtle);font-weight:600">RAG Scope:</span>
      <button type="button" class="pill clickable ${!askAllSpaces ? 'blue' : ''}" id="ask-only-sp">Only ${esc(sp.name)}</button>
      <button type="button" class="pill clickable ${askAllSpaces ? 'blue' : ''}" id="ask-all-sp">All Spaces</button>
      <span class="subtle-note" style="margin-left:auto">Excluded (Low Signal) videos are muted automatically</span>
    `;
    bar.querySelector('#ask-only-sp')?.addEventListener('click', () => {
      askAllSpaces = false;
      renderAsk();
    });
    bar.querySelector('#ask-all-sp')?.addEventListener('click', () => {
      askAllSpaces = true;
      renderAsk();
    });
  }
  const input = document.getElementById('ask-input') as HTMLInputElement | null;
  const scope = askAllSpaces ? null : sp.id;
  if (input) {
    input.placeholder = `Ask inside ${askAllSpaces ? 'all Spaces' : sp.name}...`;
    input.value = askDrafts.get(scope) ?? '';
  }

  const msgs = askHistory.get(scope) ?? [];
  const feed = document.getElementById('ask-feed');
  if (feed) {
    feed.innerHTML =
      msgs.length > 0
        ? msgs
            .map(
              (m) =>
                `<div class="ask-msg ${m.role}">${esc(m.text)}</div>`
            )
            .join('')
        : `<div class="brief-box">Ask any question across your saved videos in <strong>${askAllSpaces ? 'all Spaces' : esc(sp.name)}</strong>. Videos marked <strong>Adopt</strong> are prioritized, <strong>Disagree</strong> are treated strictly as counter-examples, and <strong>Low Signal</strong> are excluded.</div>`;
  }

  void renderAskSources();
}

let askPreview = 0;
async function renderAskSources() {
  const request = ++askPreview;
  const sp = curSpace();
  const scope = askAllSpaces ? null : sp.id;
  const msgs = askHistory.get(scope) ?? [];
  const lastAi = [...msgs].reverse().find((m) => m.role === 'ai');
  const sourcesEl = document.getElementById('ask-sources');
  if (!sourcesEl) return;
  let srcEntries = lastAi?.entries ?? [];
  if (!lastAi) {
    // A second tab can move a video or remove a Space after Studio loaded.
    sourcesEl.textContent = 'Checking eligible videos…';
    try {
      const [current, directory] = await Promise.all([
        getAllEntries(), scope === null ? spaces : readSpaceDirectory(scope),
      ]);
      if (request !== askPreview || currentView !== 'ask') return;
      if (!directory) throw new Error('Space unavailable.');
      entries = current;
      srcEntries = filterEntriesForSpaceAndStance(current, {
        spaceId: scope ?? undefined, spaces: directory,
      }).slice(0, 6);
    } catch {
      if (request === askPreview) sourcesEl.textContent = 'Could not verify available videos. Refresh the Library.';
      return;
    }
  }
  sourcesEl.innerHTML =
    `<div class="sec-head" style="margin:0"><h4>${lastAi ? 'Cited Sources' : `Eligible in ${askAllSpaces ? 'all Spaces' : esc(sp.name)}`} (${srcEntries.length})</h4></div>` +
    srcEntries
      .map(
        (e) => `
        <div class="src-card" data-jump-vid="${esc(e.videoId)}">
          <strong style="font-size:12.5px">${esc(e.title)}</strong>
          <span style="font-size:11px;color:var(--muted)">${esc(e.channelName)}${e.stance ? ` · ${esc(STANCE_META[e.stance].label)}` : ''}</span>
        </div>`
      )
      .join('');
  sourcesEl.querySelectorAll<HTMLElement>('[data-jump-vid]').forEach((el) => {
    el.onclick = () => {
      openLibraryVideo(el.dataset.jumpVid ?? '');
    };
  });
}

async function runAskQuery() {
  const input = document.getElementById('ask-input') as HTMLInputElement | null;
  const q = input?.value.trim() ?? '';
  if (!q) return;
  // Keep the response and citations with the request even if the UI switches scope.
  const scope = askAllSpaces ? null : curSpace().id;
  if (scope === 'all') {
    showToast('This Space ID is reserved. Choose another Space or explicitly select All Spaces.');
    return;
  }
  const messages = askHistory.get(scope) ?? [];
  askHistory.set(scope, messages);
  askDrafts.delete(scope);
  messages.push({ role: 'user', text: q });
  if (input) input.value = '';
  renderAsk();
  try {
    const res = await sendMsg<{ ok?: boolean; answer?: string; entries?: KnowledgeEntry[]; ragUsed?: boolean; error?: string }>({
      type: 'ASK_KB_API',
      question: q,
      spaceId: scope ?? 'all',
    });
    if (!res.ok || !res.answer) {
      throw new Error(res.error || 'AI engine returned no answer.');
    }
    messages.push({
      role: 'ai',
      text: res.answer,
      entries: res.entries ?? [],
      ragUsed: res.ragUsed,
    });
  } catch (err) {
    messages.push({
      role: 'ai',
      text: `Error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  renderAsk();
}

function renderFocusView() {
  const sp = curSpace();
  const root = document.getElementById('focus-root');
  if (!root) return;
  const focusMode: WorkFocusMode = settings.workFocusMode ?? 'off';
  const hideShorts = settings.focusHideShorts !== false;
  const junk: SmartJunkRules = {
    ...DEFAULT_SMART_JUNK_RULES,
    ...(settings.smartJunkRules ?? {}),
  };

  const junkRows: Array<{ key: keyof SmartJunkRules; label: string; desc: string }> = [
    {
      key: 'retentionHooks',
      label: 'Fake Retention Hooks',
      desc: 'Clickbait intros, "stay until #4", teased cliffhangers, and algorithm chatter.',
    },
    {
      key: 'sponsorPromo',
      label: 'Sponsors & Self-Promo',
      desc: 'Paid ad reads, course/newsletter plugs, and subscribe reminders.',
    },
    {
      key: 'boilerplateSetup',
      label: 'Boilerplate Setup & Version Filler',
      desc: 'Repetitive install steps or version changelogs you do not care about.',
    },
    {
      key: 'jokesHumor',
      label: 'Good Jokes & Speaker Personality',
      desc: 'Witty remarks and brief humor — kept by default so videos stay human.',
    },
    {
      key: 'tangents',
      label: 'Tangents & War Stories',
      desc: 'Side stories and extended examples — default to Suggest so you choose.',
    },
  ];

  root.innerHTML = `
    <div class="box-card">
      <div class="reader-head-row">
        <strong>Work / Learning Focus Mode (YouTube Cleaner)</strong>
        <span class="mono subtle-note">Opt-in · Toggle live on YouTube with Alt+W</span>
      </div>
      <div class="subtle-note">When active, uses <strong>${esc(sp.name)}</strong> topics to dim or collapse distracting homepage/sidebar cards (gaming, clickbait, off-topic recs) while keeping your Space crisp.</div>
      <div class="reader-head-row" style="flex-wrap:wrap;gap:10px">
        <div class="seg-group" id="focus-mode-seg">
          <button type="button" class="seg-btn ${focusMode === 'off' ? 'active' : ''}" data-fmode="off">Off</button>
          <button type="button" class="seg-btn ${focusMode === 'soft' ? 'active' : ''}" data-fmode="soft">Soft (Dim)</button>
          <button type="button" class="seg-btn ${focusMode === 'strict' ? 'active' : ''}" data-fmode="strict">Strict (Hide + Peek)</button>
        </div>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)">
          <input id="focus-hide-shorts-chk" type="checkbox" ${hideShorts ? 'checked' : ''} />
          Hide YouTube Shorts shelves when Work Mode is active
        </label>
      </div>
    </div>

    <div class="box-card">
      <div class="reader-head-row">
        <strong>Smart Junk vs Personality Filter</strong>
        <span class="mono subtle-note">Never blindly skip good jokes</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${junkRows
          .map((row) => {
            const cur = junk[row.key];
            return `
            <div class="rule-chip" style="align-items:center">
              <div style="flex:1;min-width:0">
                <strong>${esc(row.label)}</strong>
                <div style="font-size:11.5px;color:var(--muted)">${esc(row.desc)}</div>
              </div>
              <div class="seg-group">
                <button type="button" class="seg-btn ${cur === 'skip' ? 'active' : ''}" data-jkey="${row.key}" data-jval="skip">Skip</button>
                <button type="button" class="seg-btn ${cur === 'suggest' ? 'active' : ''}" data-jkey="${row.key}" data-jval="suggest">Suggest?</button>
                <button type="button" class="seg-btn ${cur === 'keep' ? 'active' : ''}" data-jkey="${row.key}" data-jval="keep">Keep</button>
              </div>
            </div>`;
          })
          .join('')}
      </div>
    </div>

    <div class="box-card">
      <div class="reader-head-row">
        <strong>Space Topics &amp; Custom Ignore Phrases for ${esc(sp.name)}</strong>
        <span class="mono subtle-note">Active Space allowlist &amp; blocklist</span>
      </div>
      <div class="grid-2">
        <label class="field">
          <span class="field-lbl">Allow topics (comma-separated)</span>
          <input id="sp-allow-inp" type="text" class="select-sm" value="${esc(sp.allowTopics.join(', '))}" />
        </label>
        <label class="field">
          <span class="field-lbl">Block / dim distractions (comma-separated)</span>
          <input id="sp-block-inp" type="text" class="select-sm" value="${esc(sp.blockTopics.join(', '))}" />
        </label>
      </div>
      <label class="field">
        <span class="field-lbl">Custom Deep Scan ignore phrases for ${esc(sp.name)} (comma-separated)</span>
        <input id="sp-ignore-inp" type="text" class="select-sm" value="${esc(sp.customIgnores.join(', '))}" />
      </label>
      <div class="row-end">
        <button id="save-space-focus-btn" type="button" class="btn btn-primary btn-sm">Save Space Filter Rules</button>
      </div>
    </div>
  `;

  root.querySelectorAll<HTMLButtonElement>('[data-fmode]').forEach((btn) => {
    btn.onclick = async () => {
      const next = (btn.dataset.fmode as WorkFocusMode) || 'off';
      settings = { ...settings, workFocusMode: next };
      await sendMsg({ type: 'SETTINGS_SAVE', settings: { workFocusMode: next } }).catch(() => {});
      syncSpaceChrome();
      renderFocusView();
      showToast(`Work Mode set to ${next.toUpperCase()}`);
    };
  });

  root.querySelector<HTMLInputElement>('#focus-hide-shorts-chk')?.addEventListener('change', async (e) => {
    const next = (e.target as HTMLInputElement).checked;
    settings = { ...settings, focusHideShorts: next };
    await sendMsg({ type: 'SETTINGS_SAVE', settings: { focusHideShorts: next } }).catch(() => {});
    showToast(next ? 'Shorts hidden in Work Mode' : 'Shorts kept in Work Mode');
  });

  root.querySelectorAll<HTMLButtonElement>('[data-jkey]').forEach((btn) => {
    btn.onclick = async () => {
      const key = btn.dataset.jkey as keyof SmartJunkRules;
      const val = btn.dataset.jval as JunkAction;
      const nextRules: SmartJunkRules = { ...junk, [key]: val };
      settings = { ...settings, smartJunkRules: nextRules };
      await sendMsg({ type: 'SETTINGS_SAVE', settings: { smartJunkRules: nextRules } }).catch(() => {});
      renderFocusView();
      showToast(`Updated ${key} -> ${val}`);
    };
  });

  root.querySelector('#save-space-focus-btn')?.addEventListener('click', async () => {
    const parseCsv = (id: string) =>
      ((root.querySelector(`#${id}`) as HTMLInputElement | null)?.value ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const updated = await updateSpace(sp.id, {
      allowTopics: parseCsv('sp-allow-inp'),
      blockTopics: parseCsv('sp-block-inp'),
      customIgnores: parseCsv('sp-ignore-inp'),
    });
    if (!updated.space) {
      showToast('This Space is no longer available. Refresh the Library.');
      return;
    }
    Object.assign(sp, updated.space);
    showToast(`Updated Focus rules for ${sp.name}`);
  });
}

function renderRoutesView() {
  const root = document.getElementById('routes-root');
  if (!root) return;
  const routing: AiRoutingConfig = settings.aiRouting ?? {};
  const nodes: CustomAiNode[] = routing.customNodes ?? [];
  const routes = routing.routes ?? {};

  const buildRouteSelectOptions = (slot: AiTaskSlot, requiresVision: boolean, cur?: TaskRouteOverride) => {
    const curVal = cur?.nodeId
      ? `node::${cur.nodeId}`
      : cur?.provider
        ? `prov::${cur.provider}::${cur.model ?? ''}::${cur.allowPaidOpenRouter ? 'paid' : 'std'}`
        : 'default';

    const presets: Array<{ value: string; label: string; provider?: string; model?: string; node?: CustomAiNode }> = [
      { value: 'default', label: `Default (${settings.apiProvider}: ${settings.apiModel || 'auto'})` },
      { value: 'prov::openrouter::openrouter/free::std', label: 'OpenRouter :free Auto-Chain', provider: 'openrouter', model: 'openrouter/free' },
      { value: 'prov::deepseek::deepseek-chat::std', label: 'DeepSeek V3 (deepseek-chat)', provider: 'deepseek', model: 'deepseek-chat' },
      { value: 'prov::deepseek::deepseek-reasoner::std', label: 'DeepSeek R1 (deepseek-reasoner)', provider: 'deepseek', model: 'deepseek-reasoner' },
      { value: 'prov::gemini::gemini-2.5-flash::std', label: 'Gemini 2.5 Flash (Vision + Text)', provider: 'gemini', model: 'gemini-2.5-flash' },
      { value: 'prov::gemini::gemini-2.5-pro::std', label: 'Gemini 2.5 Pro (Dense Diagrams / RAG)', provider: 'gemini', model: 'gemini-2.5-pro' },
      { value: 'prov::openrouter::anthropic/claude-sonnet-4::paid', label: 'OpenRouter · Claude Sonnet 4 (SVG Specialist · Paid)', provider: 'openrouter', model: 'anthropic/claude-sonnet-4' },
      { value: 'prov::openrouter::google/gemini-2.5-pro::paid', label: 'OpenRouter · Gemini 2.5 Pro (Paid)', provider: 'openrouter', model: 'google/gemini-2.5-pro' },
      ...nodes
        .filter((n) => n.enabled !== false)
        .map((n) => ({
          value: `node::${n.id}`,
          label: `Local Node · ${n.name} (${n.model})`,
          node: n,
        })),
    ];

    return presets
      .filter((p) => {
        if (!requiresVision || p.value === 'default') return true;
        if (p.node) return isVisionCapableModel('custom', p.node.model, p.node);
        return isVisionCapableModel(p.provider as ExtensionSettings['apiProvider'], p.model);
      })
      .map((p) => `<option value="${esc(p.value)}" ${curVal === p.value ? 'selected' : ''}>${esc(p.label)}</option>`)
      .join('');
  };

  root.innerHTML = `
    <div class="box-card">
      <div class="reader-head-row">
        <strong>Per-Task Multi-AI Routing Matrix</strong>
        <span class="mono subtle-note">Default engine: ${esc(settings.apiProvider)} (${esc(settings.apiModel || 'auto')})</span>
      </div>
      <div class="subtle-note">Assign a separate model per task (for example: OpenRouter :free or local Ollama for bulk chapters, and Claude Sonnet or Gemini Pro only when generating Vector Diagrams).</div>
      <div style="display:flex;flex-direction:column;gap:9px">
        ${AI_TASK_SLOTS.map((s) => {
          const cur = routes[s.slot];
          return `
          <div class="rule-chip" style="align-items:center">
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:center;gap:6px">
                <strong>${esc(s.label)}</strong>
                ${s.requiresVision ? '<span class="pill blue">Vision Only</span>' : ''}
              </div>
              <div style="font-size:11.5px;color:var(--muted)">${esc(s.hint)}</div>
            </div>
            <div style="width:310px;max-width:100%">
              <select class="select-sm" data-route-slot="${s.slot}" aria-label="${esc(s.label)} route">
                ${buildRouteSelectOptions(s.slot, s.requiresVision, cur)}
              </select>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>

    <div class="box-card">
      <div class="reader-head-row">
        <strong>Local / Tailscale Custom AI Nodes (Ollama, LM Studio, vLLM)</strong>
        <span class="mono subtle-note">800ms /models ping · Local-only AI blocks fallback if asleep</span>
      </div>
      <div class="subtle-note">Supports localhost, Tailscale IPs (100.x.y.z), MagicDNS (*.ts.net), private LAN, or HTTPS endpoints. Chrome asks permission only for the exact host you add.</div>
      <div style="display:grid;grid-template-columns:1fr 1.35fr 1fr 0.9fr auto auto;gap:8px;align-items:center">
        <input id="node-name-inp" type="text" class="select-sm" placeholder="Tailscale GPU / Ollama" />
        <input id="node-url-inp" type="text" class="select-sm mono" placeholder="http://100.x.y.z:11434/v1" />
        <input id="node-model-inp" type="text" class="select-sm mono" placeholder="qwen2.5:14b" />
        <input id="node-key-inp" type="password" autocomplete="off" class="select-sm mono" placeholder="API Key (optional)" />
        <label style="font-size:11.5px;display:inline-flex;align-items:center;gap:4px;white-space:nowrap">
          <input id="node-vision-chk" type="checkbox" /> Vision
        </label>
        <button id="add-node-btn" type="button" class="btn btn-primary btn-sm">Add Node</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${
          nodes.length > 0
            ? nodes
                .map((n) => {
                  const pState = nodePingState[n.id];
                  const permKnown = Object.prototype.hasOwnProperty.call(nodePermState, n.id);
                  const permOk = nodePermState[n.id];
                  const statusPill = pState?.checking
                    ? '<span class="pill">Pinging...</span>'
                    : pState?.res?.ok
                      ? `<span class="pill watched">Online · ${pState.res.latencyMs}ms (${pState.res.models.length} models)</span>`
                      : pState?.res
                        ? `<span class="pill disagree">Offline · check fallback policy</span>`
                        : permKnown
                          ? permOk
                            ? '<span class="pill blue">Access OK</span>'
                            : '<span class="pill want">Needs Access</span>'
                          : '';
                  const discovered = pState?.res?.ok ? pState.res.models : [];
                  return `
              <div class="rule-chip" style="flex-direction:column;align-items:stretch;gap:7px">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <div style="flex:1;min-width:200px">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                      <strong>${esc(n.name)}</strong>
                      <span class="mono" style="font-size:11px;color:var(--subtle)">${esc(n.baseUrl)}</span>
                      ${n.apiKey ? '<span class="pill">Key set</span>' : ''}
                      ${statusPill}
                    </div>
                    <div class="mono" style="font-size:11px;color:var(--muted)">Model: ${esc(n.model)}${n.supportsVision ? ' · Vision' : ''}</div>
                    ${pState?.res && !pState.res.ok && pState.res.error ? `<div style="font-size:11px;color:var(--subtle);margin-top:2px">${esc(pState.res.error)}</div>` : ''}
                  </div>
                  <div style="display:flex;align-items:center;gap:6px">
                    <button type="button" class="btn btn-sm" data-ping-node="${esc(n.id)}">${pState?.checking ? 'Pinging...' : 'Ping & Models'}</button>
                    <button type="button" class="btn btn-sm" data-toggle-node="${esc(n.id)}">${n.enabled === false ? 'Enable' : 'Disable'}</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-del-node="${esc(n.id)}">Remove</button>
                  </div>
                </div>
                ${
                  discovered.length > 0
                    ? `<div style="display:flex;align-items:center;gap:8px;padding-top:6px;border-top:1px solid var(--border)">
                        <span style="font-size:11px;color:var(--subtle);white-space:nowrap">Discovered models:</span>
                        <select class="select-sm mono" data-pick-model="${esc(n.id)}" style="max-width:340px" aria-label="Pick discovered model for ${esc(n.name)}">
                          ${discovered
                            .map((m) => `<option value="${esc(m)}" ${m === n.model ? 'selected' : ''}>${esc(m)}</option>`)
                            .join('')}
                        </select>
                      </div>`
                    : ''
                }
              </div>`;
                })
                .join('')
            : `<div class="subtle-note">No custom nodes added yet. Add Local Ollama (http://localhost:11434/v1) or a Tailscale GPU box (http://100.x.y.z:11434/v1) above.</div>`
        }
      </div>
    </div>
  `;

  const saveRouting = async (nextRouting: AiRoutingConfig, message: string) => {
    settings = { ...settings, aiRouting: nextRouting };
    await sendMsg({ type: 'SETTINGS_SAVE', settings: { aiRouting: nextRouting } }).catch(() => {});
    renderRoutesView();
    showToast(message);
  };

  root.querySelectorAll<HTMLSelectElement>('[data-route-slot]').forEach((sel) => {
    sel.onchange = () => {
      const slot = sel.dataset.routeSlot as AiTaskSlot;
      const val = sel.value;
      const nextRoutes = { ...(settings.aiRouting?.routes ?? {}) };
      if (val === 'default') {
        delete nextRoutes[slot];
      } else if (val.startsWith('node::')) {
        nextRoutes[slot] = { nodeId: val.slice(6) };
      } else if (val.startsWith('prov::')) {
        const [, provider, model, paidFlag] = val.split('::');
        nextRoutes[slot] = {
          provider: provider as ExtensionSettings['apiProvider'],
          model: model || undefined,
          allowPaidOpenRouter: paidFlag === 'paid',
        };
      }
      void saveRouting({ ...(settings.aiRouting ?? {}), routes: nextRoutes }, `Updated ${slot} route`);
    };
  });

  root.querySelector('#add-node-btn')?.addEventListener('click', async () => {
    const name = (root.querySelector('#node-name-inp') as HTMLInputElement).value.trim() || 'Local Ollama';
    const baseUrl = (root.querySelector('#node-url-inp') as HTMLInputElement).value.trim() || 'http://localhost:11434/v1';
    const model = (root.querySelector('#node-model-inp') as HTMLInputElement).value.trim() || 'qwen2.5:14b';
    const apiKey = (root.querySelector('#node-key-inp') as HTMLInputElement).value.trim();
    const supportsVision = (root.querySelector('#node-vision-chk') as HTMLInputElement).checked;
    const pattern = nodeOriginPatternForUrl(baseUrl);
    if (!pattern) {
      showToast('Invalid node URL (use https://, localhost, Tailscale 100.x / *.ts.net, or LAN)');
      return;
    }
    let granted = false;
    if (chrome.permissions?.request) {
      try {
        granted = await chrome.permissions.request({ origins: [pattern] });
      } catch {
        granted = false;
      }
    }
    const id = `node_${Date.now()}`;
    nodePermState[id] = granted;
    const nextNode: CustomAiNode = {
      id,
      name,
      baseUrl,
      model,
      supportsVision,
      ...(apiKey ? { apiKey } : {}),
      enabled: true,
    };
    const nextNodes = [...(settings.aiRouting?.customNodes ?? []), nextNode];
    await saveRouting(
      { ...(settings.aiRouting ?? {}), customNodes: nextNodes },
      granted ? `Added node: ${name} (access granted)` : `Added node: ${name} (click Ping to grant access)`
    );
  });

  root.querySelectorAll<HTMLButtonElement>('[data-ping-node]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.pingNode!;
      const node = (settings.aiRouting?.customNodes ?? []).find((n) => n.id === id);
      if (!node) return;
      const pattern = nodeOriginPatternForUrl(node.baseUrl);
      if (pattern && chrome.permissions?.request) {
        try {
          const granted = await chrome.permissions.request({ origins: [pattern] });
          nodePermState[id] = granted;
        } catch {
          // continue so stubbed E2E/unit environments still execute NODE_PING
        }
      }
      nodePingState[id] = { checking: true };
      renderRoutesView();
      const res = await sendMsg<NodePingResult>({
        type: 'NODE_PING',
        nodeId: node.id,
        baseUrl: node.baseUrl,
      }).catch((err) => ({
        ok: false,
        latencyMs: 0,
        models: [] as string[],
        error: err instanceof Error ? err.message : String(err),
      }));
      nodePingState[id] = { checking: false, res };
      if (res.ok) nodePermState[id] = true;
      renderRoutesView();
      showToast(
        res.ok
          ? `${node.name} online (${res.latencyMs}ms · ${res.models.length} models)`
          : `${node.name} unreachable. Local-only AI blocks fallback.`
      );
    };
  });

  root.querySelectorAll<HTMLSelectElement>('[data-pick-model]').forEach((sel) => {
    sel.onchange = () => {
      const id = sel.dataset.pickModel!;
      const picked = sel.value;
      const nextNodes = (settings.aiRouting?.customNodes ?? []).map((n) =>
        n.id === id ? { ...n, model: picked } : n
      );
      void saveRouting({ ...(settings.aiRouting ?? {}), customNodes: nextNodes }, `Selected model: ${picked}`);
    };
  });

  // Check stored host permissions asynchronously for nodes we haven't checked yet
  for (const n of nodes) {
    if (!Object.prototype.hasOwnProperty.call(nodePermState, n.id) && chrome.permissions?.contains) {
      const pattern = nodeOriginPatternForUrl(n.baseUrl);
      if (pattern) {
        void chrome.permissions
          .contains({ origins: [pattern] })
          .then((ok) => {
            if (nodePermState[n.id] !== ok) {
              nodePermState[n.id] = ok;
              if (currentView === 'routes') renderRoutesView();
            }
          })
          .catch(() => {});
      }
    }
  }

  root.querySelectorAll<HTMLButtonElement>('[data-toggle-node]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.toggleNode;
      const nextNodes = (settings.aiRouting?.customNodes ?? []).map((n) =>
        n.id === id ? { ...n, enabled: n.enabled === false ? true : false } : n
      );
      void saveRouting({ ...(settings.aiRouting ?? {}), customNodes: nextNodes }, 'Updated node state');
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-del-node]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.delNode;
      const nextNodes = (settings.aiRouting?.customNodes ?? []).filter((n) => n.id !== id);
      const nextRoutes = { ...(settings.aiRouting?.routes ?? {}) };
      for (const k of Object.keys(nextRoutes) as AiTaskSlot[]) {
        if (nextRoutes[k]?.nodeId === id) delete nextRoutes[k];
      }
      void saveRouting({ customNodes: nextNodes, routes: nextRoutes }, 'Removed custom node');
    };
  });
}

function openExportModal(video: KnowledgeEntry | null) {
  const sp = curSpace();
  const lines: string[] = [];
  if (video) {
    lines.push(`# ${video.title}`);
    lines.push(`Channel: ${video.channelName} · https://youtu.be/${video.videoId}`);
    if (video.stance) lines.push(`Stance: ${STANCE_META[video.stance].label}${video.myTake ? ` — ${video.myTake}` : ''}`);
    lines.push('', '## Summary', video.tldr || '');
    if ((video.knowledgeCards ?? []).length > 0) {
      lines.push('', `## ${sp.cardsTabName}`);
      for (const c of video.knowledgeCards ?? []) {
        lines.push(`- **${sp.kindLabels[c.kind] ?? 'Note'}**: ${c.title} — ${c.body}`);
        if (c.code) lines.push('```', c.code, '```');
      }
    }
  } else {
    lines.push(`# ${sp.name} — ${sp.exportName}`, '');
    for (const { entry, card } of collectSpaceCards(sp.id)) {
      lines.push(`- **[${sp.kindLabels[card.kind] ?? 'Note'}]** ${card.title}: ${card.body} (${entry.channelName}${card.ts ? ` @ ${card.ts}` : ''})`);
      if (card.code) lines.push('```', card.code, '```');
    }
  }
  const md = lines.join('\n');
  const box = document.getElementById('export-content');
  if (!box) return;
  box.innerHTML = `
    <div class="dialog-head">
      <strong>Export ${esc(video ? video.title.slice(0, 42) : sp.exportName)}</strong>
      <button type="button" class="btn btn-ghost btn-sm" data-close-modal="export-backdrop">Close</button>
    </div>
    <div class="dialog-body">
      <pre class="code-block" style="max-height:340px;overflow:auto">${esc(md)}</pre>
      <div class="row-end">
        <button id="exp-copy-btn" type="button" class="btn btn-primary btn-sm">Copy Markdown</button>
      </div>
    </div>
  `;
  box.querySelector('#exp-copy-btn')?.addEventListener('click', () => {
    void navigator.clipboard?.writeText(md);
    showToast('Copied Markdown to clipboard');
  });
  box.querySelectorAll<HTMLButtonElement>('[data-close-modal]').forEach((b) => {
    b.onclick = () => closeModal(b.dataset.closeModal!);
  });
  openModal('export-backdrop');
}

function openNewCardModal(preselectVideoId?: string) {
  const sp = curSpace();
  const vids = spaceEntries(sp.id);
  const vidSel = document.getElementById('nc-video') as HTMLSelectElement | null;
  const kindSel = document.getElementById('nc-kind') as HTMLSelectElement | null;
  if (!vidSel || !kindSel) return;
  if (vids.length === 0) {
    showToast('Save at least one video in this Space first');
    return;
  }
  vidSel.innerHTML = vids
    .map((v) => `<option value="${esc(v.videoId)}" ${v.videoId === (preselectVideoId ?? selectedVideoId) ? 'selected' : ''}>${esc(v.title)}</option>`)
    .join('');
  kindSel.innerHTML = (Object.entries(sp.kindLabels) as Array<[KnowledgeCardKind, string]>)
    .map(([k, lbl]) => `<option value="${k}">${esc(lbl)}</option>`)
    .join('');
  (document.getElementById('nc-title') as HTMLInputElement).value = '';
  (document.getElementById('nc-body') as HTMLTextAreaElement).value = '';
  (document.getElementById('nc-code') as HTMLTextAreaElement).value = '';
  openModal('new-card-backdrop');
}

function openKeysModal() {
  const box = document.getElementById('keys-content');
  if (!box) return;
  box.innerHTML = `
    <div class="dialog-head">
      <strong>Keyboard Shortcuts</strong>
      <button type="button" class="btn btn-ghost btn-sm" data-close-modal="keys-backdrop">Close</button>
    </div>
    <div class="dialog-body grid-2" style="font-size:12px">
      <div class="stack-md" style="gap:7px">
        <div class="sec-head" style="margin:0"><h4>YouTube Player</h4></div>
        <div class="reader-head-row"><span>Snap current slide / frame</span><span class="kbd">Alt V</span></div>
        <div class="reader-head-row"><span>Toggle Work / Learning Mode</span><span class="kbd">Alt W</span></div>
        <div class="reader-head-row"><span>Skip active suggestion</span><span class="kbd">Alt S</span></div>
        <div class="reader-head-row"><span>Undo last skip</span><span class="kbd">Alt Z</span></div>
        <div class="reader-head-row"><span>Toggle Focus 1.0x peaks</span><span class="kbd">Alt F</span></div>
      </div>
      <div class="stack-md" style="gap:7px">
        <div class="sec-head" style="margin:0"><h4>Spaces Studio</h4></div>
        <div class="reader-head-row"><span>Command Palette</span><span class="kbd">Ctrl K</span></div>
        <div class="reader-head-row"><span>Switch Spaces</span><span class="kbd">Alt 1..9</span></div>
        <div class="reader-head-row"><span>Switch Views</span><span class="kbd">1 - 7</span></div>
        <div class="reader-head-row"><span>Want / Watched / TL;DR</span><span class="kbd">W / D / T</span></div>
        <div class="reader-head-row"><span>Shortcuts Map</span><span class="kbd">?</span></div>
      </div>
    </div>
  `;
  box.querySelectorAll<HTMLButtonElement>('[data-close-modal]').forEach((b) => {
    b.onclick = () => closeModal(b.dataset.closeModal!);
  });
  openModal('keys-backdrop');
}

function renderCmd(query = '') {
  const all = query.toLowerCase().startsWith('all:');
  const ql = (all ? query.slice(4) : query).trim().toLowerCase();
  const sp = curSpace();
  const pool = all ? activeEntries() : spaceEntries(sp.id);

  type CmdRow = { kind: string; title: string; sub: string; run: () => void };
  const rows: CmdRow[] = [
    ...pool.map((v) => ({
      kind: 'Video',
      title: v.title,
      sub: v.channelName,
      run: () => openLibraryVideo(v.videoId),
    })),
    ...spaces.map((s) => ({
      kind: 'Space',
      title: `Switch Space: ${s.name}`,
      sub: s.mode.toUpperCase(),
      run: () => void switchSpace(s.id),
    })),
  ]
    .filter((r) => !ql || `${r.title} ${r.sub} ${r.kind}`.toLowerCase().includes(ql))
    .slice(0, 12);

  const list = document.getElementById('cmd-list');
  if (!list) return;
  list.innerHTML = '';
  for (const r of rows) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cmd-row';
    btn.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><strong>${esc(r.title)}</strong> <span style="color:var(--subtle);font-size:11px;margin-left:5px">${esc(r.sub)}</span></span><span class="pill">${esc(r.kind)}</span>`;
    btn.onclick = () => {
      closeModal('cmd-backdrop');
      r.run();
    };
    list.appendChild(btn);
  }
}

async function loadStudioData() {
  const [spRes, kbRes, setRes] = await Promise.all([
    sendMsg<{ ok?: boolean; spaces?: Space[]; activeSpaceId?: string }>({ type: 'SPACES_GET' }).catch(() => ({})),
    // Offline views use a read-only sidebar snapshot. KB_LIST can purge expired trash.
    currentView === 'radar' || currentView === 'morning' || currentView === 'discovery'
      ? getAllEntries().then((entries) => ({ entries })).catch(() => ({ entries: [] }))
      : sendMsg<{ entries?: KnowledgeEntry[] }>({ type: 'KB_LIST' }).catch(() => ({ entries: [] })),
    sendMsg<{ settings?: ExtensionSettings }>({ type: 'SETTINGS_GET' }).catch(() => ({})),
  ]);
  if (Array.isArray((spRes as { spaces?: Space[] }).spaces) && (spRes as { spaces?: Space[] }).spaces!.length > 0) {
    spaces = (spRes as { spaces: Space[] }).spaces;
  }
  if (typeof (spRes as { activeSpaceId?: string }).activeSpaceId === 'string') {
    selectSpace((spRes as { activeSpaceId: string }).activeSpaceId);
  }
  entries = Array.isArray(kbRes.entries) ? kbRes.entries : [];
  if ((setRes as { settings?: ExtensionSettings }).settings) {
    settings = (setRes as { settings: ExtensionSettings }).settings;
  }
  syncSpaceChrome();
  switchView(currentView);
}

function bindEvents() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (currentView === 'ask' && area === 'local' && (changes[WATCHLIST_REVISION_KEY] || changes[SPACES_STORAGE_KEY])) {
      void renderAskSources();
    }
  });
  document.querySelectorAll<HTMLButtonElement>('.nav-btn[data-view]').forEach((btn) => {
    btn.onclick = () => switchView(btn.dataset.view as StudioView);
  });

  document.querySelectorAll<HTMLButtonElement>('#mode-seg .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      layoutMode = btn.dataset.lmode === 'grid' ? 'grid' : 'split';
      document.querySelectorAll<HTMLButtonElement>('#mode-seg .seg-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      renderLibrary();
    };
  });

  document.querySelectorAll<HTMLButtonElement>('#vault-seg .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      vaultKindFilter = (btn.dataset.vk as typeof vaultKindFilter) || 'all';
      document.querySelectorAll<HTMLButtonElement>('#vault-seg .seg-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      void renderVault();
    };
  });

  document.getElementById('open-new-space-btn')?.addEventListener('click', () => openModal('new-space-backdrop'));
  document.getElementById('create-space-confirm-btn')?.addEventListener('click', async () => {
    const name = (document.getElementById('ns-name') as HTMLInputElement).value.trim() || 'New Space';
    const mode = (document.getElementById('ns-mode') as HTMLSelectElement).value === 'full' ? 'full' : 'simple';
    const color = (document.getElementById('ns-color') as HTMLSelectElement).value;
    const allow = (document.getElementById('ns-allow') as HTMLInputElement).value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const created = await createSpace({ name, mode, color, allowTopics: allow.length ? allow : [name] });
    spaces = created.spaces;
    await setActiveSpaceId(created.space.id);
    selectSpace(created.space.id);
    (document.getElementById('ns-name') as HTMLInputElement).value = '';
    closeModal('new-space-backdrop');
    syncSpaceChrome();
    switchView('library');
    showToast(`Created Space: ${created.space.name}`);
  });

  document.getElementById('add-card-btn')?.addEventListener('click', () => openNewCardModal());
  document.getElementById('save-card-confirm-btn')?.addEventListener('click', async () => {
    const videoId = (document.getElementById('nc-video') as HTMLSelectElement).value;
    const kind = (document.getElementById('nc-kind') as HTMLSelectElement).value as KnowledgeCardKind;
    const title = (document.getElementById('nc-title') as HTMLInputElement).value.trim();
    const body = (document.getElementById('nc-body') as HTMLTextAreaElement).value.trim();
    const code = (document.getElementById('nc-code') as HTMLTextAreaElement).value.trim() || undefined;
    const entry = entries.find((e) => e.videoId === videoId);
    if (!entry || (!title && !body)) return;
    const card: KnowledgeCard = {
      id: `card_${Date.now()}`,
      kind,
      title: title || body.slice(0, 72),
      body,
      code,
      createdAt: Date.now(),
    };
    entry.knowledgeCards = [card, ...(entry.knowledgeCards ?? [])];
    await sendMsg({ type: 'KB_SAVE_CARD', videoId, card }).catch(() => {});
    closeModal('new-card-backdrop');
    syncSpaceChrome();
    if (currentView === 'cards') renderCards();
    else renderReader();
    showToast('Saved card');
  });

  document.getElementById('export-space-btn')?.addEventListener('click', () => openExportModal(null));
  document.getElementById('open-keys-btn')?.addEventListener('click', openKeysModal);
  document.getElementById('refresh-studio-btn')?.addEventListener('click', () => void loadStudioData().then(() => showToast('Refreshed Library')));

  document.getElementById('theme-toggle-btn')?.addEventListener('click', (ev) => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    (ev.currentTarget as HTMLButtonElement).textContent = next === 'dark' ? 'Light' : 'Dark';
  });

  document.getElementById('open-cmd-btn')?.addEventListener('click', () => {
    renderCmd('');
    openModal('cmd-backdrop');
    window.setTimeout(() => document.getElementById('cmd-input')?.focus(), 20);
  });
  document.getElementById('cmd-input')?.addEventListener('input', (ev) => {
    renderCmd((ev.target as HTMLInputElement).value);
  });

  document.getElementById('ask-send-btn')?.addEventListener('click', () => void runAskQuery());
  document.getElementById('ask-input')?.addEventListener('input', (ev) => {
    askDrafts.set(askAllSpaces ? null : curSpace().id, (ev.target as HTMLInputElement).value);
  });
  document.getElementById('ask-input')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void runAskQuery();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-close-modal]').forEach((b) => {
    b.onclick = () => closeModal(b.dataset.closeModal!);
  });
  document.querySelectorAll<HTMLElement>('.backdrop').forEach((bd) => {
    bd.addEventListener('click', (ev) => {
      if (ev.target === bd) bd.classList.remove('open');
    });
  });

  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      renderCmd('');
      openModal('cmd-backdrop');
      window.setTimeout(() => document.getElementById('cmd-input')?.focus(), 20);
      return;
    }
    if (ev.key === 'Escape') {
      closeAllModals();
      return;
    }
    if (ev.altKey && ev.key >= '1' && ev.key <= '9') {
      const target = spaces[Number(ev.key) - 1];
      if (target) {
        ev.preventDefault();
        void switchSpace(target.id);
      }
      return;
    }
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (tag && ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
    if (ev.key === '?') {
      ev.preventDefault();
      openKeysModal();
      return;
    }
    const tabMap: Record<string, StudioView> = {
      '1': 'library',
      '2': 'cards',
      '3': 'vault',
      '4': 'ask',
      '5': 'focus',
      '6': 'routes',
      '7': 'radar',
    };
    if (tabMap[ev.key]) {
      switchView(tabMap[ev.key]!);
      return;
    }
    if (currentView === 'library') {
      const entry = entries.find((e) => e.videoId === selectedVideoId);
      if (!entry) return;
      const k = ev.key.toLowerCase();
      if (k === 'w' || k === 'd' || k === 't') {
        const next: WatchStatus = k === 'w' ? 'want' : k === 'd' ? 'watched' : 'tldr_only';
        void setWatchStatus(entry, next);
      }
    }
  });
}

const initialHash = window.location.hash.replace(/^#/, '') as StudioView;
if (['library', 'cards', 'vault', 'ask', 'focus', 'routes', 'radar', 'morning', 'discovery'].includes(initialHash)) {
  currentView = initialHash;
}
bindEvents();
void loadStudioData();
