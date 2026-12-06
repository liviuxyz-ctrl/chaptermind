/** Now tab: video workspace, pace controls, watch plan, novelty report, open-tabs bar. */
import type {
  ChapterFilterMode,
  ExtensionSettings,
  KnowledgeEntry,
  SponsorSegment,
  SubscriptionProvider,
} from '../../shared/types';
import {
  CATEGORY_COLORS,
  CATEGORY_LABELS,
  extractSponsorBlockChapters,
  stripSponsorSegmentsFromTranscript,
} from '../../shared/sponsorblock';
import {
  formatTimestamp,
  getActiveChapter,
  getAdjacentChapter,
  mergeChapters,
} from '../../shared/chapters';
import type { QueueJob } from '../../shared/types';
import {
  addUniqueTopic,
  evaluateChapterRelevance,
  removeTopic,
  toggleChapterCare,
  toggleChapterIgnore,
} from '../../shared/interests';
import {
  estimateChapterPace,
  estimateLocalPace,
  estimateSpeakerPace,
  normalizePlaybackRate,
} from '../../shared/pace';
import {
  applyProtectedSpansToPlan,
  cutActionLabel,
  formatPlanMinutes,
  formatWatchPlanSummary,
  migrateWatchPlan,
  nextCutAction,
  recalculateWatchPlanTotals,
  summarizeWatchPlan,
  unpinPlanSegments,
  type WatchPlan,
} from '../../shared/watch-plan';
import type { ProtectedSpan } from '../../shared/protected-spans';
import type { NoveltyReport } from '../../shared/novelty';
import { analyzeButtonState, defaultWatchPreset, watchInPresets } from '../ui-logic';
import {
  activeTabId,
  videoState,
  tabStateByTabId,
  openYouTubeTabs,
  settings,
  kbEntries,
  lastWatchingRenderSig,
  queueJobs,
  setSettings,
  setActiveTabId,
  setVideoState,
  setLastWatchingRenderSig,
  setQueueJobs,
} from '../store';
import {
  sendMessage,
  sendTabMessage,
  resolveTargetYouTubeTabId,
  openOrSeekVideo,
  syncActiveYouTubeTab,
} from '../messaging';
import { escapeHtmlBasic } from '../dom-utils';
import { showBanner, hideBanner, showErrorBanner } from '../components/banner';
import { JOB_WAIT_MS, runLongJob } from '../components/job-row';
import { makeActivatable } from '../components/glyph-buttons';
import { openAiEngineSettings } from '../components/tab-nav';
import { renderSetupCard } from '../components/setup-card';
import { renderTranscriptTab } from './transcript';
import { loadKb, renderQueueCard } from './library';
import { renderSettingsInterestChips, loadOpenRouterStatus, engineName } from './settings';

const analyzingVideoIds = new Set<string>();
let chapterSearch = '';
let draftWatchPlan: WatchPlan | null = null;
let currentNoveltyReport: NoveltyReport | null = null;
/** G-6: `${videoId}|${durationSec}` the "Target:" presets were last built for. */
let cutPresetKey = '';

function getEffectivePaceMode(): 'off' | 'auto' | 'window' | 'chapter' | 'silence' {
  if (settings.paceMode && settings.paceMode !== 'off') return settings.paceMode;
  return settings.dynamicPaceEnabled ? 'window' : 'off';
}

async function setPaceMode(mode: 'off' | 'auto' | 'window' | 'chapter' | 'silence') {
  try {
    const res = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: { paceMode: mode, dynamicPaceEnabled: mode === 'window' },
    });
    setSettings(res.settings);
    renderPaceBar();
  } catch {
    showBanner('Could not update pace mode.', 'error');
  }
}

async function setVideoPlaybackRate(rate: number) {
  const clamped = normalizePlaybackRate(rate);
  const mode = getEffectivePaceMode();
  if (mode === 'window' || mode === 'chapter') {
    await setPaceMode('off');
  }
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) return;
  try {
    await sendTabMessage(tabId, { type: 'SET_PLAYBACK_RATE', rate: clamped });
    if (videoState) videoState.playbackRate = clamped;
    renderPaceBar();
  } catch {
    showBanner('Could not change playback speed on YouTube tab.', 'error');
  }
}

function renderPaceBar() {
  const badge = document.getElementById('pace-wpm-badge');
  const autoBtn = document.getElementById('pace-auto-btn') as HTMLButtonElement | null;
  const dynBtn = document.getElementById('pace-dynamic-btn') as HTMLButtonElement | null;
  const chBtn = document.getElementById('pace-chapter-btn') as HTMLButtonElement | null;
  const silBtn = document.getElementById('pace-silence-btn') as HTMLButtonElement | null;
  const crispBtn = document.getElementById('pace-crisp-btn') as HTMLButtonElement | null;
  const rateInput = document.getElementById('pace-rate-input') as HTMLInputElement | null;
  if (!badge || !autoBtn || !rateInput) return;

  const mode = getEffectivePaceMode();
  const winSec = Math.min(180, Math.max(15, settings.dynamicWindowSec ?? 60));
  const silBoost = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);
  const silDb = settings.silenceThresholdDb ?? -38;
  const currentRate = normalizePlaybackRate(videoState?.playbackRate ?? 1);

  const speedPill = document.getElementById('pace-popover-toggle');
  if (speedPill) {
    const crispOn = Boolean(settings.crispVoiceEnabled);
    const modeTag =
      mode === 'window' ? '🌊' : mode === 'chapter' ? '📑' : mode === 'silence' ? '🔇' : '⚡';
    speedPill.textContent = `${modeTag} ${currentRate.toFixed(2)}x${crispOn ? ' · 🎙' : ''}`;
    speedPill.classList.toggle('is-active', currentRate !== 1 || mode !== 'off' || crispOn);
  }
  if (document.activeElement !== rateInput) {
    rateInput.value = currentRate.toFixed(2);
  }

  const globalPace = videoState
    ? estimateSpeakerPace(
        videoState.transcript,
        videoState.sponsorSegments,
        settings.targetWpm ?? 185,
        2.25,
        videoState.meta?.durationSec
      )
    : null;
  const localPace = videoState
    ? estimateLocalPace(
        videoState.transcript,
        videoState.sponsorSegments,
        videoState.currentTimeSec,
        settings.targetWpm ?? 185,
        2.25,
        Math.round(winSec / 3),
        Math.round((winSec * 2) / 3)
      )
    : null;
  const chPace = videoState
    ? estimateChapterPace(
        videoState.transcript,
        videoState.sponsorSegments,
        getMergedChapters(),
        videoState.currentTimeSec,
        settings.targetWpm ?? 185
      )
    : null;
  const displayPace =
    mode === 'window' ? localPace : mode === 'chapter' ? chPace : globalPace;

  if (dynBtn) {
    const on = mode === 'window';
    dynBtn.classList.toggle('active', on);
    dynBtn.setAttribute('aria-pressed', String(on));
    const speed = on ? currentRate : localPace?.recommendedRate;
    dynBtn.textContent = speed ? `🌊 ${winSec}s ${speed.toFixed(2)}x` : `🌊 ${winSec}s`;
  }
  if (chBtn) {
    const on = mode === 'chapter';
    chBtn.classList.toggle('active', on);
    chBtn.setAttribute('aria-pressed', String(on));
    const speed = on ? currentRate : chPace?.recommendedRate;
    chBtn.textContent = speed ? `📑 Ch ${speed.toFixed(2)}x` : '📑 Ch';
  }
  if (silBtn) {
    const on = mode === 'silence';
    silBtn.classList.toggle('active', on);
    silBtn.setAttribute('aria-pressed', String(on));
    silBtn.textContent = on ? `🔇 Sil ${silBoost.toFixed(1)}x ON` : `🔇 Sil ${silBoost.toFixed(1)}x`;
  }
  if (crispBtn) {
    const crispOn = Boolean(settings.crispVoiceEnabled);
    crispBtn.classList.toggle('active', crispOn);
    crispBtn.setAttribute('aria-pressed', String(crispOn));
    crispBtn.textContent = crispOn ? '🎙 Crisp ON' : '🎙 Crisp';
  }

  document.getElementById('pace-window-cfg')?.classList.toggle('hidden', mode !== 'window');
  document.getElementById('pace-silence-cfg')?.classList.toggle('hidden', mode !== 'silence');
  document.querySelectorAll<HTMLButtonElement>('[data-pace-win]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.paceWin) === winSec);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-rate]').forEach((b) => {
    b.classList.toggle('active', Math.abs(Number(b.dataset.silRate) - silBoost) < 0.05);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-db]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.silDb) === silDb);
  });

  badge.classList.remove('is-slow', 'is-fast');
  if (!displayPace || !globalPace) {
    badge.textContent =
      mode === 'silence'
        ? `🔇 Live Audio Silence Boost (< ${silDb} dB → ${silBoost.toFixed(1)}x)`
        : videoState?.transcriptStatus === 'loading'
          ? 'Pace: analyzing…'
          : 'Pace: no transcript';
    autoBtn.textContent = '⚡ 1.50x';
    autoBtn.title = 'Apply 1.50x speed (transcript needed for WPM estimate)';
    return;
  }

  const ico =
    mode === 'window'
      ? '🌊'
      : mode === 'chapter'
        ? '📑'
        : mode === 'silence'
          ? '🔇'
          : displayPace.label === 'Very Slow' || displayPace.label === 'Slow'
            ? '🐢'
            : displayPace.label === 'Fast'
              ? '🐇'
              : '🎙';
  const silentLabel =
    globalPace.silentSec >= 60
      ? `${Math.round(globalPace.silentSec / 60)}m silent`
      : `${globalPace.silentSec}s silent`;
  badge.textContent = `${ico} ${displayPace.wpm} WPM · ${globalPace.speechEfficiencyPct}% talk (${silentLabel})`;
  badge.classList.toggle('is-slow', displayPace.label === 'Very Slow' || displayPace.label === 'Slow');
  badge.classList.toggle('is-fast', displayPace.label === 'Fast');
  const savedAtRecSec =
    globalPace.recommendedRate > 1
      ? Math.round(globalPace.totalSec * (1 - 1 / globalPace.recommendedRate))
      : 0;
  badge.title =
    mode === 'window'
      ? `Live ${winSec}s window: ${displayPace.wpm} WPM → ${displayPace.recommendedRate.toFixed(2)}x · Click to show silent gaps`
      : mode === 'chapter'
        ? `Active chapter${chPace?.chapterTitle ? ` ("${chPace.chapterTitle}")` : ''}: ${displayPace.wpm} WPM → ${displayPace.recommendedRate.toFixed(2)}x · Click to show silent gaps`
        : `${globalPace.wordCount} words · ${formatTimestamp(globalPace.spokenSec)} spoken / ${formatTimestamp(globalPace.totalSec)} total (${globalPace.speechEfficiencyPct}% speech, ${silentLabel})${savedAtRecSec > 0 ? ` · Saves ~${formatTimestamp(savedAtRecSec)} at ${globalPace.recommendedRate.toFixed(2)}x` : ''} · Click to show silent gaps`;

  autoBtn.textContent = `⚡ Auto ${globalPace.recommendedRate.toFixed(2)}x`;
  autoBtn.title = `Mode 1: Set fixed whole-video speed to ${globalPace.recommendedRate.toFixed(2)}x to reach ${globalPace.targetWpm} WPM`;

  const gapsEl = document.getElementById('pace-gaps-list');
  if (gapsEl) {
    gapsEl.textContent = '';
    if (globalPace.silentGaps.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted-small';
      none.textContent = 'No silent/non-speaking gaps ≥ 3s detected.';
      gapsEl.appendChild(none);
    } else {
      const hdr = document.createElement('span');
      hdr.className = 'muted-small';
      hdr.textContent = `${globalPace.silentGaps.length} silent/non-speech gaps (click to jump):`;
      gapsEl.appendChild(hdr);
      for (const gap of globalPace.silentGaps.slice(0, 24)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'pace-gap-chip mono';
        const tag = gap.kind === 'non_speech' ? '🎵' : '🔇';
        chip.textContent = `${tag} ${formatTimestamp(gap.startSec)} (${gap.durationSec}s)`;
        chip.title = `${gap.kind}: ${formatTimestamp(gap.startSec)}–${formatTimestamp(gap.endSec)} (${gap.durationSec}s)`;
        chip.addEventListener('click', () => void seekVideo(gap.startSec));
        gapsEl.appendChild(chip);
      }
    }
  }
}

function openWideSideBySideDiff(report: NoveltyReport, videoTitle: string) {
  const rowsHtml = report.items
    .map((item) => {
      const kindLbl =
        item.kind === 'contradiction'
          ? '⚡ Contradicts KB'
          : item.kind === 'new_demo'
            ? '🔥 New Demo'
            : item.kind === 'new_benchmark'
              ? '📊 New Benchmark'
              : item.kind === 'already_covered'
                ? '♻ Already Covered'
                : '✨ New Insight';
      const kbSide = item.kbTitle
        ? `<div class="col-title">${escapeHtmlBasic(item.kbTitle)}${item.kbTimestampSec !== undefined ? ` <span class="ts">@ ${formatTimestamp(item.kbTimestampSec)}</span>` : ''}</div><p>${escapeHtmlBasic(item.kbQuote || 'Covered in kept Library entry.')}</p>`
        : `<div class="col-title muted">Your Library (${report.comparedCount} kept videos)</div><p class="muted">No prior kept clip covers this section.</p>`;
      return `
        <div class="diff-card kind-${item.kind}">
          <div class="diff-head">
            <span class="badge">${kindLbl}</span>
            <strong>${escapeHtmlBasic(item.title)}</strong>
            <span class="verdict">${escapeHtmlBasic(item.verdict)}</span>
          </div>
          <div class="split">
            <div class="col col-this">
              <div class="col-title">This Video <span class="ts">${formatTimestamp(item.timestampSec)}–${formatTimestamp(item.endSec)}</span></div>
              <p>${escapeHtmlBasic(item.thisQuote || item.title)}</p>
            </div>
            <div class="col col-kb">${kbSide}</div>
          </div>
        </div>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Side-by-Side Diff — ${escapeHtmlBasic(videoTitle)}</title>
<style>
  body{margin:0;padding:24px;background:#0b0d12;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif;line-height:1.45}
  .wrap{max-width:1080px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
  h1{font-size:18px;margin:0} .sub{font-size:13px;color:#9ca3af;margin:4px 0 0}
  .diff-card{background:#131720;border:1px solid #262c3a;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px}
  .kind-contradiction{border-color:rgba(244,63,94,.5)} .kind-new_demo,.kind-new_benchmark{border-color:rgba(16,185,129,.45)}
  .diff-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}
  .badge{padding:2px 8px;border-radius:999px;background:#1f2937;font-weight:600;font-size:11.5px}
  .verdict{margin-left:auto;color:#9ca3af;font-size:12px}
  .split{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .col{padding:12px;border-radius:9px;background:#0f131b;border:1px solid #1f2533}
  .col-this{border-left:3px solid #10b981} .col-kb{border-left:3px solid #64748b}
  .col-title{font-size:12px;font-weight:700;margin-bottom:6px;display:flex;justify-content:space-between;gap:8px}
  .ts{font-family:ui-monospace,monospace;color:#7dd3fc} .muted{color:#9ca3af}
  p{margin:0;font-size:13px}
</style></head><body><div class="wrap">
  <div><h1>Side-by-Side Novelty Diff · ${escapeHtmlBasic(videoTitle)}</h1>
  <div class="sub">${report.noveltyScore}% New to You · Compared against ${report.comparedCount} kept Library videos</div></div>
  ${rowsHtml || '<p class="muted">No items to compare.</p>'}
</div></body></html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  void chrome.tabs.create({ url });
}

/** The viewer's own speed as the page reports it (Normal spans play at it). */
function viewerBaseRate(): number {
  const r = Number(videoState?.userBaseRate ?? videoState?.playbackRate ?? 1);
  return Number.isFinite(r) && r > 0 ? r : 1;
}

function currentPinnedSpans(): ProtectedSpan[] {
  return videoState?.protectedSpans ?? [];
}

function isPlanApplied(): boolean {
  return Boolean(
    draftWatchPlan && videoState?.activeWatchPlan && videoState.activeWatchPlan.videoId === draftWatchPlan.videoId
  );
}

/** Sends the edited draft to the page when the plan is running, so playback follows edits at once. */
async function pushDraftPlanIfApplied() {
  if (!draftWatchPlan || !isPlanApplied()) return;
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) return;
  await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: draftWatchPlan }).catch(() => {});
  if (videoState) videoState.activeWatchPlan = draftWatchPlan;
}

/** Brings the draft plan in line with newly pinned spans (pinned => Focus). */
export function syncPlanWithPins() {
  if (!draftWatchPlan) return;
  const updated = applyProtectedSpansToPlan(draftWatchPlan, currentPinnedSpans());
  if (updated === draftWatchPlan) return;
  draftWatchPlan = updated;
  void pushDraftPlanIfApplied();
}

/** #21: pin / unpin a span for the current video (chapter rows and plan rows). */
async function setSpanPinned(span: ProtectedSpan, on: boolean) {
  const videoId = videoState?.meta?.videoId;
  if (!videoState || !videoId) return;
  const sameRange = (s: ProtectedSpan) =>
    Math.abs(s.startSec - span.startSec) < 0.5 && Math.abs(s.endSec - span.endSec) < 0.5;
  const before = currentPinnedSpans();
  const others = before.filter((s) => s.id !== span.id && !sameRange(s));
  videoState.protectedSpans = on ? [...others, span] : others;
  if (draftWatchPlan) {
    draftWatchPlan = on
      ? applyProtectedSpansToPlan(draftWatchPlan, videoState.protectedSpans)
      : unpinPlanSegments(draftWatchPlan, span);
    void pushDraftPlanIfApplied();
  }
  renderWatchingTab();
  try {
    const res = await sendMessage<{ spans?: ProtectedSpan[] }>({
      type: 'PROTECTED_SPAN_SET',
      videoId,
      span,
      protected: on,
    });
    if (videoState?.meta?.videoId === videoId && Array.isArray(res?.spans)) {
      videoState.protectedSpans = res.spans;
      renderWatchingTab();
    }
    showBanner(
      on
        ? `Pinned "${span.title || formatTimestamp(span.startSec)}": it is never skipped or suggested for skipping.`
        : `Unpinned "${span.title || formatTimestamp(span.startSec)}".`,
      'success'
    );
  } catch (err) {
    if (videoState?.meta?.videoId === videoId) videoState.protectedSpans = before;
    renderWatchingTab();
    showErrorBanner(err, 'Could not save the pin');
  }
}

async function stopActivePlan() {
  const tabId = await resolveTargetYouTubeTabId();
  if (tabId) await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: null }).catch(() => {});
  if (videoState) videoState.activeWatchPlan = null;
}

function renderWatchPlanPreview() {
  const box = document.getElementById('watch-plan-preview');
  if (!box) return;
  box.textContent = '';

  if (!draftWatchPlan || !videoState?.meta || draftWatchPlan.videoId !== videoState.meta.videoId) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const plan = draftWatchPlan;
  const isApplied = isPlanApplied();
  const baseRate = viewerBaseRate();
  const focusRate = settings.focusPlaybackRate ?? 1;
  const summaryNums = summarizeWatchPlan(plan, baseRate);

  const head = document.createElement('div');
  head.className = 'cut-preview-head';

  const summaryWrap = document.createElement('div');
  summaryWrap.className = 'plan-summary';
  const summary = document.createElement('span');
  summary.className = 'plan-summary-main';
  summary.id = 'plan-summary-text';
  summary.textContent = formatWatchPlanSummary(summaryNums, baseRate);
  const sub = document.createElement('span');
  sub.className = 'muted-small';
  sub.textContent =
    `Target ${formatPlanMinutes(plan.budgetSec)} · Skip? spans are only suggested — nothing is skipped unless you click Skip` +
    (plan.focusExceedsBudget ? ' · Focus spans alone exceed the target' : '');
  summaryWrap.append(summary, sub);

  const headBtns = document.createElement('div');
  headBtns.className = 'hero-cut-btns';

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.id = 'plan-start-btn';
  applyBtn.className = `btn btn-xs ${isApplied ? 'btn-danger' : 'btn-primary'}`;
  applyBtn.textContent = isApplied ? '⏹ Stop' : '▶ Start';
  applyBtn.title = isApplied
    ? 'Stop following the plan and return to your own speed'
    : 'Follow the plan: Focus spans slow to 1.0x, Normal spans keep your speed, Skip? spans ask first';
  applyBtn.addEventListener('click', async () => {
    const tabId = await resolveTargetYouTubeTabId();
    if (!tabId) return;
    const nextPlan = isApplied ? null : draftWatchPlan;
    await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: nextPlan });
    if (videoState) videoState.activeWatchPlan = nextPlan;
    renderWatchingTab();
    showBanner(
      nextPlan
        ? 'Plan started: Focus spans play at 1.0x, everything else at your speed. Skip? spans only ask.'
        : 'Plan stopped. Playback stays at your own speed.',
      'success'
    );
  });

  headBtns.append(applyBtn);
  head.append(summaryWrap, headBtns);
  box.appendChild(head);

  const pinned = currentPinnedSpans();
  for (const seg of plan.segments) {
    const card = document.createElement('div');
    card.className = `cut-seg-card is-${seg.action}`;
    card.dataset.segId = seg.id;
    card.dataset.action = seg.action;

    const top = document.createElement('div');
    top.className = 'item-top';

    const left = document.createElement('div');
    left.className = 'item-left';
    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = `${formatTimestamp(seg.startSec)}–${formatTimestamp(seg.endSec)}`;
    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = `${seg.protected ? '📌 ' : ''}${seg.title}`;
    left.append(ts, title);

    const actions = document.createElement('div');
    actions.className = 'hero-cut-btns';

    const cycleBtn = document.createElement('button');
    cycleBtn.type = 'button';
    cycleBtn.className = `btn btn-xs plan-action-pill is-${seg.action}`;
    cycleBtn.textContent = cutActionLabel(seg.action, focusRate);
    cycleBtn.title = seg.protected
      ? 'Pinned spans always play in Focus (unpin to change)'
      : 'Click to change: Focus → Normal → Skip?';
    cycleBtn.setAttribute('aria-label', `${cycleBtn.textContent}: ${cycleBtn.title}`);
    cycleBtn.disabled = seg.protected;
    cycleBtn.addEventListener('click', () => {
      if (!draftWatchPlan || seg.protected) return;
      const nextAction = nextCutAction(seg);
      draftWatchPlan = recalculateWatchPlanTotals({
        ...draftWatchPlan,
        segments: draftWatchPlan.segments.map((s) => (s.id === seg.id ? { ...s, action: nextAction } : s)),
      });
      void pushDraftPlanIfApplied();
      renderWatchingTab();
    });

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'btn btn-ghost btn-xs';
    if (seg.action === 'suggest_skip') {
      jumpBtn.textContent = 'Jump past ⏭';
      jumpBtn.title = `Skip to ${formatTimestamp(seg.endSec)} (Alt+Z undoes)`;
      jumpBtn.addEventListener('click', () =>
        void seekVideo(seg.endSec, { reason: `Jumped past "${seg.title}"` })
      );
    } else {
      jumpBtn.textContent = 'Jump';
      jumpBtn.title = `Play from ${formatTimestamp(seg.startSec)}`;
      jumpBtn.addEventListener('click', () => void seekVideo(seg.startSec));
    }

    const isPinned = pinned.some((s) => s.id === seg.id) || seg.protected;
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `btn btn-ghost btn-xs plan-pin-btn${isPinned ? ' is-pinned' : ''}`;
    pinBtn.textContent = isPinned ? '📌 Pinned' : 'Pin';
    pinBtn.title = isPinned ? 'Unpin this span' : 'Pin: always Focus, never skipped or suggested for skipping';
    pinBtn.setAttribute('aria-pressed', String(isPinned));
    pinBtn.addEventListener('click', () =>
      void setSpanPinned({ id: seg.id, startSec: seg.startSec, endSec: seg.endSec, title: seg.title }, !isPinned)
    );

    actions.append(cycleBtn, jumpBtn, pinBtn);
    top.append(left, actions);
    card.appendChild(top);

    if (seg.reason) {
      const reason = document.createElement('div');
      reason.className = 'item-sub';
      reason.textContent = `${seg.relevanceScore}% · ${seg.reason}`;
      card.appendChild(reason);
    }
    box.appendChild(card);
  }

  // Footer: Undo and Clear plan stay reachable below a long list.
  const foot = document.createElement('div');
  foot.className = 'plan-footer';
  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'btn btn-xs';
  undoBtn.textContent = '↩ Undo skip';
  undoBtn.title = videoState.lastSkipInfo
    ? `Undo last skip (Alt+Z): ${videoState.lastSkipInfo.reason}`
    : 'Undo last skip (Alt+Z) — nothing to undo yet';
  undoBtn.setAttribute('aria-keyshortcuts', 'Alt+Z');
  undoBtn.disabled = !videoState.lastSkipInfo;
  undoBtn.addEventListener('click', () => void undoLastSkipFromPanel());

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.id = 'plan-clear-btn';
  clearBtn.className = 'btn btn-ghost btn-xs';
  clearBtn.textContent = 'Clear plan';
  clearBtn.title = 'Stop and discard this plan (your speed is restored)';
  clearBtn.addEventListener('click', async () => {
    if (isPlanApplied()) await stopActivePlan();
    draftWatchPlan = null;
    renderWatchingTab();
  });
  foot.append(undoBtn, clearBtn);
  box.appendChild(foot);
}

function renderNoveltyReport() {
  const box = document.getElementById('novelty-report-box');
  if (!box) return;
  box.textContent = '';

  if (!currentNoveltyReport || !videoState?.meta || currentNoveltyReport.videoId !== videoState.meta.videoId) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const report = currentNoveltyReport;
  const meta = videoState.meta;

  const head = document.createElement('div');
  head.className = 'cut-preview-head';

  const summary = document.createElement('span');
  summary.className = 'muted-small';
  summary.textContent = `🆕 ${report.noveltyScore}% New to You (vs ${report.comparedCount} kept videos)`;

  const headBtns = document.createElement('div');
  headBtns.className = 'hero-cut-btns';

  const repeats = report.items.filter((i) => i.kind === 'already_covered');
  if (repeats.length > 0) {
    const skipRepBtn = document.createElement('button');
    skipRepBtn.type = 'button';
    skipRepBtn.className = 'btn btn-xs';
    skipRepBtn.textContent = `⏭ Suggest Skip (${repeats.length})`;
    skipRepBtn.title = 'Add already-covered sections as Skip? suggestions on the player (never skipped automatically)';
    skipRepBtn.addEventListener('click', async () => {
      const tabId = await resolveTargetYouTubeTabId();
      if (!tabId || !videoState) return;
      const repeatSegs: SponsorSegment[] = repeats.map((r, idx) => ({
        uuid: `nov-rep-${idx}-${r.timestampSec}`,
        category: 'filler',
        actionType: 'skip',
        startTime: r.timestampSec,
        endTime: r.endSec,
        source: 'ai',
        description: `Already covered in "${r.kbTitle || 'Library'}"`,
      }));
      const merged = [...(videoState.aiSponsors ?? []), ...repeatSegs];
      videoState.aiSponsors = merged;
      await sendTabMessage(tabId, {
        type: 'APPLY_AI_SPONSORS',
        videoId: meta.videoId,
        segments: merged,
      });
      renderWatchingTab();
      showBanner(`Marked ${repeats.length} repeat section(s) as Skip? suggestions.`, 'success');
    });
    headBtns.appendChild(skipRepBtn);
  }

  const popBtn = document.createElement('button');
  popBtn.type = 'button';
  popBtn.className = 'btn btn-xs';
  popBtn.textContent = '⤢ Side-by-Side';
  popBtn.title = 'Open full-width Side-by-Side Diff in a new tab';
  popBtn.addEventListener('click', () => openWideSideBySideDiff(report, meta.title));

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-ghost btn-xs';
  closeBtn.textContent = '✕';
  closeBtn.title = 'Close comparison';
  closeBtn.setAttribute('aria-label', "Close What's New comparison");
  closeBtn.addEventListener('click', () => {
    currentNoveltyReport = null;
    renderNoveltyReport();
  });

  headBtns.append(popBtn, closeBtn);
  head.append(summary, headBtns);
  box.appendChild(head);

  for (const item of report.items) {
    const card = document.createElement('div');
    card.className = `novelty-card ${
      item.kind === 'contradiction'
        ? 'is-contradiction'
        : item.kind === 'new_demo' || item.kind === 'new_benchmark'
          ? 'is-new'
          : ''
    }`;

    const top = document.createElement('div');
    top.className = 'item-top';

    const left = document.createElement('div');
    left.className = 'item-left';
    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(item.timestampSec);
    const ico =
      item.kind === 'contradiction'
        ? '⚡'
        : item.kind === 'new_demo'
          ? '🔥'
          : item.kind === 'new_benchmark'
            ? '📊'
            : item.kind === 'already_covered'
              ? '♻'
              : '✨';
    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = `${ico} ${item.title}`;
    left.append(ts, title);
    left.style.cursor = 'pointer';
    left.addEventListener('click', () => void seekVideo(item.timestampSec));

    const acts = document.createElement('div');
    acts.className = 'hero-cut-btns';

    const hlBtn = document.createElement('button');
    hlBtn.type = 'button';
    hlBtn.className = 'btn btn-xs';
    hlBtn.textContent = '☆ Clip';
    hlBtn.title = 'Save this clip highlight to your Library';
    hlBtn.addEventListener('click', async () => {
      await sendMessage({
        type: 'SAVE_CLIP_HIGHLIGHT',
        meta,
        timestampSec: item.timestampSec,
        text: `${item.title}: ${item.thisQuote || item.verdict}`,
      });
      hlBtn.textContent = '★ Saved';
      hlBtn.disabled = true;
      await loadKb();
      showBanner(`Saved clip highlight @ ${formatTimestamp(item.timestampSec)} to Library!`, 'success');
    });

    acts.appendChild(hlBtn);
    top.append(left, acts);
    card.appendChild(top);

    // Stacked vertical diff (readable inside 380px Side Panel!)
    const stack = document.createElement('div');
    stack.className = 'novelty-diff-stack';

    const rowThis = document.createElement('div');
    rowThis.className = 'novelty-diff-row';
    rowThis.textContent = `This video (${formatTimestamp(item.timestampSec)}): ${item.thisQuote || item.verdict}`;
    stack.appendChild(rowThis);

    if (item.kbTitle || item.kbQuote) {
      const rowKb = document.createElement('div');
      rowKb.className = 'novelty-diff-row is-kb';
      const kbLabel = item.kbTitle
        ? `${item.kbTitle}${item.kbTimestampSec !== undefined ? ` @ ${formatTimestamp(item.kbTimestampSec)}` : ''}`
        : 'Your Library';
      rowKb.textContent = `${kbLabel}: ${item.kbQuote || item.verdict}`;
      if (item.kbVideoId) {
        rowKb.style.cursor = 'pointer';
        rowKb.title = 'Open kept video at this timestamp';
        rowKb.addEventListener('click', () => {
          void openOrSeekVideo(item.kbVideoId!, item.kbTimestampSec ?? 0);
        });
      }
      stack.appendChild(rowKb);
    }

    card.appendChild(stack);
    box.appendChild(card);
  }
}

export async function seekVideo(seconds: number, skip?: { reason: string; segmentUuid?: string }) {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) {
    showBanner('No YouTube video tab found — open the video tab and click ↻.', 'error');
    return;
  }

  try {
    await sendTabMessage(tabId, {
      type: 'SEEK_TO',
      seconds,
      ...(skip ? { skipReason: skip.reason, skipSegmentUuid: skip.segmentUuid } : {}),
    });
    if (videoState) {
      videoState.currentTimeSec = Math.max(0, seconds);
      updateWatchingPlaybackOnly();
    }
  } catch {
    showBanner('Refresh the YouTube tab once (F5) so ChapterMind reconnects.', 'error');
  }
}

export function getWatchingRenderSignature(): string {
  if (!videoState?.meta) return 'none';
  return [
    videoState.meta.videoId,
    videoState.meta.durationSec,
    videoState.transcriptStatus,
    videoState.transcript.length,
    videoState.youtubeChapters.length,
    (videoState.heatmapPeaks ?? []).length,
    videoState.sponsorSegments.map((s) => `${s.uuid}:${s.disabled ? 1 : 0}`).join(','),
    videoState.aiSponsors.map((s) => `${s.uuid}:${s.disabled ? 1 : 0}`).join(','),
    videoState.kbEntry?.updatedAt ?? 0,
    settings.chapterFilterMode,
    settings.topicsIgnore.join(','),
    settings.topicsCare.join(','),
    (settings.topicsAllow ?? []).join(','),
    settings.autoSkipIgnoredChapters ? 1 : 0,
    settings.hideIgnoredChapters ? 1 : 0,
    settings.targetWpm ?? 185,
    settings.paceMode ?? 'off',
    settings.dynamicWindowSec ?? 60,
    settings.silenceBoostRate ?? 2.5,
    settings.silenceThresholdDb ?? -38,
    settings.crispVoiceEnabled ? 1 : 0,
    chapterSearch,
    (videoState.protectedSpans ?? []).map((sp) => sp.id).join(','),
    videoState.activeWatchPlan ? 1 : 0,
    videoState.userBaseRate ?? 1,
    videoState.lastSkipInfo ? `${videoState.lastSkipInfo.fromSec}>${videoState.lastSkipInfo.toSec}` : '',
  ].join('|');
}

export function updateWatchingPlaybackOnly() {
  if (!videoState?.meta) return;
  const duration = Math.max(1, videoState.meta.durationSec);
  const currentEl = document.getElementById('timeline-current');
  if (currentEl) {
    currentEl.textContent = formatTimestamp(videoState.currentTimeSec);
  }
  const playhead = document.querySelector('#visual-timeline .vt-playhead') as HTMLElement | null;
  if (playhead) {
    playhead.style.left = `${Math.min(100, (videoState.currentTimeSec / duration) * 100)}%`;
  }
  const activeCh = getActiveChapter(getMergedChapters(), videoState.currentTimeSec);
  document.querySelectorAll('#chapters-list .item-card[data-chapter-id]').forEach((card) => {
    const id = (card as HTMLElement).dataset.chapterId;
    card.classList.toggle('active', Boolean(activeCh && id === activeCh.id));
  });
  renderPaceBar();
}

function getMergedChapters() {
  if (!videoState || !videoState.meta) return [];
  const sbChapters = extractSponsorBlockChapters(
    videoState.sponsorSegments,
    videoState.meta.durationSec
  );
  const aiChapters = videoState.kbEntry?.chapters ?? [];
  return mergeChapters(
    videoState.youtubeChapters,
    sbChapters,
    aiChapters,
    settings.chapterFilterMode,
    videoState.meta.durationSec
  );
}

function isVideoBusyInQueue(videoId: string): boolean {
  if (analyzingVideoIds.has(videoId)) return true;
  return queueJobs.some(
    (j) =>
      j.videoId === videoId &&
      (j.status === 'queued' || j.status === 'fetching_transcript' || j.status === 'analyzing')
  );
}

export function updateAnalyzeButtonState() {
  const btn = document.getElementById('analyze-api-btn') as HTMLButtonElement | null;
  if (!btn) return;
  const vid = videoState?.meta?.videoId;
  const state = analyzeButtonState(settings, Boolean(vid && analyzingVideoIds.has(vid)));
  btn.disabled = state.disabled;
  btn.textContent = state.label;
  btn.dataset.mode = state.mode;
  // U-2: without an engine the button routes to Settings instead of failing.
  btn.classList.toggle('btn-primary', state.mode !== 'setup');
  btn.classList.toggle('btn-setup', state.mode === 'setup');
  btn.title =
    state.mode === 'setup'
      ? 'No AI engine configured yet. Opens Settings, AI Engine.'
      : 'Analyze this video with your configured AI engine';
}

export function renderOpenTabsBar() {
  const bar = document.getElementById('open-tabs-bar');
  const list = document.getElementById('open-tabs-list');
  const queueAllBtn = document.getElementById('queue-open-tabs-btn') as HTMLButtonElement | null;
  if (!bar || !list) return;

  if (openYouTubeTabs.length < 2) {
    bar.classList.add('hidden');
    list.innerHTML = '';
    return;
  }

  bar.classList.remove('hidden');
  list.innerHTML = '';

  const savedIds = new Set(kbEntries.map((e) => e.videoId));
  let unsavedCount = 0;

  for (const t of openYouTubeTabs) {
    const isSaved = savedIds.has(t.videoId);
    const isBusy = isVideoBusyInQueue(t.videoId);
    if (!isSaved && !isBusy) unsavedCount += 1;

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = `open-tab-pill${t.id === activeTabId ? ' is-active' : ''}`;
    pill.title = `${t.title}\nClick to switch to this YouTube tab`;

    const dot = document.createElement('span');
    dot.className = `open-tab-dot${isBusy ? ' is-busy' : isSaved ? ' is-kb' : ''}`;

    const label = document.createElement('span');
    label.className = 'open-tab-title';
    label.textContent = t.title;

    pill.append(dot, label);
    pill.addEventListener('click', () => {
      setActiveTabId(t.id);
      const cached = tabStateByTabId.get(t.id);
      if (cached) {
        setVideoState(cached);
        renderWatchingTab();
        renderTranscriptTab();
      }
      renderOpenTabsBar();
      void chrome.tabs
        .update(t.id, { active: true })
        .then(() => {
          if (t.windowId) return chrome.windows.update(t.windowId, { focused: true });
        })
        .catch(() => {})
        .finally(() => {
          void syncActiveYouTubeTab();
        });
    });

    list.appendChild(pill);
  }

  if (queueAllBtn) {
    if (unsavedCount > 0) {
      queueAllBtn.textContent = `Queue All (${unsavedCount})`;
      queueAllBtn.disabled = false;
    } else {
      queueAllBtn.textContent = 'All in KB';
      queueAllBtn.disabled = false;
    }
  }
}

export function renderWatchingTab() {
  const noVideo = document.getElementById('no-video-card');
  const workspace = document.getElementById('video-workspace');
  if (!noVideo || !workspace) return;

  updateAnalyzeButtonState();
  renderSetupCard();

  if (!videoState?.meta) {
    setLastWatchingRenderSig('none');
    noVideo.classList.remove('hidden');
    workspace.classList.add('hidden');
    return;
  }

  setLastWatchingRenderSig(getWatchingRenderSignature());
  noVideo.classList.add('hidden');
  workspace.classList.remove('hidden');

  const meta = videoState.meta;
  const allSegs: SponsorSegment[] = [
    ...videoState.sponsorSegments,
    ...videoState.aiSponsors,
  ];
  const nonChapterSegs = allSegs.filter((s) => s.category !== 'chapter');
  const totalSponsorSec = Math.round(
    nonChapterSegs
      .filter((s) => !s.disabled && s.category !== 'poi_highlight')
      .reduce((acc, s) => acc + Math.max(0, s.endTime - s.startTime), 0)
  );

  (document.getElementById('video-title') as HTMLElement).textContent = meta.title;
  (document.getElementById('video-channel') as HTMLElement).textContent = meta.channelName;
  (document.getElementById('video-duration') as HTMLElement).textContent = formatTimestamp(
    meta.durationSec
  );

  const trBadge = document.getElementById('video-transcript-badge') as HTMLElement;
  if (videoState.transcriptStatus === 'ready') {
    trBadge.textContent = `${videoState.transcript.length} cues`;
    trBadge.className = 'pill pill-cyan';
  } else if (videoState.transcriptStatus === 'loading') {
    trBadge.textContent = 'Loading transcript...';
    trBadge.className = 'pill pill-neutral';
  } else {
    trBadge.textContent = 'No transcript';
    trBadge.className = 'pill pill-neutral';
  }

  const sbBadge = document.getElementById('video-sb-badge') as HTMLElement;
  if (nonChapterSegs.length > 0) {
    sbBadge.classList.remove('hidden');
    sbBadge.textContent = `SB: ${nonChapterSegs.length} (${formatTimestamp(totalSponsorSec)})`;
  } else {
    sbBadge.classList.add('hidden');
  }

  const kbSaved = document.getElementById('kb-saved-badge') as HTMLElement;
  kbSaved.classList.toggle('hidden', !videoState.kbEntry);

  // Transcript trust / ownership badge
  const trustBadge = document.getElementById('video-trust-badge');
  const mismatchAlert = document.getElementById('transcript-mismatch-alert');
  const tv = videoState.transcriptVerification;
  if (trustBadge) {
    trustBadge.classList.remove('is-verified', 'is-mismatch');
    if (!tv) {
      trustBadge.classList.add('hidden');
    } else if (tv.ok) {
      trustBadge.classList.remove('hidden');
      trustBadge.classList.add('is-verified');
      trustBadge.textContent = '✓ Verified';
      trustBadge.title = `Transcript verified for this video (${Math.round(tv.overlapRatio * 100)}% lexical match)`;
    } else {
      trustBadge.classList.remove('hidden');
      trustBadge.classList.add('is-mismatch');
      trustBadge.textContent = '⚠ Mismatch';
      trustBadge.title = tv.reason || 'Transcript may belong to a different video';
    }
  }
  if (mismatchAlert) {
    if (tv && !tv.ok) {
      mismatchAlert.classList.remove('hidden');
      mismatchAlert.textContent = `⚠ Transcript guard: ${tv.reason || 'Transcript mismatch detected'} Auto-cuts are paused — click ↻ to refresh captions.`;
    } else {
      mismatchAlert.classList.add('hidden');
    }
  }

  const undoBtn = document.getElementById('undo-last-skip-btn');
  if (undoBtn) {
    undoBtn.classList.toggle('hidden', !videoState.lastSkipInfo);
    if (videoState.lastSkipInfo) {
      undoBtn.title = `Undo last skip (Alt+Z): ${videoState.lastSkipInfo.reason}`;
    }
  }

  // Plans from the page are read through migrateWatchPlan (old keep / fast / skip plans included).
  if (draftWatchPlan && draftWatchPlan.videoId !== meta.videoId) {
    draftWatchPlan = migrateWatchPlan(videoState.activeWatchPlan);
  } else if (!draftWatchPlan && videoState.activeWatchPlan?.videoId === meta.videoId) {
    draftWatchPlan = migrateWatchPlan(videoState.activeWatchPlan);
  }
  syncPlanWithPins();
  if (currentNoveltyReport && currentNoveltyReport.videoId !== meta.videoId) {
    currentNoveltyReport = null;
  }

  renderCutPresets();
  renderPaceBar();
  renderWatchPlanPreview();
  renderNoveltyReport();

  const tldrWrap = document.getElementById('tldr-wrap');
  const tldrEl = document.getElementById('video-tldr') as HTMLElement;
  const tldrToggle = document.getElementById('tldr-toggle-btn') as HTMLButtonElement | null;
  if (videoState.kbEntry?.tldr) {
    tldrEl.textContent = videoState.kbEntry.tldr;
    tldrWrap?.classList.remove('hidden');
    if (tldrToggle) {
      tldrToggle.classList.toggle('hidden', videoState.kbEntry.tldr.length < 130);
    }
  } else {
    tldrWrap?.classList.add('hidden');
  }

  // Timeline bar
  (document.getElementById('timeline-current') as HTMLElement).textContent = formatTimestamp(
    videoState.currentTimeSec
  );
  (document.getElementById('timeline-total') as HTMLElement).textContent = formatTimestamp(
    meta.durationSec
  );

  const timeline = document.getElementById('visual-timeline') as HTMLElement;
  timeline.textContent = '';
  const duration = Math.max(1, meta.durationSec);
  const chapters = getMergedChapters();

  for (const ch of chapters) {
    const block = document.createElement('div');
    block.className = 'vt-chapter';
    const left = (ch.startTime / duration) * 100;
    const width = Math.max(0.5, ((ch.endTime - ch.startTime) / duration) * 100);
    block.style.left = `${left}%`;
    block.style.width = `${width}%`;
    block.title = `${formatTimestamp(ch.startTime)} ${ch.title}`;
    timeline.appendChild(block);
  }

  if (draftWatchPlan && draftWatchPlan.videoId === meta.videoId) {
    for (const seg of draftWatchPlan.segments) {
      const bar = document.createElement('div');
      bar.className =
        seg.action === 'focus' ? 'vt-plan-focus' : seg.action === 'normal' ? 'vt-plan-normal' : 'vt-plan-skip';
      bar.style.left = `${(seg.startSec / duration) * 100}%`;
      bar.style.width = `${Math.max(0.6, ((seg.endSec - seg.startSec) / duration) * 100)}%`;
      bar.title = `${cutActionLabel(seg.action, settings.focusPlaybackRate ?? 1)}: ${seg.title}`;
      timeline.appendChild(bar);
    }
  }

  const peaks = videoState.heatmapPeaks ?? [];
  for (const peak of peaks) {
    const mark = document.createElement('div');
    mark.className = 'vt-heat';
    mark.style.left = `${Math.min(99, (peak.startSec / duration) * 100)}%`;
    mark.title = `🔥 Most Replayed ${formatTimestamp(peak.startSec)} (${Math.round(peak.intensity * 100)}%)`;
    timeline.appendChild(mark);
  }

  const heatBar = document.getElementById('heatmap-peaks-bar');
  if (heatBar) {
    heatBar.textContent = '';
    if (peaks.length === 0) {
      heatBar.classList.add('hidden');
    } else {
      heatBar.classList.remove('hidden');
      const lbl = document.createElement('span');
      lbl.className = 'muted-small';
      lbl.textContent = '🔥 Most Replayed:';
      heatBar.appendChild(lbl);
      for (const peak of peaks) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'heatmap-chip mono';
        const durSec = Math.max(2, peak.endSec - peak.startSec);
        chip.textContent = `${formatTimestamp(peak.startSec)} (${durSec}s) · ${Math.round(peak.intensity * 100)}%`;
        chip.title = `Jump to replayed section ${formatTimestamp(peak.startSec)}–${formatTimestamp(peak.endSec)} (${Math.round(peak.intensity * 100)}%)`;
        chip.addEventListener('click', () => void seekVideo(peak.startSec));
        heatBar.appendChild(chip);
      }
    }
  }

  for (const seg of nonChapterSegs) {
    if (seg.disabled) continue;
    const block = document.createElement('div');
    block.className = 'vt-sponsor';
    const left = (seg.startTime / duration) * 100;
    const width =
      seg.actionType === 'poi'
        ? 1
        : Math.max(0.6, ((seg.endTime - seg.startTime) / duration) * 100);
    block.style.left = `${left}%`;
    block.style.width = `${width}%`;
    block.style.background = CATEGORY_COLORS[seg.category] || '#00d400';
    block.title = `${CATEGORY_LABELS[seg.category]} (${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)})`;
    timeline.appendChild(block);
  }

  const playhead = document.createElement('div');
  playhead.className = 'vt-playhead';
  playhead.style.left = `${Math.min(100, (videoState.currentTimeSec / duration) * 100)}%`;
  timeline.appendChild(playhead);

  // Mode chips
  document.querySelectorAll('#chapter-mode-chips .seg-btn').forEach((chip) => {
    const mode = (chip as HTMLElement).dataset.mode;
    chip.classList.toggle('active', mode === settings.chapterFilterMode);
  });

  renderInterestFilterBar();

  // Chapters list
  const chList = document.getElementById('chapters-list') as HTMLElement;
  chList.textContent = '';
  const activeCh = getActiveChapter(chapters, videoState.currentTimeSec);
  let hiddenSkippedCount = 0;
  const filteredChapters = chapters.filter((c) => {
    if (
      chapterSearch &&
      !`${c.title} ${c.summary ?? ''}`.toLowerCase().includes(chapterSearch.toLowerCase())
    ) {
      return false;
    }
    if (settings.hideIgnoredChapters) {
      const rel = evaluateChapterRelevance(c, settings).relevance;
      if (rel === 'skip') {
        hiddenSkippedCount += 1;
        return false;
      }
    }
    return true;
  });

  if (filteredChapters.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent =
      chapters.length === 0
        ? 'No chapters yet. Click "Analyze" or pick Claude / ChatGPT / Gemini above.'
        : hiddenSkippedCount > 0
          ? `All ${hiddenSkippedCount} matching chapters are hidden by your Don't Care filter.`
          : 'No chapters match your filter.';
    chList.appendChild(p);
  } else {
    for (const ch of filteredChapters) {
      const rel = evaluateChapterRelevance(ch, settings);
      const card = document.createElement('div');
      card.className = `item-card${activeCh?.id === ch.id ? ' active' : ''}${
        rel.relevance === 'skip' ? ' is-skip' : rel.relevance === 'must_watch' ? ' is-care' : ''
      }`;
      card.dataset.chapterId = ch.id;
      card.addEventListener('click', () => void seekVideo(ch.startTime));
      if (activeCh?.id === ch.id) card.setAttribute('aria-current', 'true');

      const top = document.createElement('div');
      top.className = 'item-top';

      const left = document.createElement('div');
      left.className = 'item-left';

      const ts = document.createElement('span');
      ts.className = 'ts-badge';
      ts.textContent = formatTimestamp(ch.startTime);

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = ch.title;

      left.append(ts, title);
      makeActivatable(left, `Seek to ${formatTimestamp(ch.startTime)}: ${ch.title}`);

      const right = document.createElement('div');
      right.className = 'item-right';

      const fb = document.createElement('div');
      fb.className = `feedback-btns${
        rel.relevance === 'must_watch' || rel.relevance === 'skip' ? ' has-active' : ''
      }`;

      const careBtn = document.createElement('button');
      careBtn.type = 'button';
      careBtn.className = `fb-btn${rel.relevance === 'must_watch' ? ' is-active-care' : ''}`;
      careBtn.textContent = '★';
      careBtn.title =
        rel.relevance === 'must_watch' ? 'Remove from Topics I Care About' : 'I care about this topic';
      careBtn.setAttribute('aria-label', careBtn.title);
      careBtn.setAttribute('aria-pressed', String(rel.relevance === 'must_watch'));
      careBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const res = toggleChapterCare(ch, settings);
        void saveInterestUpdate({
          topicsCare: res.topicsCare,
          topicsIgnore: res.topicsIgnore,
          topicsAllow: res.topicsAllow,
        }).then(() => {
          showBanner(
            res.action === 'cared'
              ? `Added "${res.topic}" to Topics I Care About`
              : `Removed "${res.topic}" from Topics I Care About`,
            'success'
          );
        });
      });

      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = `fb-btn${rel.relevance === 'skip' ? ' is-active-skip' : ''}`;
      skipBtn.textContent = rel.relevance === 'skip' ? '↩' : '⊘';
      skipBtn.title =
        rel.relevance === 'skip'
          ? 'Un-ignore this topic (stop auto-skipping)'
          : "Don't care — auto-skip this topic in future videos too";
      skipBtn.setAttribute('aria-label', skipBtn.title);
      skipBtn.setAttribute('aria-pressed', String(rel.relevance === 'skip'));
      skipBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const res = toggleChapterIgnore(ch, settings);
        void saveInterestUpdate({
          topicsIgnore: res.topicsIgnore,
          topicsCare: res.topicsCare,
          topicsAllow: res.topicsAllow,
        }).then(() => {
          showBanner(
            res.action === 'ignored'
              ? `Added "${res.topic}" to Don't Care list — auto-skipping!`
              : `Un-ignored "${res.topic}" — no longer skipping`,
            'success'
          );
        });
      });

      // #21: pin the chapter for this video — never skipped or suggested for skipping.
      const chPinned = currentPinnedSpans().some(
        (sp) =>
          sp.id === ch.id ||
          (Math.abs(sp.startSec - ch.startTime) < 0.5 && Math.abs(sp.endSec - ch.endTime) < 0.5)
      );
      if (chPinned) card.classList.add('is-pinned');
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = `fb-btn ch-pin-btn${chPinned ? ' is-active-pin' : ''}`;
      pinBtn.textContent = '📌';
      pinBtn.title = chPinned
        ? 'Unpin this chapter'
        : 'Pin this chapter: never skipped or suggested for skipping in this video';
      pinBtn.setAttribute('aria-label', chPinned ? `Unpin chapter ${ch.title}` : `Pin chapter ${ch.title}`);
      pinBtn.setAttribute('aria-pressed', String(chPinned));
      pinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void setSpanPinned({ id: ch.id, startSec: ch.startTime, endSec: ch.endTime, title: ch.title }, !chPinned);
      });

      fb.append(pinBtn, careBtn, skipBtn);
      if (chPinned) fb.classList.add('has-active');
      right.appendChild(fb);

      top.append(left, right);
      card.appendChild(top);

      if (rel.reason || ch.summary) {
        const sub = document.createElement('div');
        sub.className = 'item-sub';
        sub.textContent =
          rel.relevance === 'skip' && rel.reason
            ? `${rel.reason}${ch.summary ? ` · ${ch.summary}` : ''}`
            : ch.summary || rel.reason || '';
        card.appendChild(sub);
      }

      chList.appendChild(card);
    }

    if (hiddenSkippedCount > 0) {
      const hint = document.createElement('p');
      hint.className = 'muted-small';
      hint.textContent = `${hiddenSkippedCount} "Don't Care" chapter(s) hidden`;
      chList.appendChild(hint);
    }
  }

  // Sponsor segments list
  (document.getElementById('sb-summary-text') as HTMLElement).textContent =
    `${nonChapterSegs.length} segments`;
  const fluffToggle = document.getElementById('quick-autoskip-fluff-toggle') as HTMLInputElement | null;
  if (fluffToggle) {
    fluffToggle.checked = settings.categoryRules?.filler === 'skip';
  }
  const segList = document.getElementById('segments-list') as HTMLElement;
  segList.textContent = '';

  if (nonChapterSegs.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-small';
    p.textContent = 'No SponsorBlock or AI sponsor segments for this video.';
    segList.appendChild(p);
  } else {
    for (const seg of nonChapterSegs) {
      const card = document.createElement('div');
      card.className = 'item-card';
      card.addEventListener('click', () => void seekVideo(seg.startTime));

      const top = document.createElement('div');
      top.className = 'item-top';

      const left = document.createElement('div');
      left.className = 'item-left';

      const dot = document.createElement('span');
      dot.className = 'seg-dot';
      dot.style.background = CATEGORY_COLORS[seg.category] || '#00d400';

      const ts = document.createElement('span');
      ts.className = 'ts-badge';
      ts.textContent = `${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)}`;

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = CATEGORY_LABELS[seg.category] || seg.category;

      left.append(dot, ts, title);
      makeActivatable(
        left,
        `Seek to ${CATEGORY_LABELS[seg.category] || seg.category} at ${formatTimestamp(seg.startTime)}`
      );

      const segActions = document.createElement('div');
      segActions.className = 'kb-row-actions';

      const jumpPastBtn = document.createElement('button');
      jumpPastBtn.type = 'button';
      jumpPastBtn.className = 'btn btn-xs';
      jumpPastBtn.textContent = '⏭';
      jumpPastBtn.title = `Jump past this segment to ${formatTimestamp(seg.endTime)}`;
      jumpPastBtn.setAttribute('aria-label', jumpPastBtn.title);
      jumpPastBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void seekVideo(seg.endTime, { reason: 'Jumped past segment' });
      });

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-xs';
      const rule = settings.categoryRules?.[seg.category] ?? 'show';
      toggleBtn.textContent = seg.disabled
        ? 'Enable'
        : seg.source === 'ai'
          ? rule === 'skip'
            ? 'AI · Skip'
            : 'AI · Suggest'
          : 'Skip';
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeTabId) return;
        const nextDisabled = !seg.disabled;
        seg.disabled = nextDisabled;
        void sendTabMessage(activeTabId, {
          type: 'TOGGLE_SEGMENT_DISABLED',
          uuid: seg.uuid,
          disabled: nextDisabled,
        });
        renderWatchingTab();
      });

      segActions.append(jumpPastBtn, toggleBtn);
      top.append(left, segActions);
      card.appendChild(top);

      const segTranscriptSnippet = (() => {
        if (!videoState?.transcript?.length) return '';
        const winStart = Math.max(0, seg.startTime - 1);
        const winEnd = Math.max(seg.endTime + 1, seg.startTime + 8);
        const cues = videoState.transcript;
        const text = cues
          .filter((c, idx) => {
            const nextStart = cues[idx + 1]?.startSec;
            const cueEnd =
              c.durationSec && c.durationSec > 0
                ? c.startSec + c.durationSec
                : nextStart !== undefined
                  ? nextStart
                  : c.startSec + 8;
            return cueEnd > winStart && c.startSec < winEnd;
          })
          .map((c) => c.text.trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ');
        if (!text) return '';
        return text.length > 160 ? `“${text.slice(0, 157).trim()}…”` : `“${text}”`;
      })();

      if (seg.description || segTranscriptSnippet) {
        const sub = document.createElement('div');
        sub.className = 'item-sub';
        sub.textContent =
          seg.description && segTranscriptSnippet
            ? `${seg.description} — ${segTranscriptSnippet}`
            : seg.description || segTranscriptSnippet;
        card.appendChild(sub);
      }

      segList.appendChild(card);
    }
  }
}

export async function saveInterestUpdate(partial: Partial<ExtensionSettings>) {
  const res = await sendMessage<{ settings: ExtensionSettings }>({
    type: 'SETTINGS_SAVE',
    settings: partial,
  });
  setSettings(res.settings);
  renderInterestFilterBar();
  renderSettingsInterestChips();
  renderWatchingTab();
}

export function renderTopicChips(
  containerId: string,
  topics: string[],
  kind: 'ignore' | 'care',
  onRemove: (topic: string) => void
) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.textContent = '';

  if (topics.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'muted-small';
    empty.textContent = kind === 'ignore' ? 'No ignored topics yet.' : 'No priority topics yet.';
    container.appendChild(empty);
    return;
  }

  for (const topic of topics) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `topic-chip ${kind === 'ignore' ? 'topic-chip-ignore' : 'topic-chip-care'}`;
    chip.textContent = `${topic} ✕`;
    chip.title = `Remove "${topic}"`;
    chip.addEventListener('click', () => onRemove(topic));
    container.appendChild(chip);
  }
}

export function renderInterestFilterBar() {
  const autoSkipEl = document.getElementById('quick-autoskip-toggle') as HTMLInputElement | null;
  if (autoSkipEl) autoSkipEl.checked = settings.autoSkipIgnoredChapters;
  const hideEl = document.getElementById('hide-skipped-toggle') as HTMLInputElement | null;
  if (hideEl) hideEl.checked = settings.hideIgnoredChapters;

  const countLabel = document.getElementById('interest-count-label');
  if (countLabel) {
    countLabel.textContent = String(settings.topicsIgnore.length);
  }

  renderTopicChips('quick-ignore-chips', settings.topicsIgnore, 'ignore', (topic) => {
    void saveInterestUpdate({ topicsIgnore: removeTopic(settings.topicsIgnore, topic) });
  });
}

/** G-6 / K6: rebuild the "Target:" presets when the video (or its known duration) changes. */
function renderCutPresets() {
  const group = document.getElementById('cut-preset-group');
  const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
  if (!group || !input) return;
  const meta = videoState?.meta;
  const durationSec = meta?.durationSec ?? 0;
  const key = `${meta?.videoId ?? ''}|${durationSec}`;
  if (key === cutPresetKey) return;
  cutPresetKey = key;
  const presets = watchInPresets(durationSec);
  const selected = defaultWatchPreset(presets);
  group.textContent = '';
  for (const p of presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pace-opt-btn';
    btn.dataset.cutMin = String(p.minutes);
    btn.textContent = p.label;
    btn.title = p.title;
    group.appendChild(btn);
  }
  if (selected) input.value = String(selected.minutes);
  syncCutPresetSelection();
}

/** Marks the preset whose minutes equal the input value (none when a custom value is typed). */
function syncCutPresetSelection() {
  const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
  const val = Number(input?.value);
  document.querySelectorAll<HTMLButtonElement>('#cut-preset-group [data-cut-min]').forEach((b) => {
    const on = Number(b.dataset.cutMin) === val;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

/** Alt+Z inside the panel: same UNDO_LAST_SKIP the YouTube page uses (U-21). */
async function undoLastSkipFromPanel() {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) {
    showBanner('No YouTube video tab found to undo a skip in.', 'error');
    return;
  }
  try {
    const res = await sendTabMessage<{ ok?: boolean }>(tabId, { type: 'UNDO_LAST_SKIP' });
    if (res?.ok) showBanner('Undid last skip and restored playback position.', 'info');
    else showBanner('No skip to undo yet.', 'info');
  } catch {
    showBanner('Refresh the YouTube tab once (F5) so ChapterMind reconnects.', 'error');
  }
}

export function bindNowEvents() {
  // U-21: Alt+Z in the panel reverses the last skip on the YouTube tab.
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key.toLowerCase() !== 'z' && e.code !== 'KeyZ') return;
    e.preventDefault();
    void undoLastSkipFromPanel();
  });

  // Interest filter quick controls (Now Watching tab)
  document.getElementById('quick-autoskip-toggle')?.addEventListener('change', (e) => {
    void saveInterestUpdate({
      autoSkipIgnoredChapters: (e.currentTarget as HTMLInputElement).checked,
    });
  });

  document.getElementById('hide-skipped-toggle')?.addEventListener('change', (e) => {
    void saveInterestUpdate({
      hideIgnoredChapters: (e.currentTarget as HTMLInputElement).checked,
    });
  });

  const addQuickIgnore = () => {
    const input = document.getElementById('quick-ignore-input') as HTMLInputElement | null;
    const val = input?.value.trim() ?? '';
    if (!val) return;
    if (input) input.value = '';
    void saveInterestUpdate({
      topicsIgnore: addUniqueTopic(settings.topicsIgnore, val),
      topicsCare: removeTopic(settings.topicsCare, val),
    }).then(() => {
      showBanner(`Added "${val}" to Don't Care auto-skip list!`, 'success');
    });
  };
  document.getElementById('quick-ignore-add-btn')?.addEventListener('click', addQuickIgnore);
  document.getElementById('quick-ignore-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addQuickIgnore();
    }
  });

  document.getElementById('refresh-btn')?.addEventListener('click', async () => {
    hideBanner();
    if (activeTabId) {
      await sendTabMessage(activeTabId, { type: 'REFRESH_VIDEO' }).catch(() => {});
    }
    await syncActiveYouTubeTab();
  });

  document.getElementById('visual-timeline')?.addEventListener('click', (e) => {
    if (!videoState?.meta) return;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    void seekVideo(ratio * videoState.meta.durationSec);
  });

  document.getElementById('prev-ch-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const target = getAdjacentChapter(getMergedChapters(), videoState.currentTimeSec, 'prev');
    if (target) void seekVideo(target.startTime);
  });

  document.getElementById('next-ch-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const target = getAdjacentChapter(getMergedChapters(), videoState.currentTimeSec, 'next');
    if (target) void seekVideo(target.startTime);
  });

  document.getElementById('quick-autoskip-fluff-toggle')?.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  document.getElementById('quick-autoskip-fluff-toggle')?.addEventListener('change', async (e) => {
    const on = (e.currentTarget as HTMLInputElement).checked;
    const res = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: {
        categoryRules: {
          ...settings.categoryRules,
          filler: on ? 'skip' : 'show',
        },
      },
    });
    setSettings(res.settings);
    renderWatchingTab();
    showBanner(
      on
        ? 'Auto-Fluff ON: AI-detected segments (fluff, promo, repeats) now skip automatically. Alt+Z undoes any skip.'
        : 'Auto-Fluff OFF: AI-detected segments are shown as Skip? suggestions only.',
      'info'
    );
  });

  document.getElementById('deep-skip-scan-btn')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!videoState?.meta) return;
    if (videoState.transcript.length === 0) {
      showErrorBanner(new Error('No transcript loaded yet for this video.'), 'No transcript');
      return;
    }
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = 'Scanning…';
    const meta = videoState.meta;
    const transcript = videoState.transcript;
    const sponsorSegments = videoState.sponsorSegments;
    try {
      const res = await runLongJob(
        { label: 'Deep Scan: looking for fluff and self-promo', trigger: btn, timeoutMs: JOB_WAIT_MS.ai },
        () =>
          sendMessage<{ segments: SponsorSegment[] }>({
            type: 'DEEP_SKIP_SCAN',
            meta,
            transcript,
            sponsorSegments,
          })
      );
      if (!videoState || videoState.meta?.videoId !== meta.videoId) return;
      videoState.aiSponsors = res.segments ?? [];
      renderWatchingTab();
      const drawer = document.getElementById('sb-drawer') as HTMLDetailsElement | null;
      if (drawer) drawer.open = true;
      showBanner(
        res.segments.length > 0
          ? `Found ${res.segments.length} skippable fluff/promo segment(s)!`
          : 'No extra fluff or promo segments found — this video is pretty tight!',
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Deep Skip Scan failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '✂ Deep Scan';
    }
  });

  // Hero Cut & Novelty Prompt Box controls
  // G-6: presets are rebuilt per video (renderCutPresets), so listen on the group.
  document.getElementById('cut-preset-group')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-cut-min]');
    if (!btn) return;
    const mins = Number(btn.dataset.cutMin) || 12;
    const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
    if (input) input.value = String(mins);
    syncCutPresetSelection();
  });
  document.getElementById('cut-budget-input')?.addEventListener('input', () => syncCutPresetSelection());

  document.getElementById('plan-cut-btn')?.addEventListener('click', async (e) => {
    if (!videoState?.meta) return;
    if (videoState.transcriptVerification && !videoState.transcriptVerification.ok) {
      showErrorBanner(
        new Error('Transcript verification failed — refresh captions before planning.'),
        'Transcript mismatch'
      );
      return;
    }
    const btn = e.currentTarget as HTMLButtonElement;
    const goalPrompt =
      (document.getElementById('cut-goal-input') as HTMLTextAreaElement | null)?.value.trim() ||
      'Focus on live demos, core insights, and skip basic intro/setup.';
    const budgetMinutes = Math.max(
      1,
      Math.min(600, Number((document.getElementById('cut-budget-input') as HTMLInputElement | null)?.value) || 12)
    );
    btn.textContent = 'Planning…';
    const meta = videoState.meta;
    const chapters = getMergedChapters();
    const transcript = videoState.transcript;
    const sponsorSegments = [...videoState.sponsorSegments, ...videoState.aiSponsors];
    try {
      const res = await runLongJob(
        { label: `Planning a ${budgetMinutes}m target`, trigger: btn, timeoutMs: JOB_WAIT_MS.ai },
        () =>
          sendMessage<{ plan: WatchPlan; usedAi: boolean }>({
            type: 'PLAN_WATCH_CUT',
            meta,
            chapters,
            transcript,
            sponsorSegments,
            goalPrompt,
            budgetMinutes,
            protectedIds: currentPinnedSpans().map((sp) => sp.id),
            protectedSpans: currentPinnedSpans(),
            baseRate: viewerBaseRate(),
          })
      );
      draftWatchPlan = migrateWatchPlan(res.plan);
      renderWatchingTab();
      if (draftWatchPlan) {
        showBanner(
          `Plan ready (${res.usedAi ? 'AI-ranked' : 'local-ranked'}): ${formatWatchPlanSummary(summarizeWatchPlan(draftWatchPlan, viewerBaseRate()), viewerBaseRate())}. Review below and click ▶ Start.`,
          'success'
        );
      }
    } catch (err) {
      showErrorBanner(err, 'Failed to build the plan', { retry: () => btn.click() });
    } finally {
      btn.textContent = '🎯 Plan';
    }
  });

  document.getElementById('whats-new-btn')?.addEventListener('click', async (e) => {
    if (!videoState?.meta) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = 'Comparing…';
    const meta = videoState.meta;
    const chapters = getMergedChapters();
    const transcript = videoState.transcript;
    try {
      const res = await runLongJob(
        { label: 'Comparing with your Library', trigger: btn, timeoutMs: JOB_WAIT_MS.ai },
        () =>
          sendMessage<{ report: NoveltyReport; usedAi: boolean }>({
            type: 'CHECK_VIDEO_NOVELTY',
            meta,
            chapters,
            transcript,
          })
      );
      currentNoveltyReport = res.report;
      renderNoveltyReport();
      showBanner(
        `${res.report.noveltyScore}% New to You (compared against ${res.report.comparedCount} kept Library videos).`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'Novelty comparison failed', { retry: () => btn.click() });
    } finally {
      btn.textContent = '🆕 New?';
    }
  });

  document.getElementById('undo-last-skip-btn')?.addEventListener('click', () => {
    void undoLastSkipFromPanel();
  });

  // Smart Pace popover toggle + custom speed controls
  document.getElementById('pace-popover-toggle')?.addEventListener('click', (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const bar = document.getElementById('pace-bar');
    if (!bar) return;
    const isNowOpen = !bar.classList.toggle('hidden');
    btn.classList.toggle('is-open', isNowOpen);
    btn.setAttribute('aria-expanded', String(isNowOpen));
  });

  document.getElementById('pace-wpm-badge')?.addEventListener('click', () => {
    document.getElementById('pace-gaps-list')?.classList.toggle('hidden');
  });

  document.getElementById('pace-auto-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const pace = estimateSpeakerPace(
      videoState.transcript,
      videoState.sponsorSegments,
      settings.targetWpm ?? 185
    );
    const target = pace ? pace.recommendedRate : 1.5;
    void setVideoPlaybackRate(target).then(() => {
      showBanner(
        pace
          ? `Speaker is ${pace.wpm} WPM (${pace.label}) → set speed to ${target.toFixed(2)}x!`
          : `Set playback speed to ${target.toFixed(2)}x.`,
        'success'
      );
    });
  });

  document.getElementById('pace-dec-btn')?.addEventListener('click', () => {
    const cur = normalizePlaybackRate(videoState?.playbackRate ?? 1);
    void setVideoPlaybackRate(cur - 0.1);
  });

  document.getElementById('pace-inc-btn')?.addEventListener('click', () => {
    const cur = normalizePlaybackRate(videoState?.playbackRate ?? 1);
    void setVideoPlaybackRate(cur + 0.1);
  });

  document.getElementById('pace-reset-btn')?.addEventListener('click', () => {
    void setVideoPlaybackRate(1.0);
  });

  document.getElementById('pace-rate-input')?.addEventListener('change', (e) => {
    const val = Number((e.currentTarget as HTMLInputElement).value);
    if (Number.isFinite(val)) void setVideoPlaybackRate(val);
  });

  document.getElementById('pace-dynamic-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'window' ? 'off' : 'window';
    await setPaceMode(next);
    showBanner(
      next === 'window'
        ? `Windowed Dynamic Pace ON (${settings.dynamicWindowSec ?? 60}s rolling window).`
        : 'Windowed Dynamic Pace OFF.',
      'info'
    );
  });

  document.getElementById('pace-chapter-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'chapter' ? 'off' : 'chapter';
    await setPaceMode(next);
    showBanner(
      next === 'chapter'
        ? 'Per-Chapter Pace ON — speed adapts automatically for each chapter.'
        : 'Per-Chapter Pace OFF.',
      'info'
    );
  });

  document.getElementById('pace-silence-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'silence' ? 'off' : 'silence';
    await setPaceMode(next);
    showBanner(
      next === 'silence'
        ? `Live Audio Silence Boost ON — pauses < ${settings.silenceThresholdDb ?? -38} dB speed up to ${(settings.silenceBoostRate ?? 2.5).toFixed(1)}x!`
        : 'Live Audio Silence Boost OFF.',
      'info'
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-pace-win]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const win = Number(btn.dataset.paceWin);
      if (!Number.isFinite(win)) return;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { dynamicWindowSec: win },
      });
      setSettings(res.settings);
      renderPaceBar();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-sil-rate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rate = Number(btn.dataset.silRate);
      if (!Number.isFinite(rate)) return;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { silenceBoostRate: rate },
      });
      setSettings(res.settings);
      renderPaceBar();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-sil-db]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const db = Number(btn.dataset.silDb);
      if (!Number.isFinite(db)) return;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { silenceThresholdDb: db },
      });
      setSettings(res.settings);
      renderPaceBar();
    });
  });

  document.getElementById('pace-crisp-btn')?.addEventListener('click', async () => {
    const nextEnabled = !settings.crispVoiceEnabled;
    try {
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { crispVoiceEnabled: nextEnabled },
      });
      setSettings(res.settings);
      renderPaceBar();
      showBanner(
        nextEnabled
          ? 'Crisp Voice ON — real-time EQ & compression active for clear fast speech.'
          : 'Crisp Voice OFF — bypassed to raw YouTube audio.',
        'info'
      );
    } catch {
      showBanner('Could not toggle Crisp Voice.', 'error');
    }
  });

  document.getElementById('tldr-toggle-btn')?.addEventListener('click', (e) => {
    const tldr = document.getElementById('video-tldr');
    const btn = e.currentTarget as HTMLButtonElement;
    if (!tldr) return;
    const expanded = !tldr.classList.toggle('clamped');
    btn.textContent = expanded ? 'Less' : 'More';
  });

  document.querySelectorAll('#chapter-mode-chips .seg-btn').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const mode = (chip as HTMLElement).dataset.mode as ChapterFilterMode;
      const res = await sendMessage<{ settings: ExtensionSettings }>({
        type: 'SETTINGS_SAVE',
        settings: { chapterFilterMode: mode },
      });
      setSettings(res.settings);
      renderWatchingTab();
    });
  });

  document.getElementById('chapter-search')?.addEventListener('input', (e) => {
    chapterSearch = (e.target as HTMLInputElement).value;
    renderWatchingTab();
  });

  // Analyze via API (safe across concurrent multi-tab / multi-video switches)
  document.getElementById('analyze-api-btn')?.addEventListener('click', async (e) => {
    if ((e.currentTarget as HTMLElement).dataset.mode === 'setup') {
      openAiEngineSettings();
      return;
    }
    if (!videoState?.meta) return;
    if (videoState.transcript.length === 0) {
      showErrorBanner(new Error('No transcript available for this video yet.'), 'No transcript');
      return;
    }

    const targetMeta = videoState.meta;
    const targetVideoId = targetMeta.videoId;
    if (analyzingVideoIds.has(targetVideoId)) return;

    const targetTranscript = [...videoState.transcript];
    const targetChapters = [...videoState.youtubeChapters];
    const targetSponsors = [...videoState.sponsorSegments];

    analyzingVideoIds.add(targetVideoId);
    updateAnalyzeButtonState();
    renderOpenTabsBar();

    try {
      const res = await runLongJob(
        {
          label: `Analyzing "${targetMeta.title.slice(0, 36)}" with ${engineName()}`,
          timeoutMs: JOB_WAIT_MS.ai,
        },
        () =>
          sendMessage<{ entry: KnowledgeEntry }>({
            type: 'ANALYZE_VIDEO_API',
            meta: targetMeta,
            transcript: targetTranscript,
            youtubeChapters: targetChapters,
            sponsorSegments: targetSponsors,
          })
      );

      for (const [tid, st] of tabStateByTabId.entries()) {
        if (st.meta?.videoId === res.entry.videoId) {
          tabStateByTabId.set(tid, {
            ...st,
            kbEntry: res.entry,
            aiSponsors: res.entry.aiSponsors,
          });
        }
      }

      if (videoState?.meta?.videoId === res.entry.videoId) {
        videoState.kbEntry = res.entry;
        videoState.aiSponsors = res.entry.aiSponsors;
        renderWatchingTab();
      }
      await loadKb();
      showBanner(
        `Saved ${res.entry.chapters.length} AI chapters for "${res.entry.title.slice(0, 36)}"!`,
        'success'
      );
    } catch (err) {
      showErrorBanner(err, 'API analysis failed', {
        retry: () => document.getElementById('analyze-api-btn')?.click(),
      });
    } finally {
      analyzingVideoIds.delete(targetVideoId);
      updateAnalyzeButtonState();
      renderOpenTabsBar();
      if (settings.apiProvider === 'openrouter') void loadOpenRouterStatus(false);
    }
  });

  // Subscription Bridge buttons (Gemini / ChatGPT / Claude)
  document.querySelectorAll('[data-bridge-provider]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!videoState?.meta) return;
      if (videoState.transcript.length === 0) {
        showErrorBanner(new Error('No transcript loaded yet for this video.'), 'No transcript');
        return;
      }
      const provider = (btn as HTMLElement).dataset.bridgeProvider as SubscriptionProvider;
      try {
        const res = await sendMessage<{ prompt: string }>({
          type: 'START_SUBSCRIPTION_BRIDGE',
          provider,
          kind: 'analyze_video',
          meta: videoState.meta,
          transcript: videoState.transcript,
          youtubeChapters: videoState.youtubeChapters,
          sponsorSegments: videoState.sponsorSegments,
          tabId: activeTabId ?? undefined,
        });
        await navigator.clipboard.writeText(res.prompt).catch(() => {});
        showBanner(
          `Opened ${provider} & copied sponsor-free prompt! Use the floating Bridge Pill ("Paste Prompt" → "Capture Reply") or paste below.`,
          'success'
        );
      } catch (err) {
        showErrorBanner(err, 'Could not launch bridge');
      }
    });
  });

  // Manual Paste Reply
  document.getElementById('toggle-manual-paste-btn')?.addEventListener('click', () => {
    document.getElementById('manual-paste-box')?.classList.toggle('hidden');
  });

  document.getElementById('copy-prompt-only-btn')?.addEventListener('click', async () => {
    if (!videoState?.meta || videoState.transcript.length === 0) {
      showBanner('Need an active YouTube video with transcript first.', 'error');
      return;
    }
    const stripped = stripSponsorSegmentsFromTranscript(
      videoState.transcript,
      videoState.sponsorSegments
    );
    const { buildVideoAnalysisPrompt } = await import('../../shared/prompts');
    const { formatTranscriptForPrompt } = await import('../../shared/transcript');
    const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
    const prompt = buildVideoAnalysisPrompt(
      videoState.meta,
      formatted.text,
      videoState.youtubeChapters,
      videoState.sponsorSegments.filter((s) => s.category !== 'chapter').length,
      {
        topicsCare: settings.topicsCare,
        topicsIgnore: settings.topicsIgnore,
      }
    );
    await navigator.clipboard.writeText(prompt);
    showBanner('Copied sponsor-free AI prompt to clipboard!', 'success');
  });

  document.getElementById('import-manual-btn')?.addEventListener('click', async () => {
    if (!videoState?.meta) return;
    const rawText = (document.getElementById('manual-paste-input') as HTMLTextAreaElement).value;
    if (!rawText.trim()) {
      showBanner('Paste the AI reply JSON first.', 'error');
      return;
    }
    try {
      const res = await sendMessage<{ entry: KnowledgeEntry }>({
        type: 'PARSE_MANUAL_ANALYSIS',
        rawText,
        meta: videoState.meta,
        transcript: videoState.transcript,
        sponsorSegments: videoState.sponsorSegments,
      });
      videoState.kbEntry = res.entry;
      videoState.aiSponsors = res.entry.aiSponsors;
      document.getElementById('manual-paste-box')?.classList.add('hidden');
      renderWatchingTab();
      await loadKb();
      showBanner(`Imported ${res.entry.chapters.length} chapters into KB!`, 'success');
    } catch (err) {
      showErrorBanner(err, 'Failed to parse reply');
    }
  });

  document.getElementById('queue-open-tabs-btn')?.addEventListener('click', async () => {
    try {
      const res = await sendMessage<{
        ok: boolean;
        queuedCount: number;
        skippedSavedCount: number;
        jobs: QueueJob[];
      }>({ type: 'QUEUE_ADD_OPEN_TABS', onlyUnsaved: true });
      setQueueJobs(res.jobs ?? []);
      renderQueueCard();
      renderOpenTabsBar();
      if (res.queuedCount > 0) {
        showBanner(
          `Queued ${res.queuedCount} open YouTube video${res.queuedCount > 1 ? 's' : ''} in Library → Headless Queue!`,
          'success'
        );
      } else {
        showBanner(
          `All ${res.skippedSavedCount} open YouTube videos are already in your Library.`,
          'info'
        );
      }
    } catch (err) {
      showErrorBanner(err, 'Could not queue open tabs');
    }
  });
}
