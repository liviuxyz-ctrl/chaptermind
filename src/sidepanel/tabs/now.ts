/** Now tab: video header, speed and voice, plan, chapters, segments, open-tabs bar. */
import type {
  Chapter,
  ChapterFilterMode,
  FrameSnapMode,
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
import { annotateHeatmapPeaks, peakReelDurationSec } from '../../shared/heatmap';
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
  formatPlanMinutes,
  formatWatchPlanSummary,
  migrateWatchPlan,
  nextCutAction,
  recalculateWatchPlanTotals,
  summarizeWatchPlan,
  unpinPlanSegments,
  type WatchPlan,
  type WatchPlanSegment,
} from '../../shared/watch-plan';
import type { ProtectedSpan } from '../../shared/protected-spans';
import type { NoveltyItem, NoveltyReport } from '../../shared/novelty';
import { analyzeMessageType, isEphemeralEntry, type EphemeralEntry } from '../../shared/ephemeral-analysis';
import type { ActiveVideoState, RuntimeMessage } from '../../shared/types';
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
  sendMessageRaw,
  sendTabMessage,
  resolveTargetYouTubeTabId,
  openOrSeekVideo,
  syncActiveYouTubeTab,
} from '../messaging';
import { escapeHtmlBasic, preserveFocus } from '../dom-utils';
import { S } from '../strings';
import { icon } from '../icons';
import { showBanner, hideBanner, showErrorBanner } from '../components/banner';
import { JOB_WAIT_MS, isJobCancelled, newJobId, runLongJob } from '../components/job-row';
import { mountAskVideo, type AskVideoHandle } from '../components/ask-video';
import { mountEphemeralBar, type EphemeralBarHandle } from '../components/ephemeral-bar';
import { createTabWatchlist, fetchWatchlistScores, renderWatchlistBadge } from '../components/watchlist-badge';
import { openAiEngineSettings } from '../components/tab-nav';
import { renderSetupCard } from '../components/setup-card';
import { button, iconButton, setButtonLabel } from '../components/button';
import { chip, pill, removableChip, setChipPressed, setPill } from '../components/chip';
import { bindMenu, createMenu, setMenuItemChecked, type MenuEntry } from '../components/menu';
import { bindDisclosure, type DisclosureController } from '../components/disclosure';
import { emptyState } from '../components/empty-state';
import {
  renderFrameFailure,
  renderFrameList,
  renderFramePending,
  renderFrameResult,
  renderPasteZone,
} from '../components/frame-artifact';
import {
  bindHoverFramePreview,
  hideFramePreview,
  openStoryboardModal,
  showFramePreview,
} from '../components/frame-preview';
import {
  frameCaptureMessage,
  isFrameCaptureErrorCode,
  sanitizeFrameArtifacts,
  type FrameCaptureErrorCode,
  type FrameCaptureResult,
} from '../../shared/frame-artifact';
import { frameRecoveryActions, type FrameRecoveryAction, type FrameSnapReply } from '../../shared/frame-recovery';
import { encodePastedImage } from '../frame-image';
import { renderTranscriptTab } from './transcript';
import { loadKb, renderQueueCard } from './library';
import { renderSettingsInterestChips, loadOpenRouterStatus, engineName } from './settings';

const analyzingVideoIds = new Set<string>();
let chapterSearch = '';
let draftWatchPlan: WatchPlan | null = null;
let currentNoveltyReport: NoveltyReport | null = null;
/** G-6: `${videoId}|${durationSec}` the "Target:" presets were last built for. */
let cutPresetKey = '';
/** Whether the "Most replayed" list is expanded (kept across re-renders). */
let peaksOpen = false;
/** Whether the "On screen" saved-frames drawer on the Now tab is expanded. */
let nowFramesOpen = false;
/** Saved playback spot before jumping to a Most Replayed peak (for "Back to MM:SS"). */
let peakReturnVideoId: string | null = null;
let peakReturnSec: number | null = null;

let paceCtrl: DisclosureController | null = null;
let sbCtrl: DisclosureController | null = null;
let skipEditorCtrl: DisclosureController | null = null;

/** F1 "Ask this video" (opened from More) and F4 "Not saved" bar; both mounted once. */
let askHandle: AskVideoHandle | null = null;
let ephemeralBar: EphemeralBarHandle | null = null;
/** Video the Ask box and the "Not saved" bar were last prepared for (reset / refresh on change). */
let preparedForVideoId: string | null | undefined;
/**
 * F4: videos whose unsaved analysis was discarded here. Until the YouTube tab reloads its context,
 * its broadcasts still carry that analysis; drop it so the chapters do not reappear.
 */
const discardedEphemeral = new Set<string>();

/** F2: watchlist scores for the open-tabs bar, fetched once per set of open videos and topics. */
const tabWatchlist = createTabWatchlist();

export function invalidateTabWatchlist() {
  tabWatchlist.invalidate();
  renderOpenTabsBar();
}

function cancelPanelJob(jobId: string) {
  void sendMessage({ type: 'CANCEL_JOB', jobId }).catch(() => {});
}

/** A cancelled job is reported as a neutral note, everything else as an error banner. */
function reportJobFailure(err: unknown, what: string, fallback: string, opts: { retry?: () => void } = {}) {
  if (isJobCancelled(err)) {
    showBanner(S.jobCancelled(what), 'info');
    return;
  }
  showErrorBanner(err, fallback, opts);
}

/**
 * Applied to every state that comes from a YouTube tab: drops an unsaved analysis the user just
 * discarded (the tab reloads its context right after; this covers the broadcasts in between).
 */
export function filterIncomingState(state: ActiveVideoState | null): ActiveVideoState | null {
  const id = state?.meta?.videoId;
  if (!state || !id || !discardedEphemeral.has(id)) return state;
  if (state.kbEntry && isEphemeralEntry(state.kbEntry)) {
    state.kbEntry = null;
    state.aiSponsors = [];
    return state;
  }
  discardedEphemeral.delete(id);
  return state;
}

function isUnsavedEntry(entry: KnowledgeEntry | null | undefined): boolean {
  return Boolean(entry && isEphemeralEntry(entry));
}

/** Writes an analysis result into every cached tab state for that video and the current one. */
function applyEntryToStates(entry: KnowledgeEntry | null, videoId: string) {
  for (const [tid, st] of tabStateByTabId.entries()) {
    if (st.meta?.videoId === videoId) {
      tabStateByTabId.set(tid, { ...st, kbEntry: entry, aiSponsors: entry?.aiSponsors ?? [] });
    }
  }
  if (videoState?.meta?.videoId === videoId) {
    videoState.kbEntry = entry;
    videoState.aiSponsors = entry?.aiSponsors ?? [];
  }
}

/** Called from renderWatchingTab: on a new video, reset the Ask box and re-read the unsaved store. */
function prepareForVideo(videoId: string | null) {
  if (videoId === preparedForVideoId) return;
  preparedForVideoId = videoId;
  askHandle?.reset();
  void ephemeralBar?.refresh(videoId);
  closeFrameBox(false);
}

// ---- Snap frame (preview, v0.4 Phase 5) ---------------------------------------------------------

/** The More menu items exist only while the `frameArtifactsEnabled` preview setting is on. */
function syncSnapFrameMenuItem() {
  for (const id of ['snap-frame-menu-item', 'paste-frame-menu-item', 'now-snap-menu-wrap']) {
    const item = document.getElementById(id);
    if (item) item.hidden = settings.frameArtifactsEnabled !== true;
  }
  if (settings.frameArtifactsEnabled !== true) closeFrameBox(false);
}

function closeFrameBox(restoreFocus: boolean) {
  const box = document.getElementById('frame-artifact-box');
  if (!box || box.classList.contains('hidden')) return;
  box.classList.add('hidden');
  box.classList.remove('frame-failure', 'frame-pending');
  box.textContent = '';
  if (restoreFocus) document.getElementById('now-more-btn')?.focus();
}

function getPeakReturnSec(): number | null {
  const vid = videoState?.meta?.videoId;
  if (!vid || peakReturnVideoId !== vid || peakReturnSec === null) return null;
  return peakReturnSec;
}

function rememberReturnSpot(targetSec: number) {
  const vid = videoState?.meta?.videoId;
  if (!vid) return;
  const cur = Math.max(0, Math.floor(videoState?.currentTimeSec ?? 0));
  if (peakReturnVideoId !== vid) {
    peakReturnVideoId = vid;
    peakReturnSec = null;
  }
  if (peakReturnSec === null && Math.abs(cur - targetSec) >= 5) {
    peakReturnSec = cur;
  }
}

async function returnFromPeakJump() {
  const target = getPeakReturnSec();
  if (target === null) return;
  peakReturnSec = null;
  const tabId = await resolveTargetYouTubeTabId();
  if (tabId && videoState?.peakReel?.active) {
    await sendTabMessage(tabId, { type: 'STOP_PEAK_REEL' }).catch(() => {});
    if (videoState) videoState.peakReel = null;
  }
  await seekVideo(target);
  renderWatchingTab();
}

function getReturnAction(): { label: string; onReturn: () => void } | undefined {
  const sec = getPeakReturnSec();
  if (sec === null) return undefined;
  return {
    label: S.peakBackTo(formatTimestamp(sec)),
    onReturn: () => void returnFromPeakJump(),
  };
}

/** Shows an inline loading card in #frame-artifact-box immediately and scrolls it into view. */
export function showFramePending(label: string = S.frameReading) {
  const box = document.getElementById('frame-artifact-box');
  if (!box || settings.frameArtifactsEnabled !== true) return;
  renderFramePending(box, label, getReturnAction());
}

/** Renders the current video's saved frame artifacts directly on the Now tab. */
function renderNowSavedFrames() {
  const bar = document.getElementById('now-frames-bar');
  if (!bar) return;
  bar.textContent = '';
  const entry = videoState?.kbEntry;
  const artifacts = settings.frameArtifactsEnabled === true ? sanitizeFrameArtifacts(entry?.frameArtifacts) : [];
  if (!entry || artifacts.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'link-btn now-frames-toggle';
  trigger.appendChild(icon('camera', 13));
  trigger.appendChild(document.createTextNode(S.nowSavedFrames(artifacts.length)));
  trigger.appendChild(icon(nowFramesOpen ? 'chevron-down' : 'chevron-right', 12));
  trigger.setAttribute('aria-expanded', String(nowFramesOpen));
  trigger.dataset.focusKey = 'now-frames:toggle';

  const body = document.createElement('div');
  body.id = 'now-frames-list';
  body.className = nowFramesOpen ? '' : 'hidden';
  trigger.setAttribute('aria-controls', body.id);

  const list = renderFrameList(entry.videoId, artifacts, {
    onSeek: (sec) => {
      rememberReturnSpot(sec);
      void seekVideo(sec);
      renderWatchingTab();
    },
    onRemove: async (art) => {
      try {
        const res = await sendMessage<{ entry?: KnowledgeEntry }>({
          type: 'FRAME_ARTIFACT_DELETE',
          videoId: entry.videoId,
          artifactId: art.id,
        });
        if (res?.entry) applyEntryToStates(res.entry, res.entry.videoId);
        renderWatchingTab();
        void loadKb();
        showBanner(S.frameRemoved(formatTimestamp(art.timeSec)), 'success');
      } catch (err) {
        showErrorBanner(err, S.frameRemoveFailed);
      }
    },
  });
  if (list) body.appendChild(list);

  trigger.addEventListener('click', () => {
    nowFramesOpen = !nowFramesOpen;
    preserveFocus(bar, () => renderNowSavedFrames());
  });
  bar.append(trigger, body);
}

/** Preview on and (for OCR / Diagram modes) a search index set up; 0-AI Photo Note works without Worker. */
function frameReady(mode: FrameSnapMode = 'ocr'): boolean {
  if (settings.frameArtifactsEnabled !== true) {
    showBanner('Turn on Snap frame in Settings to capture a picture.', 'error');
    return false;
  }
  if (mode !== 'note' && (settings.aiLocalOnly || !settings.ragEnabled || !settings.ragEndpointUrl?.trim())) {
    const message = settings.aiLocalOnly ? 'Local-only AI blocks frame analysis.' : S.frameNeedsIndex;
    showErrorBanner(new Error(message), S.frameFailed);
    const box = document.getElementById('frame-artifact-box');
    if (box) {
      const feature = mode === 'diagram' ? 'Diagram generation' : 'Text recognition';
      renderFrameFailure(box, {
        message: `${feature} needs a vision Worker. You can still save a photo without AI.`,
        actions: [{ label: 'Save Photo Note', onClick: () => void snapFrame({ mode: 'note' }) }],
      }, () => closeFrameBox(true));
    }
    return false;
  }
  return true;
}

function frameActionHandler(action: FrameRecoveryAction, mode: FrameSnapMode, retry: () => void): () => void {
  switch (action) {
    case 'retry':
      return retry;
    case 'screenshot':
      return () => void snapScreenshot(mode);
    case 'paste':
      return () => openPasteZone(mode);
  }
}

/** Failure card: what happened in plain words and each next step as a button. */
function showFrameFailure(code: FrameCaptureErrorCode, mode: FrameSnapMode, retry: () => void) {
  const box = document.getElementById('frame-artifact-box');
  if (!box) return;
  const actions = frameRecoveryActions(code).map((a) => ({ label: S.frameActionLabels[a], onClick: frameActionHandler(a, mode, retry) }));
  renderFrameFailure(box, { message: frameCaptureMessage(code), actions }, () => closeFrameBox(true));
}

/**
 * Shared ending of every way in (page capture, screenshot, paste, right-click menu): a capture
 * failure becomes the failure card, any other failure the usual friendly error banner, success the
 * result card.
 */
export function showFrameSnapReply(
  reply: FrameSnapReply,
  mode: FrameSnapMode = 'ocr',
  retry: () => void = () => void snapFrame({ mode })
) {
  if (!reply.ok) {
    if (isFrameCaptureErrorCode(reply.code)) {
      showFrameFailure(reply.code, mode, retry);
      return;
    }
    closeFrameBox(false);
    const msg = reply.code === 'not-configured' ? S.frameNeedsIndex : reply.error || S.frameFailed;
    showErrorBanner(new Error(msg), S.frameFailed, { retry });
    return;
  }
  applyEntryToStates(reply.entry, reply.entry.videoId);
  const box = document.getElementById('frame-artifact-box');
  if (box) {
    box.classList.remove('frame-failure', 'frame-pending');
    renderFrameResult(box, reply.artifact, {
      onSeek: (sec) => void seekVideo(sec),
      onCopy: (text) => {
        navigator.clipboard
          .writeText(text)
          .then(() => showBanner(S.frameCopied, 'success'))
          .catch(() => showBanner(S.copyFailed, 'error'));
      },
      onClose: () => closeFrameBox(true),
      returnAction: getReturnAction(),
    });
  }
  renderNowSavedFrames();
  void loadKb();
  showBanner(
    S.frameSaved((S.frameKind[reply.artifact.kind] ?? S.frameKind.other!).toLowerCase(), formatTimestamp(reply.artifact.timeSec)),
    'success'
  );
}

// Do not dispatch a save if a browser lookup or content script replies after timeout.
async function waitForSnapTab<T>(request: Promise<T>): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error(S.reconnect)), 5000);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

async function resolveSnapTab(videoId: string): Promise<number> {
  const tabId = await waitForSnapTab(resolveTargetYouTubeTabId());
  if (!tabId || videoState?.meta?.videoId !== videoId) throw new Error(S.noYouTubeTab);
  return tabId;
}

/**
 * "Screenshot the player": the service worker screenshots the visible YouTube tab and crops it to
 * the player. Chrome allows that only with an activeTab grant, so this may come back as
 * `needs-permission`, whose card explains the right-click menu item.
 */
async function snapScreenshot(mode: FrameSnapMode) {
  const meta = videoState?.meta;
  if (!meta) {
    showBanner(S.noYouTubeTab, 'error');
    return;
  }
  hideBanner();
  if (!frameReady(mode)) return;
  try {
    showFramePending(S.frameScreenshotting);
    const reply = await runLongJob({ label: S.frameScreenshotting, timeoutMs: 90_000 }, async () => {
      const tabId = await resolveSnapTab(meta.videoId);
      return sendMessageRaw<FrameSnapReply>({ type: 'FRAME_SCREENSHOT_CREATE', mode, tabId, title: meta.title, meta });
    });
    showFrameSnapReply(reply, mode, () => void snapScreenshot(mode));
  } catch (err) {
    closeFrameBox(false);
    showErrorBanner(err, S.frameFailed, { retry: () => void snapScreenshot(mode) });
  }
}

/** "Paste image": a focused paste / drop zone in the result slot. */
function openPasteZone(mode: FrameSnapMode = 'ocr') {
  const box = document.getElementById('frame-artifact-box');
  if (!box || !videoState?.meta || settings.frameArtifactsEnabled !== true) return;
  renderPasteZone(box, {
    modeLabel: mode === 'note' ? 'Paste a Photo Note' : mode === 'diagram' ? 'Paste a diagram' : undefined,
    timeLabel: formatTimestamp(videoState.currentTimeSec ?? 0),
    onFile: (file) => void snapPastedImage(file, mode),
    onClose: () => closeFrameBox(true),
  });
}

/** A pasted, dropped or picked image, saved at the current video time of the current video. */
async function snapPastedImage(file: File | null, mode: FrameSnapMode) {
  const meta = videoState?.meta;
  if (!meta) {
    showBanner(S.noYouTubeTab, 'error');
    return;
  }
  hideBanner();
  if (!frameReady(mode)) return;
  const timeSec = videoState?.currentTimeSec ?? 0;
  try {
    const label = mode === 'note' ? 'Saving local photo note' : S.frameReading;
    showFramePending(label);
    const reply = await runLongJob({ label, timeoutMs: 90_000 }, async (): Promise<FrameSnapReply> => {
      const frame = await encodePastedImage(file, { timeSec, videoId: meta.videoId });
      if (!frame.ok) return { ok: false, code: frame.code, error: frame.error };
      return sendMessageRaw<FrameSnapReply>({
        type: 'FRAME_ARTIFACT_CREATE',
        mode,
        videoId: meta.videoId,
        timeSec: frame.frame.timeSec,
        dataUrl: frame.frame.dataUrl,
        title: meta.title,
        meta,
      });
    });
    showFrameSnapReply(reply, mode, () => openPasteZone(mode));
  } catch (err) {
    closeFrameBox(false);
    showErrorBanner(err, S.frameFailed, { retry: () => openPasteZone(mode) });
  }
}

/** More / Snap menu: capture in the YouTube tab as 0-AI Photo Note, Vision OCR, or Vector Diagram/Mermaid. */
async function snapFrame(opts: { waitRetries?: number; label?: string; mode?: FrameSnapMode; caption?: string } = {}) {
  const mode = opts.mode ?? 'ocr';
  const meta = videoState?.meta;
  if (!meta) {
    showBanner(S.noYouTubeTab, 'error');
    return;
  }
  hideBanner();
  if (!frameReady(mode)) return;
  const trigger = document.getElementById('now-quick-snap-btn') as HTMLButtonElement | null;
  const tsLabel = formatTimestamp(videoState?.currentTimeSec ?? 0);
  const label =
    opts.label ||
    (mode === 'note'
      ? `Saving local photo note at ${tsLabel}…`
      : mode === 'diagram'
        ? `Generating diagram from frame at ${tsLabel}…`
        : S.frameReadingAt(tsLabel));
  const retries = opts.waitRetries ?? 1;
  try {
    showFramePending(label);
    const reply = await runLongJob({ label: label.replace(/…$/, ''), trigger, timeoutMs: 90_000 }, async () => {
      const tabId = await resolveSnapTab(meta.videoId);
      let capture: FrameCaptureResult | undefined;
      for (let attempt = 0; attempt < retries; attempt++) {
        capture = await waitForSnapTab(
          sendTabMessage<FrameCaptureResult | undefined>(tabId, { type: 'CAPTURE_FRAME' })
        );
        if (!capture || capture.ok || capture.code !== 'not-ready' || attempt + 1 >= retries) break;
        await new Promise((r) => window.setTimeout(r, 400));
      }
      if (!capture) throw new Error(S.reconnect);
      if (!capture.ok) return { ok: false as const, code: capture.code, error: capture.error };
      if (capture.frame.videoId !== meta.videoId || videoState?.meta?.videoId !== meta.videoId) {
        throw new Error('The video changed. Return to the original video and try again.');
      }
      return sendMessageRaw<FrameSnapReply>({
        type: 'FRAME_ARTIFACT_CREATE',
        videoId: capture.frame.videoId,
        timeSec: capture.frame.timeSec,
        dataUrl: capture.frame.dataUrl,
        title: meta.title,
        mode,
        ...(opts.caption ? { caption: opts.caption } : {}),
        meta,
      });
    });
    showFrameSnapReply(reply, mode, () => void snapFrame(opts));
  } catch (err) {
    closeFrameBox(false);
    showErrorBanner(err, S.frameFailed, { retry: () => void snapFrame(opts) });
  }
}

function openAskBox() {
  const box = document.getElementById('ask-video-box');
  if (!box || !askHandle) return;
  box.classList.remove('hidden');
  askHandle.focus();
}

function closeAskBox(restoreFocus: boolean) {
  document.getElementById('ask-video-box')?.classList.add('hidden');
  if (restoreFocus) document.getElementById('now-more-btn')?.focus();
}

function mountNowFeatures() {
  const askBox = document.getElementById('ask-video-box');
  if (askBox && !askHandle) {
    askHandle = mountAskVideo(askBox, {
      getVideoState: () => videoState,
      sendMessage: (msg: RuntimeMessage) => sendMessageRaw(msg),
      seekVideo: (sec) => void seekVideo(sec),
      showError: (err, fallback) => showErrorBanner(err, fallback),
      onSetupAi: () => openAiEngineSettings(),
      onClose: () => closeAskBox(true),
    });
    askBox.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closeAskBox(true);
    });
  }
  document.getElementById('ask-video-menu-item')?.addEventListener('click', () => openAskBox());
  document.getElementById('snap-frame-menu-item')?.addEventListener('click', () => void snapFrame({ mode: 'ocr' }));
  document.getElementById('snap-mode-note-item')?.addEventListener('click', () => void snapFrame({ mode: 'note' }));
  document.getElementById('snap-mode-ocr-item')?.addEventListener('click', () => void snapFrame({ mode: 'ocr' }));
  document.getElementById('snap-mode-diagram-item')?.addEventListener('click', () => void snapFrame({ mode: 'diagram' }));
  document.getElementById('paste-frame-menu-item')?.addEventListener('click', () => openPasteZone());
  document.getElementById('frame-artifact-box')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    closeFrameBox(true);
  });

  const slot = document.getElementById('ephemeral-bar-slot');
  if (slot && !ephemeralBar) {
    ephemeralBar = mountEphemeralBar(slot, {
      sendMessage: (msg: RuntimeMessage) => sendMessage(msg),
      showError: (err, fallback) => showErrorBanner(err, fallback),
      onKept: (entry) => {
        discardedEphemeral.delete(entry.videoId);
        applyEntryToStates(entry, entry.videoId);
        renderWatchingTab();
        renderOpenTabsBar();
        void loadKb();
        showBanner(S.keptInLibrary(entry.title), 'success');
        document.getElementById('analyze-api-btn')?.focus();
      },
      onDiscarded: (videoId) => {
        discardedEphemeral.add(videoId);
        applyEntryToStates(null, videoId);
        renderWatchingTab();
        renderTranscriptTab();
        showBanner(S.discardedUnsaved, 'info');
        document.getElementById('analyze-api-btn')?.focus();
      },
      onRefreshed: (videoId, entry) => {
        // Panel opened (or video switched) after an unsaved analysis: show its chapters even if
        // the YouTube tab has not pushed them to us yet.
        if (!entry || videoState?.meta?.videoId !== videoId || videoState.kbEntry) return;
        applyEntryToStates(entry, videoId);
        renderWatchingTab();
      },
    });
  }
}

type PaceMode = 'off' | 'auto' | 'window' | 'chapter' | 'silence';

function getEffectivePaceMode(): PaceMode {
  if (settings.paceMode && settings.paceMode !== 'off') return settings.paceMode;
  return settings.dynamicPaceEnabled ? 'window' : 'off';
}

async function setPaceMode(mode: PaceMode) {
  try {
    const res = await sendMessage<{ settings: ExtensionSettings }>({
      type: 'SETTINGS_SAVE',
      settings: { paceMode: mode, dynamicPaceEnabled: mode === 'window' },
    });
    setSettings(res.settings);
    renderPaceBar();
  } catch {
    showBanner(S.paceModeFailed, 'error');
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
    showBanner(S.speedFailed, 'error');
  }
}

function setPressed(el: HTMLElement | null, on: boolean) {
  if (el) setChipPressed(el, on);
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
  lastPaceRenderAt = Date.now();
  lastPaceRenderRate = normalizePlaybackRate(videoState?.playbackRate ?? 1);

  const mode = getEffectivePaceMode();
  const winSec = Math.min(180, Math.max(15, settings.dynamicWindowSec ?? 60));
  const silBoost = normalizePlaybackRate(settings.silenceBoostRate ?? 2.5, 1.5, 3.0);
  const silDb = settings.silenceThresholdDb ?? -38;
  const currentRate = normalizePlaybackRate(videoState?.playbackRate ?? 1);
  const crispOn = Boolean(settings.crispVoiceEnabled);

  const pillLabel = document.getElementById('speed-pill-label');
  const speedPill = document.getElementById('pace-popover-toggle');
  if (pillLabel && speedPill) {
    const parts = [`${currentRate.toFixed(2)}x`];
    const modeName = S.speedPillMode[mode];
    if (modeName) parts.push(modeName);
    if (crispOn) parts.push(S.crisp);
    pillLabel.textContent = parts.join(' · ');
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
  const displayPace = mode === 'window' ? localPace : mode === 'chapter' ? chPace : globalPace;

  if (dynBtn) {
    const on = mode === 'window';
    setPressed(dynBtn, on);
    dynBtn.textContent = S.paceWindow(winSec, on ? currentRate : localPace?.recommendedRate);
  }
  if (chBtn) {
    const on = mode === 'chapter';
    setPressed(chBtn, on);
    chBtn.textContent = S.paceChapter(on ? currentRate : chPace?.recommendedRate);
  }
  if (silBtn) {
    setPressed(silBtn, mode === 'silence');
    silBtn.textContent = S.paceSilence(silBoost);
  }
  if (crispBtn) setPressed(crispBtn, crispOn);

  document.getElementById('pace-window-cfg')?.classList.toggle('hidden', mode !== 'window');
  document.getElementById('pace-silence-cfg')?.classList.toggle('hidden', mode !== 'silence');
  document.querySelectorAll<HTMLButtonElement>('[data-pace-win]').forEach((b) => {
    setPressed(b, Number(b.dataset.paceWin) === winSec);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-rate]').forEach((b) => {
    setPressed(b, Math.abs(Number(b.dataset.silRate) - silBoost) < 0.05);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-db]').forEach((b) => {
    setPressed(b, Number(b.dataset.silDb) === silDb);
  });

  if (!displayPace || !globalPace) {
    badge.textContent =
      mode === 'silence'
        ? S.paceSilenceInfo(silDb, silBoost)
        : videoState?.transcriptStatus === 'loading'
          ? S.paceAnalyzing
          : S.paceNoTranscript;
    autoBtn.textContent = S.paceAuto(1.5);
    autoBtn.title = 'Set 1.50x (a transcript is needed to measure words per minute)';
    return;
  }

  const silentLabel =
    globalPace.silentSec >= 60
      ? `${Math.round(globalPace.silentSec / 60)}m silent`
      : `${globalPace.silentSec}s silent`;
  badge.textContent = S.paceBadge(displayPace.wpm, globalPace.speechEfficiencyPct, silentLabel);
  const savedAtRecSec =
    globalPace.recommendedRate > 1
      ? Math.round(globalPace.totalSec * (1 - 1 / globalPace.recommendedRate))
      : 0;
  badge.title =
    mode === 'window'
      ? `Live ${winSec}s window: ${displayPace.wpm} words/min, suggests ${displayPace.recommendedRate.toFixed(2)}x`
      : mode === 'chapter'
        ? `Current chapter${chPace?.chapterTitle ? ` ("${chPace.chapterTitle}")` : ''}: ${displayPace.wpm} words/min, suggests ${displayPace.recommendedRate.toFixed(2)}x`
        : `${globalPace.wordCount} words · ${formatTimestamp(globalPace.spokenSec)} spoken of ${formatTimestamp(globalPace.totalSec)}${savedAtRecSec > 0 ? ` · saves about ${formatTimestamp(savedAtRecSec)} at ${globalPace.recommendedRate.toFixed(2)}x` : ''}`;

  autoBtn.textContent = S.paceAuto(globalPace.recommendedRate);
  autoBtn.title = `Set the whole video to ${globalPace.recommendedRate.toFixed(2)}x to reach ${globalPace.targetWpm} words per minute`;

  const gapsEl = document.getElementById('pace-gaps-list');
  if (gapsEl) {
    gapsEl.textContent = '';
    if (globalPace.silentGaps.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted-small';
      none.textContent = S.noGaps;
      gapsEl.appendChild(none);
    } else {
      const hdr = document.createElement('span');
      hdr.className = 'muted-small';
      hdr.textContent = S.gapsHeader(globalPace.silentGaps.length);
      gapsEl.appendChild(hdr);
      const row = document.createElement('div');
      row.className = 'chip-row';
      for (const gap of globalPace.silentGaps.slice(0, 24)) {
        row.appendChild(
          chip({
            label: `${formatTimestamp(gap.startSec)} (${gap.durationSec}s)`,
            className: 'chip-sm mono',
            title: `${gap.kind === 'non_speech' ? 'Music or other sound' : 'Silence'}: ${formatTimestamp(gap.startSec)}–${formatTimestamp(gap.endSec)}`,
            onClick: () => void seekVideo(gap.startSec),
          })
        );
      }
      gapsEl.appendChild(row);
    }
  }
}

function openWideSideBySideDiff(report: NoveltyReport, videoTitle: string) {
  const rowsHtml = report.items
    .map((item) => {
      const kindLbl = S.noveltyKind[item.kind] ?? S.noveltyKind.new_insight!;
      const kbSide = item.kbTitle
        ? `<div class="col-title">${escapeHtmlBasic(item.kbTitle)}${item.kbTimestampSec !== undefined ? ` <span class="ts">@ ${formatTimestamp(item.kbTimestampSec)}</span>` : ''}</div><p>${escapeHtmlBasic(item.kbQuote || 'Covered in a saved Library entry.')}</p>`
        : `<div class="col-title muted">Your Library (${report.comparedCount} saved videos)</div><p class="muted">No saved clip covers this part.</p>`;
      return `
        <div class="diff-card kind-${escapeHtmlBasic(item.kind)}">
          <div class="diff-head">
            <span class="badge">${escapeHtmlBasic(kindLbl)}</span>
            <strong>${escapeHtmlBasic(item.title)}</strong>
            <span class="verdict">${escapeHtmlBasic(item.verdict)}</span>
          </div>
          <div class="split">
            <div class="col col-this">
              <div class="col-title">This video <span class="ts">${formatTimestamp(item.timestampSec)}–${formatTimestamp(item.endSec)}</span></div>
              <p>${escapeHtmlBasic(item.thisQuote || item.title)}</p>
            </div>
            <div class="col col-kb">${kbSide}</div>
          </div>
        </div>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Side by side: ${escapeHtmlBasic(videoTitle)}</title>
<style>
  body{margin:0;padding:24px;background:#0b0d12;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif;line-height:1.45}
  @media (prefers-color-scheme: light){body{background:#f6f6f7;color:#18181b}.diff-card{background:#fff!important;border-color:#d4d4d8!important}.col{background:#fafafa!important;border-color:#e4e4e7!important}.badge{background:#e4e4e7!important}.muted,.sub,.verdict{color:#52525b!important}.ts{color:#0369a1!important}}
  .wrap{max-width:1080px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
  h1{font-size:18px;margin:0} .sub{font-size:13px;color:#9ca3af;margin:4px 0 0}
  .diff-card{background:#131720;border:1px solid #262c3a;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px}
  .kind-contradiction{border-color:rgba(244,63,94,.5)} .kind-new_demo,.kind-new_benchmark{border-color:rgba(16,185,129,.45)}
  .diff-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}
  .badge{padding:2px 8px;border-radius:999px;background:#1f2937;font-weight:600;font-size:12px}
  .verdict{margin-left:auto;color:#9ca3af;font-size:12px}
  .split{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .col{padding:12px;border-radius:9px;background:#0f131b;border:1px solid #1f2533}
  .col-this{border-left:3px solid #10b981} .col-kb{border-left:3px solid #64748b}
  .col-title{font-size:12px;font-weight:700;margin-bottom:6px;display:flex;justify-content:space-between;gap:8px}
  .ts{font-family:ui-monospace,monospace;color:#7dd3fc} .muted{color:#9ca3af}
  p{margin:0;font-size:13px}
</style></head><body><div class="wrap">
  <div><h1>Side by side: ${escapeHtmlBasic(videoTitle)}</h1>
  <div class="sub">${report.noveltyScore}% new to you · compared with ${report.comparedCount} saved Library videos</div></div>
  ${rowsHtml || '<p class="muted">Nothing to compare.</p>'}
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
    const name = span.title || formatTimestamp(span.startSec);
    showBanner(on ? S.pinSaved(name) : S.unpinSaved(name), 'success');
  } catch (err) {
    if (videoState?.meta?.videoId === videoId) videoState.protectedSpans = before;
    renderWatchingTab();
    showErrorBanner(err, S.pinFailed);
  }
}

async function stopActivePlan() {
  const tabId = await resolveTargetYouTubeTabId();
  if (tabId) await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: null }).catch(() => {});
  if (videoState) videoState.activeWatchPlan = null;
}

function cyclePlanSegment(seg: WatchPlanSegment) {
  if (!draftWatchPlan || seg.protected) return;
  const nextAction = nextCutAction(seg);
  draftWatchPlan = recalculateWatchPlanTotals({
    ...draftWatchPlan,
    segments: draftWatchPlan.segments.map((s) => (s.id === seg.id ? { ...s, action: nextAction } : s)),
  });
  void pushDraftPlanIfApplied();
  renderWatchingTab();
}

/** Labelled Focus / Normal / Skip? pill that cycles the span's action on click. */
function planPill(seg: WatchPlanSegment, focusKey: string): HTMLButtonElement {
  const label = S.planAction(seg.action, settings.focusPlaybackRate ?? 1);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `plan-action-pill is-${seg.action}`;
  btn.dataset.focusKey = focusKey;
  if (seg.action === 'focus') btn.appendChild(icon('target', 12));
  else if (seg.action === 'suggest_skip') btn.appendChild(icon('skip-forward', 12));
  btn.appendChild(document.createTextNode(label));
  btn.title = seg.protected ? S.planPinnedLocked : S.planCycleHint;
  btn.setAttribute('aria-label', `${label}. ${btn.title}`);
  btn.disabled = seg.protected;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    cyclePlanSegment(seg);
  });
  return btn;
}

function renderWatchPlanPreview() {
  const box = document.getElementById('watch-plan-preview');
  if (!box) return;

  if (!draftWatchPlan || !videoState?.meta || draftWatchPlan.videoId !== videoState.meta.videoId) {
    box.textContent = '';
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  preserveFocus(box, () => {
    box.textContent = '';
    const plan = draftWatchPlan!;
    const isApplied = isPlanApplied();
    const baseRate = viewerBaseRate();
    const summaryNums = summarizeWatchPlan(plan, baseRate);

    const head = document.createElement('div');
    head.className = 'plan-summary-row';

    const summaryWrap = document.createElement('div');
    summaryWrap.className = 'plan-summary';
    const summary = document.createElement('span');
    summary.className = 'plan-summary-main';
    summary.id = 'plan-summary-text';
    summary.textContent = formatWatchPlanSummary(summaryNums, baseRate);
    const sub = document.createElement('span');
    sub.className = 'muted-small';
    sub.textContent = S.planSub(formatPlanMinutes(plan.budgetSec), plan.focusExceedsBudget);
    summaryWrap.append(summary, sub);

    const applyBtn = button({
      label: isApplied ? S.planStop : S.planStart,
      icon: isApplied ? 'stop' : 'play',
      variant: isApplied ? 'danger' : 'primary',
      size: 'md',
      id: 'plan-start-btn',
      title: isApplied ? S.planStopTitle : S.planStartTitle,
      focusKey: 'plan:start',
      onClick: async () => {
        const tabId = await resolveTargetYouTubeTabId();
        if (!tabId) return;
        const nextPlan = isApplied ? null : draftWatchPlan;
        await sendTabMessage(tabId, { type: 'SET_WATCH_PLAN', plan: nextPlan });
        if (videoState) videoState.activeWatchPlan = nextPlan;
        renderWatchingTab();
        showBanner(nextPlan ? S.planBannerStarted : S.planBannerStopped, 'success');
      },
    });
    head.append(summaryWrap, applyBtn);
    box.appendChild(head);

    const list = document.createElement('div');
    list.className = 'plan-rows';
    list.setAttribute('role', 'list');
    const pinned = currentPinnedSpans();
    for (const seg of plan.segments) {
      const row = document.createElement('div');
      row.className = `plan-row is-${seg.action}`;
      row.setAttribute('role', 'listitem');
      row.dataset.segId = seg.id;
      row.dataset.action = seg.action;

      const ts = document.createElement('span');
      ts.className = 'ts-badge';
      ts.textContent = `${formatTimestamp(seg.startSec)}–${formatTimestamp(seg.endSec)}`;
      const textWrap = document.createElement('span');
      textWrap.className = 'plan-row-text';
      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = seg.title;
      textWrap.appendChild(title);
      if (seg.protected) {
        const p = pill({ label: S.pinned, tone: 'info', icon: 'pin', className: 'pill-xs' });
        textWrap.appendChild(p);
      }
      if (seg.reason) {
        const reason = document.createElement('span');
        reason.className = 'item-sub';
        reason.textContent = `${seg.relevanceScore}% · ${seg.reason}`;
        textWrap.appendChild(reason);
      }

      const isPinned = pinned.some((s) => s.id === seg.id) || seg.protected;
      const menu = createMenu({
        label: S.spanMenu(seg.title),
        focusKey: `plan:${seg.id}:menu`,
        items: [
          seg.action === 'suggest_skip'
            ? {
                label: S.jumpPast,
                icon: 'skip-forward',
                title: S.jumpPastTo(formatTimestamp(seg.endSec)),
                onSelect: () => void seekVideo(seg.endSec, { reason: `Jumped past "${seg.title}"` }),
              }
            : {
                label: S.jump,
                icon: 'play',
                title: S.jumpTo(formatTimestamp(seg.startSec)),
                onSelect: () => void seekVideo(seg.startSec),
              },
          {
            label: isPinned ? S.unpinTitle : S.pin,
            icon: 'pin',
            className: 'plan-pin-btn',
            title: isPinned ? S.unpinTitle : S.pinTitle,
            onSelect: () =>
              void setSpanPinned(
                { id: seg.id, startSec: seg.startSec, endSec: seg.endSec, title: seg.title },
                !isPinned
              ),
          },
        ],
      });

      row.append(ts, textWrap, planPill(seg, `plan:${seg.id}:pill`), menu.wrap);
      list.appendChild(row);
    }
    box.appendChild(list);
  });
}

/** Search-index result: the saved video and exact kept timestamp that already cover this part. */
function knownFromRow(item: NoveltyItem, kf: NonNullable<NoveltyItem['knownFrom']>): HTMLButtonElement {
  const ts = formatTimestamp(kf.startSec);
  const pct =
    typeof item.similarity === 'number' && Number.isFinite(item.similarity) && item.similarity > 0
      ? Math.round(item.similarity * 100)
      : undefined;
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'novelty-diff-row is-kb is-link';
  row.title = S.knownFromTitle(kf.title, ts);
  const label = document.createElement('span');
  label.className = 'novelty-known';
  label.textContent = S.knownFrom(kf.title, ts, pct);
  row.appendChild(label);
  if (item.kbQuote) {
    const quote = document.createElement('span');
    quote.className = 'novelty-known-quote';
    quote.textContent = item.kbQuote;
    row.appendChild(quote);
  }
  row.addEventListener('click', () => void openOrSeekVideo(kf.videoId, kf.startSec));
  return row;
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
  head.className = 'novelty-head';

  const summary = document.createElement('span');
  summary.className = 'section-title';
  summary.textContent = S.noveltyHead(report.noveltyScore, report.comparedCount);

  const headBtns = document.createElement('div');
  headBtns.className = 'btn-row';

  const repeats = report.items.filter((i) => i.kind === 'already_covered');
  if (repeats.length > 0) {
    headBtns.appendChild(
      button({
        label: S.noveltySuggestSkip(repeats.length),
        icon: 'skip-forward',
        title: S.noveltySuggestSkipTitle,
        onClick: async () => {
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
          await sendTabMessage(tabId, { type: 'APPLY_AI_SPONSORS', videoId: meta.videoId, segments: merged });
          renderWatchingTab();
          showBanner(S.noveltySuggested(repeats.length), 'success');
        },
      })
    );
  }
  headBtns.appendChild(
    button({
      label: S.noveltySideBySide,
      icon: 'compare',
      variant: 'ghost',
      title: S.noveltySideBySideTitle,
      onClick: () => openWideSideBySideDiff(report, meta.title),
    })
  );
  headBtns.appendChild(
    iconButton({
      icon: 'close',
      label: S.noveltyClose,
      onClick: () => {
        currentNoveltyReport = null;
        renderNoveltyReport();
        document.getElementById('now-more-btn')?.focus();
      },
    })
  );
  head.append(summary, headBtns);
  box.appendChild(head);

  const method = document.createElement('p');
  method.className = 'novelty-method muted-small';
  method.textContent = S.noveltyMethod(report.method, report.fallbackReason);
  box.appendChild(method);

  for (const item of report.items) {
    const card = document.createElement('div');
    card.className = `novelty-card kind-${item.kind}`;

    const top = document.createElement('div');
    top.className = 'novelty-top';

    const seek = document.createElement('button');
    seek.type = 'button';
    seek.className = 'novelty-seek';
    const ts = document.createElement('span');
    ts.className = 'ts-badge';
    ts.textContent = formatTimestamp(item.timestampSec);
    const title = document.createElement('span');
    title.className = 'item-title';
    title.textContent = item.title;
    seek.append(ts, title);
    seek.setAttribute('aria-label', S.seekTo(formatTimestamp(item.timestampSec), item.title));
    seek.addEventListener('click', () => void seekVideo(item.timestampSec));

    const kind = pill({
      label: S.noveltyKind[item.kind] ?? S.noveltyKind.new_insight!,
      tone: item.kind === 'contradiction' ? 'danger' : item.kind === 'already_covered' ? 'neutral' : 'ok',
      className: 'pill-xs',
    });

    const clipBtn = button({
      label: S.clip,
      icon: 'clip',
      variant: 'ghost',
      title: S.clipTitle,
      onClick: async () => {
        await sendMessage({
          type: 'SAVE_CLIP_HIGHLIGHT',
          meta,
          timestampSec: item.timestampSec,
          text: `${item.title}: ${item.thisQuote || item.verdict}`,
        });
        setButtonLabel(clipBtn, S.clipSaved);
        clipBtn.disabled = true;
        await loadKb();
        showBanner(S.clipDone(formatTimestamp(item.timestampSec)), 'success');
      },
    });

    top.append(seek, kind, clipBtn);
    card.appendChild(top);

    const stack = document.createElement('div');
    stack.className = 'novelty-diff-stack';
    const rowThis = document.createElement('div');
    rowThis.className = 'novelty-diff-row';
    rowThis.textContent = `${S.thisVideo(formatTimestamp(item.timestampSec))}: ${item.thisQuote || item.verdict}`;
    stack.appendChild(rowThis);

    if (item.knownFrom) {
      stack.appendChild(knownFromRow(item, item.knownFrom));
    } else if (item.kbTitle || item.kbQuote) {
      const kbLabel = item.kbTitle
        ? `${item.kbTitle}${item.kbTimestampSec !== undefined ? ` @ ${formatTimestamp(item.kbTimestampSec)}` : ''}`
        : S.yourLibrary;
      const text = `${kbLabel}: ${item.kbQuote || item.verdict}`;
      let rowKb: HTMLElement;
      if (item.kbVideoId) {
        rowKb = document.createElement('button');
        (rowKb as HTMLButtonElement).type = 'button';
        rowKb.title = S.openSaved;
        rowKb.addEventListener('click', () => void openOrSeekVideo(item.kbVideoId!, item.kbTimestampSec ?? 0));
      } else {
        rowKb = document.createElement('div');
      }
      rowKb.className = 'novelty-diff-row is-kb';
      rowKb.textContent = text;
      stack.appendChild(rowKb);
    }
    card.appendChild(stack);
    box.appendChild(card);
  }
}

export async function seekVideo(seconds: number, skip?: { reason: string; segmentUuid?: string }) {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) {
    showBanner(S.noYouTubeTab, 'error');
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
    showBanner(S.reconnect, 'error');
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
    (videoState.heatmapSponsorHints ?? []).length,
    videoState.peakReel?.active ? videoState.peakReel.index : -1,
    settings.focusSlowOnPeaks ? 1 : 0,
    settings.frameArtifactsEnabled ? 1 : 0,
    getPeakReturnSec() ?? -1,
    (videoState.kbEntry?.frameArtifacts ?? []).length,
    videoState.deepScanSaved ? 1 : 0,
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
  if (currentEl) currentEl.textContent = formatTimestamp(videoState.currentTimeSec);
  const timeline = document.getElementById('visual-timeline');
  if (timeline) {
    timeline.setAttribute('aria-valuenow', String(Math.round(videoState.currentTimeSec)));
    timeline.setAttribute(
      'aria-valuetext',
      S.timelineValue(formatTimestamp(videoState.currentTimeSec), formatTimestamp(videoState.meta.durationSec))
    );
  }
  const playhead = document.querySelector('#visual-timeline .vt-playhead') as HTMLElement | null;
  if (playhead) {
    playhead.style.left = `${Math.min(100, (videoState.currentTimeSec / duration) * 100)}%`;
  }
  const activeCh = getActiveChapter(getMergedChapters(), videoState.currentTimeSec);
  document.querySelectorAll<HTMLElement>('#chapters-list .item-card[data-chapter-id]').forEach((card) => {
    const on = Boolean(activeCh && card.dataset.chapterId === activeCh.id);
    card.classList.toggle('active', on);
    const seek = card.querySelector('.ch-seek');
    if (on) seek?.setAttribute('aria-current', 'true');
    else seek?.removeAttribute('aria-current');
  });
  // Ticks arrive up to 4x a second over the playback port; the pace estimates scan the whole
  // transcript, so refresh them at most once a second unless the speed itself changed.
  const rate = normalizePlaybackRate(videoState.playbackRate ?? 1);
  if (rate !== lastPaceRenderRate || Date.now() - lastPaceRenderAt >= 1000) renderPaceBar();
}

let lastPaceRenderAt = 0;
let lastPaceRenderRate = -1;

function getMergedChapters() {
  if (!videoState || !videoState.meta) return [];
  const sbChapters = extractSponsorBlockChapters(videoState.sponsorSegments, videoState.meta.durationSec);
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
  const hasAnalysis = Boolean(videoState?.kbEntry);
  btn.disabled = state.disabled;
  btn.textContent = state.mode === 'ready' && hasAnalysis ? S.reanalyze : state.label;
  btn.dataset.mode = state.mode;
  // U-2: without an engine the button routes to Settings instead of failing. With an analysis
  // present, Plan is the primary action and Analyze steps down to secondary.
  btn.classList.toggle('btn-primary', state.mode !== 'setup' && !hasAnalysis);
  btn.classList.toggle('btn-secondary', state.mode !== 'setup' && hasAnalysis);
  btn.classList.toggle('btn-setup', state.mode === 'setup');
  btn.title =
    state.mode === 'setup'
      ? 'No AI engine configured yet. Opens Settings, AI engine.'
      : hasAnalysis
        ? 'Analyze this video again with your AI engine (replaces the saved chapters)'
        : 'Analyze this video with your AI engine';
}

export function renderOpenTabsBar() {
  const bar = document.getElementById('open-tabs-bar');
  const list = document.getElementById('open-tabs-list');
  const queueAllBtn = document.getElementById('queue-open-tabs-btn') as HTMLButtonElement | null;
  if (!bar || !list) return;

  if (openYouTubeTabs.length < 2) {
    bar.classList.add('hidden');
    list.textContent = '';
    return;
  }
  bar.classList.remove('hidden');
  list.textContent = '';

  const savedIds = new Set(kbEntries.map((e) => e.videoId));
  let unsavedCount = 0;

  for (const t of openYouTubeTabs) {
    const isSaved = savedIds.has(t.videoId);
    const isBusy = isVideoBusyInQueue(t.videoId);
    if (!isSaved && !isBusy) unsavedCount += 1;

    const tabPill = document.createElement('button');
    tabPill.type = 'button';
    tabPill.className = `open-tab-pill${t.id === activeTabId ? ' is-active' : ''}`;
    tabPill.title = S.openTabTitle(t.title);
    if (t.id === activeTabId) tabPill.setAttribute('aria-current', 'true');

    const dot = document.createElement('span');
    dot.className = `open-tab-dot${isBusy ? ' is-busy' : isSaved ? ' is-kb' : ''}`;
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'open-tab-title';
    label.textContent = t.title;
    const state = document.createElement('span');
    state.className = 'sr-only';
    state.textContent = isBusy ? ' (analyzing)' : isSaved ? ' (in Library)' : '';

    tabPill.append(dot, label, state);
    const badge = renderWatchlistBadge(tabWatchlist.score(t.videoId));
    if (badge) tabPill.appendChild(badge);
    tabPill.addEventListener('click', () => {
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
    list.appendChild(tabPill);
  }

  if (queueAllBtn) {
    queueAllBtn.textContent = S.queueAll(unsavedCount);
    queueAllBtn.disabled = false;
  }
  refreshWatchlistScores();
}

/**
 * F2: scores the open tabs against the topic watchlist when the set of open videos (or the
 * topics) changed, then re-renders the bar with the badges. Never more than one request per change.
 */
function refreshWatchlistScores() {
  const videos = openYouTubeTabs.map((t) => ({ videoId: t.videoId, title: t.title }));
  const key = [
    videos.map((v) => `${v.videoId}:${v.title}`).sort().join('|'),
    settings.topicsCare.join(','),
    settings.topicsIgnore.join(','),
    settings.watchlistBadges === false ? 0 : 1,
    kbEntries.length,
  ].join('#');
  void tabWatchlist.refresh(key, () => fetchWatchlistScores(videos, (msg) => sendMessageRaw(msg)), renderOpenTabsBar);
}

function legendItem(cls: string, label: string): HTMLSpanElement {
  const item = document.createElement('span');
  item.className = 'legend-item';
  const sw = document.createElement('span');
  sw.className = `legend-swatch ${cls}`;
  sw.setAttribute('aria-hidden', 'true');
  item.append(sw, document.createTextNode(label));
  return item;
}

async function togglePeakReel() {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) return;
  const active = Boolean(videoState?.peakReel?.active);
  if (active) {
    await sendTabMessage(tabId, { type: 'STOP_PEAK_REEL' }).catch(() => {});
    if (videoState) videoState.peakReel = null;
  } else {
    const firstPeak = videoState?.heatmapPeaks?.[0];
    if (firstPeak) rememberReturnSpot(firstPeak.startSec);
    const res = await sendTabMessage<{ ok?: boolean; peakReel?: ActiveVideoState['peakReel'] }>(tabId, {
      type: 'START_PEAK_REEL',
      startIndex: 0,
    }).catch(() => undefined);
    if (videoState && res?.peakReel) videoState.peakReel = res.peakReel;
  }
  renderWatchingTab();
}

async function snapFrameAtPeak(startSec: number, endSec: number, triggerBtn?: HTMLButtonElement) {
  if (!frameReady()) return;
  const targetSec = Math.round(startSec + Math.min(3, Math.max(1, (endSec - startSec) / 2)));
  rememberReturnSpot(targetSec);
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.classList.add('is-busy');
  }
  showFramePending(S.frameReadingAt(formatTimestamp(targetSec)));
  try {
    await seekVideo(targetSec);
    // Give YouTube a moment to seek, then retry up to 5x if still buffering
    await new Promise((r) => window.setTimeout(r, 450));
    await snapFrame({ waitRetries: 5, label: S.frameReadingAt(formatTimestamp(targetSec)) });
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.classList.remove('is-busy');
    }
    renderWatchingTab();
  }
}

function renderPeaks(
  peaks: NonNullable<NonNullable<typeof videoState>['heatmapPeaks']>,
  chapters: Chapter[] = []
) {
  const heatBar = document.getElementById('heatmap-peaks-bar');
  if (!heatBar) return;
  heatBar.textContent = '';
  if (peaks.length === 0) {
    heatBar.classList.add('hidden');
    return;
  }
  heatBar.classList.remove('hidden');

  const head = document.createElement('div');
  head.className = 'peaks-head';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'link-btn peaks-toggle';
  trigger.appendChild(icon('flame', 13));
  trigger.appendChild(document.createTextNode(`${S.mostReplayed} (${peaks.length})`));
  trigger.appendChild(icon(peaksOpen ? 'chevron-down' : 'chevron-right', 12));
  trigger.setAttribute('aria-expanded', String(peaksOpen));
  trigger.dataset.focusKey = 'peaks:toggle';

  const controls = document.createElement('div');
  controls.className = 'peaks-head-actions';

  const reel = videoState?.peakReel;
  const reelActive = Boolean(reel?.active);
  const reelBtn = document.createElement('button');
  reelBtn.type = 'button';
  reelBtn.className = `chip chip-sm peaks-action-chip${reelActive ? ' is-active' : ''}`;
  reelBtn.dataset.focusKey = 'peaks:reel';
  reelBtn.appendChild(icon(reelActive ? 'stop' : 'play', 11));
  reelBtn.appendChild(
    document.createTextNode(
      reelActive && reel
        ? S.peakStopReel(reel.index + 1, reel.total)
        : S.peakPlayReel(formatTimestamp(peakReelDurationSec(peaks)))
    )
  );
  reelBtn.title = reelActive ? 'Stop Play Peaks highlight reel' : 'Play all Most Replayed peaks back-to-back';
  reelBtn.addEventListener('click', () => void togglePeakReel());

  const focusOn = Boolean(settings.focusSlowOnPeaks);
  const focusBtn = document.createElement('button');
  focusBtn.type = 'button';
  focusBtn.className = `chip chip-sm peaks-action-chip${focusOn ? ' is-active' : ''}`;
  focusBtn.dataset.focusKey = 'peaks:focus-slow';
  focusBtn.setAttribute('aria-pressed', String(focusOn));
  focusBtn.appendChild(icon('target', 11));
  focusBtn.appendChild(document.createTextNode(S.peakFocusSlowLabel));
  focusBtn.title = S.peakFocusSlowTitle;
  focusBtn.addEventListener('click', async () => {
    await saveSetting({ focusSlowOnPeaks: !settings.focusSlowOnPeaks });
    renderPeaks(peaks, chapters);
  renderNowSavedFrames();
  });

  const returnSec = getPeakReturnSec();
  if (returnSec !== null) {
    const ts = formatTimestamp(returnSec);
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'chip chip-sm peaks-action-chip peak-return-chip';
    backBtn.dataset.focusKey = 'peaks:back';
    backBtn.appendChild(icon('undo', 11));
    backBtn.appendChild(document.createTextNode(S.peakBackTo(ts)));
    backBtn.title = S.peakBackToTitle(ts);
    backBtn.addEventListener('click', () => void returnFromPeakJump());
    controls.appendChild(backBtn);
  }

  const annotated = annotateHeatmapPeaks(peaks, videoState?.transcript ?? [], chapters, 110);
  const previewItems = annotated.map((a) => ({
    timeSec: a.peak.startSec + Math.min(2, Math.floor(a.durationSec / 2)),
    endSec: a.peak.endSec,
    caption: a.chapterTitle ? `${a.pct}% peak · ${a.chapterTitle}` : `${a.pct}% Most replayed`,
    quote: a.quote,
  }));
  const openPeakPreview = (startIndex: number) => {
    openStoryboardModal({
      spec: videoState?.storyboardSpec,
      durationSec: videoState?.meta?.durationSec ?? 0,
      items: previewItems,
      startIndex,
      onJump: (sec) => {
        const target = Math.max(0, sec - 2);
        rememberReturnSpot(target);
        void seekVideo(target);
        renderPeaks(peaks, chapters);
      },
      ...(settings.frameArtifactsEnabled === true
        ? { onSnap: (s: number, e: number) => void snapFrameAtPeak(s, e) }
        : {}),
    });
  };

  if (videoState?.storyboardSpec) {
    const previewAllBtn = document.createElement('button');
    previewAllBtn.type = 'button';
    previewAllBtn.className = 'chip chip-sm peaks-action-chip';
    previewAllBtn.dataset.focusKey = 'peaks:preview-all';
    previewAllBtn.appendChild(icon('eye', 11));
    previewAllBtn.appendChild(document.createTextNode(S.peakPreviewAllLabel));
    previewAllBtn.title = S.peakPreviewAllTitle;
    previewAllBtn.addEventListener('click', () => openPeakPreview(0));
    controls.appendChild(previewAllBtn);
  }

  controls.append(reelBtn, focusBtn);
  head.append(trigger, controls);

  const body = document.createElement('div');
  body.id = 'heatmap-peaks-list';
  body.className = `peaks-list${peaksOpen ? '' : ' hidden'}`;
  trigger.setAttribute('aria-controls', body.id);

  annotated.forEach((item, idx) => {
    const { peak, durationSec, pct, chapterTitle, quote } = item;
    const isReelCurrent = Boolean(reelActive && reel && reel.index === idx);
    const row = document.createElement('div');
    row.className = `peak-card${pct >= 75 ? ' is-hot' : ''}${isReelCurrent ? ' is-reel-active' : ''}`;

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'peak-card-main';
    mainBtn.title = S.peakJump(formatTimestamp(peak.startSec), formatTimestamp(peak.endSec), pct);
    mainBtn.addEventListener('click', () => {
      hideFramePreview();
      const target = Math.max(0, peak.startSec - 2);
      rememberReturnSpot(target);
      void seekVideo(target);
      renderPeaks(peaks, chapters);
    });
    bindHoverFramePreview(mainBtn, () => ({
      spec: videoState?.storyboardSpec,
      durationSec: videoState?.meta?.durationSec ?? 0,
      timeSec: peak.startSec + Math.min(2, Math.floor(durationSec / 2)),
      caption: chapterTitle ? `${pct}% peak · ${chapterTitle}` : `${pct}% Most replayed`,
    }));

    const metaRow = document.createElement('div');
    metaRow.className = 'peak-card-meta';
    const tsEl = document.createElement('span');
    tsEl.className = 'mono peak-ts';
    tsEl.textContent = `${formatTimestamp(peak.startSec)} (${durationSec}s)`;
    const pctEl = document.createElement('span');
    pctEl.className = `peak-pct mono${pct >= 75 ? ' is-hot' : ''}`;
    pctEl.textContent = `${pct}%`;
    metaRow.append(tsEl, pctEl);
    if (chapterTitle) {
      const chEl = document.createElement('span');
      chEl.className = 'peak-chapter';
      chEl.textContent = chapterTitle;
      metaRow.appendChild(chEl);
    }
    mainBtn.appendChild(metaRow);

    if (quote) {
      const qEl = document.createElement('div');
      qEl.className = 'peak-quote';
      qEl.textContent = `“${quote}”`;
      mainBtn.appendChild(qEl);
    }

    row.appendChild(mainBtn);

    if (videoState?.storyboardSpec) {
      const eyeBtn = document.createElement('button');
      eyeBtn.type = 'button';
      eyeBtn.className = 'icon-btn peak-snap-btn';
      const ts = formatTimestamp(peak.startSec);
      eyeBtn.title = S.peakPreviewBigTitle(ts);
      eyeBtn.setAttribute('aria-label', S.peakPreviewBigTitle(ts));
      eyeBtn.appendChild(icon('eye', 13));
      eyeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPeakPreview(idx);
      });
      row.appendChild(eyeBtn);
    }

    if (settings.frameArtifactsEnabled === true) {
      const snapBtn = document.createElement('button');
      snapBtn.type = 'button';
      snapBtn.className = 'icon-btn peak-snap-btn';
      const ts = formatTimestamp(peak.startSec);
      snapBtn.title = S.peakSnapTitle(ts);
      snapBtn.setAttribute('aria-label', S.peakSnapTitle(ts));
      snapBtn.appendChild(icon('camera', 13));
      snapBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void snapFrameAtPeak(peak.startSec, peak.endSec, snapBtn);
      });
      row.appendChild(snapBtn);
    }

    body.appendChild(row);
  });

  const hints = videoState?.heatmapSponsorHints ?? [];
  if (hints.length > 0 && settings.heatmapSponsorHintsEnabled !== false) {
    for (const hint of hints) {
      const dur = Math.max(1, Math.round(hint.endTime - hint.startTime));
      const hintRow = document.createElement('div');
      hintRow.className = 'peak-sponsor-hint';
      const txt = document.createElement('span');
      txt.textContent = S.peakSponsorHint(formatTimestamp(hint.startTime), formatTimestamp(hint.endTime), dur);
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'link-btn mono';
      jumpBtn.textContent = `Skip to ${formatTimestamp(hint.endTime)} ⏭`;
      jumpBtn.addEventListener('click', () =>
        void seekVideo(hint.endTime, { reason: `Skipped suggested promo (${dur}s)`, segmentUuid: hint.uuid })
      );
      hintRow.append(txt, jumpBtn);
      body.appendChild(hintRow);
    }
  }

  trigger.addEventListener('click', () => {
    peaksOpen = !peaksOpen;
    preserveFocus(heatBar, () => renderPeaks(peaks, chapters));
  });
  heatBar.append(head, body);
}

function planSegmentForChapter(ch: Chapter): WatchPlanSegment | undefined {
  if (!draftWatchPlan || draftWatchPlan.videoId !== videoState?.meta?.videoId) return undefined;
  return draftWatchPlan.segments.find(
    (s) => s.id === ch.id || Math.abs(s.startSec - ch.startTime) < 1
  );
}

/** Relevance reasons come from shared/interests.ts; show them in the panel's vocabulary (U-24). */
function displayReason(reason: string | undefined): string {
  return (reason ?? '').replace(/^Ignored topic:/i, 'Skip topic:').replace(/^Matches interest:/i, 'Priority topic:');
}

function renderChapterRow(ch: Chapter, activeId: string | undefined): HTMLElement {
  const rel = evaluateChapterRelevance(ch, settings);
  const chPinned = currentPinnedSpans().some(
    (sp) =>
      sp.id === ch.id ||
      (Math.abs(sp.startSec - ch.startTime) < 0.5 && Math.abs(sp.endSec - ch.endTime) < 0.5)
  );
  const planSeg = planSegmentForChapter(ch);
  const isSkip = rel.relevance === 'skip';
  const isCare = rel.relevance === 'must_watch';

  const card = document.createElement('div');
  card.className = `item-card ch-row${activeId === ch.id ? ' active' : ''}${isSkip ? ' is-skip' : isCare ? ' is-care' : ''}${chPinned ? ' is-pinned' : ''}`;
  card.dataset.chapterId = ch.id;
  card.setAttribute('role', 'listitem');

  const seek = document.createElement('button');
  seek.type = 'button';
  seek.className = 'ch-seek';
  seek.dataset.focusKey = `ch:${ch.id}:seek`;
  if (activeId === ch.id) seek.setAttribute('aria-current', 'true');
  const ts = document.createElement('span');
  ts.className = 'ts-badge';
  ts.textContent = formatTimestamp(ch.startTime);
  const text = document.createElement('span');
  text.className = 'ch-text';
  const title = document.createElement('span');
  title.className = 'item-title';
  title.textContent = ch.title;
  text.appendChild(title);
  const reason = displayReason(rel.reason);
  const subText = isSkip && reason ? `${reason}${ch.summary ? ` · ${ch.summary}` : ''}` : ch.summary || reason || '';
  if (subText) {
    const sub = document.createElement('span');
    sub.className = 'item-sub';
    sub.textContent = subText;
    text.appendChild(sub);
  }
  seek.append(ts, text);
  seek.addEventListener('click', () => {
    hideFramePreview();
    void seekVideo(ch.startTime);
  });
  bindHoverFramePreview(seek, () => ({
    spec: videoState?.storyboardSpec,
    durationSec: videoState?.meta?.durationSec ?? 0,
    timeSec: ch.startTime + Math.min(4, Math.max(0, Math.floor((ch.endTime - ch.startTime) / 4))),
    caption: ch.title,
  }));

  const status = document.createElement('div');
  status.className = 'ch-status';
  if (planSeg) {
    status.appendChild(planPill(planSeg, `ch:${ch.id}:pill`));
  } else if (isSkip) {
    status.appendChild(pill({ label: S.pillSkipTopic, tone: 'warn', icon: 'ban', className: 'pill-xs' }));
  } else if (isCare) {
    status.appendChild(pill({ label: S.pillPriority, tone: 'ok', icon: 'star', className: 'pill-xs' }));
  }

  const actions = document.createElement('div');
  actions.className = 'ch-actions';

  const pinBtn = document.createElement('button');
  pinBtn.type = 'button';
  pinBtn.className = `row-action ch-pin-btn${chPinned ? ' is-active' : ''}`;
  pinBtn.dataset.focusKey = `ch:${ch.id}:pin`;
  pinBtn.appendChild(icon('pin', 13));
  pinBtn.appendChild(document.createTextNode(chPinned ? S.pinned : S.pin));
  pinBtn.title = chPinned ? S.unpinTitle : S.pinTitle;
  pinBtn.setAttribute('aria-label', chPinned ? S.unpinLabel(ch.title) : S.pinLabel(ch.title));
  pinBtn.setAttribute('aria-pressed', String(chPinned));
  pinBtn.addEventListener('click', () =>
    void setSpanPinned({ id: ch.id, startSec: ch.startTime, endSec: ch.endTime, title: ch.title }, !chPinned)
  );

  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = `row-action ch-skip-btn${isSkip ? ' is-active' : ''}`;
  skipBtn.dataset.focusKey = `ch:${ch.id}:skip`;
  skipBtn.appendChild(icon(isSkip ? 'undo' : 'ban', 13));
  skipBtn.appendChild(document.createTextNode(isSkip ? S.stopSkippingTopic : S.skipTopic));
  skipBtn.title = isSkip ? S.stopSkippingTitle : S.skipTopicTitle;
  skipBtn.setAttribute('aria-pressed', String(isSkip));
  skipBtn.addEventListener('click', () => {
    const res = toggleChapterIgnore(ch, settings);
    void saveInterestUpdate({
      topicsIgnore: res.topicsIgnore,
      topicsCare: res.topicsCare,
      topicsAllow: res.topicsAllow,
    }).then(() => {
      showBanner(res.action === 'ignored' ? S.skipTopicAdded(res.topic) : S.skipTopicRemoved(res.topic), 'success');
    });
  });

  const menu = createMenu({
    label: S.chapterMenu(ch.title),
    focusKey: `ch:${ch.id}:menu`,
    items: (): MenuEntry[] => [
      {
        label: isCare ? S.unprioritizeTopic : S.prioritizeTopic,
        icon: 'star',
        onSelect: () => {
          const res = toggleChapterCare(ch, settings);
          void saveInterestUpdate({
            topicsCare: res.topicsCare,
            topicsIgnore: res.topicsIgnore,
            topicsAllow: res.topicsAllow,
          }).then(() => {
            showBanner(res.action === 'cared' ? S.priorityAdded(res.topic) : S.priorityRemoved(res.topic), 'success');
          });
        },
      },
      {
        label: S.jumpPast,
        icon: 'skip-forward',
        title: S.jumpPastTo(formatTimestamp(ch.endTime)),
        onSelect: () => void seekVideo(ch.endTime, { reason: `Jumped past "${ch.title}"` }),
      },
      ...(planSeg && !planSeg.protected
        ? [{ label: `Plan: ${S.planCycleHint}`, icon: 'target' as const, onSelect: () => cyclePlanSegment(planSeg) }]
        : []),
    ],
  });

  actions.append(pinBtn, skipBtn, menu.wrap);
  card.append(seek, status, actions);
  return card;
}

export function renderWatchingTab() {
  const noVideo = document.getElementById('no-video-card');
  const workspace = document.getElementById('video-workspace');
  if (!noVideo || !workspace) return;

  updateAnalyzeButtonState();
  renderSetupCard();
  syncSnapFrameMenuItem();

  if (!videoState?.meta) {
    setLastWatchingRenderSig('none');
    noVideo.classList.remove('hidden');
    workspace.classList.add('hidden');
    prepareForVideo(null);
    return;
  }

  prepareForVideo(videoState.meta.videoId);
  setLastWatchingRenderSig(getWatchingRenderSignature());
  noVideo.classList.add('hidden');
  workspace.classList.remove('hidden');

  const meta = videoState.meta;
  const allSegs: SponsorSegment[] = [...videoState.sponsorSegments, ...videoState.aiSponsors];
  const nonChapterSegs = allSegs.filter((s) => s.category !== 'chapter');
  const totalSponsorSec = Math.round(
    nonChapterSegs
      .filter((s) => !s.disabled && s.category !== 'poi_highlight')
      .reduce((acc, s) => acc + Math.max(0, s.endTime - s.startTime), 0)
  );

  const titleEl = document.getElementById('video-title') as HTMLElement;
  titleEl.textContent = meta.title;
  titleEl.title = meta.title;
  (document.getElementById('video-channel') as HTMLElement).textContent = meta.channelName;
  (document.getElementById('video-duration') as HTMLElement).textContent = formatTimestamp(meta.durationSec);

  // Transcript status only when it is not simply ready (the verified pill covers that case).
  const trBadge = document.getElementById('video-transcript-badge') as HTMLElement;
  if (videoState.transcriptStatus === 'ready') {
    trBadge.classList.add('hidden');
  } else {
    setPill(trBadge, {
      label: videoState.transcriptStatus === 'loading' ? S.transcriptLoading : S.noTranscript,
      tone: 'neutral',
    });
    trBadge.classList.remove('hidden');
  }

  // An unsaved analysis (F4) shows chapters but is not in the Library; the "Not saved" bar says so.
  (document.getElementById('kb-saved-badge') as HTMLElement).classList.toggle(
    'hidden',
    !videoState.kbEntry || isUnsavedEntry(videoState.kbEntry)
  );
  if (ephemeralBar && isUnsavedEntry(videoState.kbEntry) && ephemeralBar.shownVideoId() !== meta.videoId) {
    // The tab pushed an unsaved analysis we have not shown the bar for (e.g. analyzed elsewhere).
    ephemeralBar.show(videoState.kbEntry as EphemeralEntry);
  } else if (ephemeralBar?.shownVideoId() === meta.videoId && !isUnsavedEntry(videoState.kbEntry) && videoState.kbEntry) {
    // Saved meanwhile (Keep in another panel, or re-analyzed with saving on).
    ephemeralBar.hide();
  }

  const trustBadge = document.getElementById('video-trust-badge');
  const mismatchAlert = document.getElementById('transcript-mismatch-alert');
  const tv = videoState.transcriptVerification;
  if (trustBadge) {
    if (!tv || (tv.ok && tv.confidence !== 'verified')) {
      // Accepted but not double-checked against the title (low confidence): show nothing.
      trustBadge.classList.add('hidden');
    } else if (tv.ok) {
      setPill(trustBadge, {
        label: S.verified,
        tone: 'ok',
        icon: 'check',
        title: tv.basis === 'video-id' ? S.verifiedByIdTitle : S.verifiedTitle(Math.round(tv.overlapRatio * 100)),
      });
      trustBadge.classList.remove('hidden');
    } else {
      setPill(trustBadge, {
        label: S.mismatch,
        tone: 'danger',
        icon: 'alert',
        title: tv.reason || 'The transcript may belong to a different video',
      });
      trustBadge.classList.remove('hidden');
    }
  }
  if (mismatchAlert) {
    if (tv && !tv.ok) {
      mismatchAlert.classList.remove('hidden');
      mismatchAlert.textContent = S.mismatchAlert(tv.reason || 'the transcript does not match.');
    } else {
      mismatchAlert.classList.add('hidden');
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
  renderFooter();

  const tldrWrap = document.getElementById('tldr-wrap');
  const tldrEl = document.getElementById('video-tldr') as HTMLElement;
  const tldrToggle = document.getElementById('tldr-toggle-btn') as HTMLButtonElement | null;
  if (videoState.kbEntry?.tldr) {
    tldrEl.textContent = videoState.kbEntry.tldr;
    tldrWrap?.classList.remove('hidden');
    tldrToggle?.classList.toggle('hidden', videoState.kbEntry.tldr.length < 90);
  } else {
    tldrWrap?.classList.add('hidden');
  }

  // Timeline: chapters, plan bands, sponsor bars, replay peaks, playhead
  (document.getElementById('timeline-current') as HTMLElement).textContent = formatTimestamp(videoState.currentTimeSec);
  (document.getElementById('timeline-total') as HTMLElement).textContent = formatTimestamp(meta.durationSec);

  const timeline = document.getElementById('visual-timeline') as HTMLElement;
  timeline.textContent = '';
  timeline.setAttribute('aria-valuemax', String(Math.round(meta.durationSec)));
  const duration = Math.max(1, meta.durationSec);
  const chapters = getMergedChapters();
  const hasPlan = Boolean(draftWatchPlan && draftWatchPlan.videoId === meta.videoId);

  for (const ch of chapters) {
    const block = document.createElement('div');
    block.className = 'vt-chapter';
    block.style.left = `${(ch.startTime / duration) * 100}%`;
    block.style.width = `${Math.max(0.5, ((ch.endTime - ch.startTime) / duration) * 100)}%`;
    block.title = `${formatTimestamp(ch.startTime)} ${ch.title}`;
    timeline.appendChild(block);
  }
  if (hasPlan) {
    for (const seg of draftWatchPlan!.segments) {
      const bar = document.createElement('div');
      bar.className =
        seg.action === 'focus' ? 'vt-plan-focus' : seg.action === 'normal' ? 'vt-plan-normal' : 'vt-plan-skip';
      bar.style.left = `${(seg.startSec / duration) * 100}%`;
      bar.style.width = `${Math.max(0.6, ((seg.endSec - seg.startSec) / duration) * 100)}%`;
      bar.title = `${S.planAction(seg.action, settings.focusPlaybackRate ?? 1)}: ${seg.title}`;
      timeline.appendChild(bar);
    }
  }
  const peaks = videoState.heatmapPeaks ?? [];
  for (const peak of peaks) {
    const mark = document.createElement('div');
    mark.className = 'vt-heat';
    mark.style.left = `${Math.min(99, (peak.startSec / duration) * 100)}%`;
    mark.title = `${S.mostReplayed} ${formatTimestamp(peak.startSec)} (${Math.round(peak.intensity * 100)}%)`;
    timeline.appendChild(mark);
  }
  for (const seg of nonChapterSegs) {
    if (seg.disabled) continue;
    const block = document.createElement('div');
    block.className = 'vt-sponsor';
    block.style.left = `${(seg.startTime / duration) * 100}%`;
    block.style.width = `${seg.actionType === 'poi' ? 1 : Math.max(0.6, ((seg.endTime - seg.startTime) / duration) * 100)}%`;
    block.style.background = CATEGORY_COLORS[seg.category] || '#00d400';
    block.title = `${CATEGORY_LABELS[seg.category]} (${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)})`;
    timeline.appendChild(block);
  }
  const playhead = document.createElement('div');
  playhead.className = 'vt-playhead';
  playhead.style.left = `${Math.min(100, (videoState.currentTimeSec / duration) * 100)}%`;
  timeline.appendChild(playhead);
  updateWatchingPlaybackOnly();

  const legend = document.getElementById('timeline-legend');
  if (legend) {
    legend.textContent = '';
    if (hasPlan) {
      legend.append(
        legendItem('is-focus', S.legendFocus),
        legendItem('is-normal', S.legendNormal),
        legendItem('is-skip', S.legendSkip)
      );
    }
    const visibleSegs = nonChapterSegs.filter((s) => !s.disabled && s.category !== 'poi_highlight');
    if (visibleSegs.length > 0) {
      legend.append(legendItem('is-sponsor', S.legendSponsor(visibleSegs.length, formatTimestamp(totalSponsorSec))));
    }
    if (peaks.length > 0) legend.append(legendItem('is-peak', S.legendPeak));
  }
  renderPeaks(peaks, chapters);
  renderNowSavedFrames();

  // Chapter view menu state
  document.querySelectorAll<HTMLElement>('#chapters-view-menu [data-mode]').forEach((item) => {
    setMenuItemChecked(item, item.dataset.mode === settings.chapterFilterMode);
  });
  setMenuItemChecked(document.getElementById('hide-skipped-menu-item'), Boolean(settings.hideIgnoredChapters));

  renderInterestFilterBar();

  // Chapters list
  const chList = document.getElementById('chapters-list') as HTMLElement;
  const activeCh = getActiveChapter(chapters, videoState.currentTimeSec);
  let hiddenSkippedCount = 0;
  let skipMatches = 0;
  const filteredChapters = chapters.filter((c) => {
    const isSkip = evaluateChapterRelevance(c, settings).relevance === 'skip';
    if (isSkip) skipMatches += 1;
    if (chapterSearch && !`${c.title} ${c.summary ?? ''}`.toLowerCase().includes(chapterSearch.toLowerCase())) {
      return false;
    }
    if (settings.hideIgnoredChapters && isSkip) {
      hiddenSkippedCount += 1;
      return false;
    }
    return true;
  });

  const summaryText = document.getElementById('chapters-summary-text');
  if (summaryText) summaryText.textContent = S.chaptersSummary(chapters.length, skipMatches, hiddenSkippedCount);

  preserveFocus(chList, () => {
    chList.textContent = '';
    chList.setAttribute('role', 'list');
    if (filteredChapters.length === 0) {
      chList.removeAttribute('role');
      if (chapters.length === 0) {
        chList.appendChild(emptyState({ title: S.noChaptersTitle, body: S.noChaptersBody, compact: true }));
      } else if (hiddenSkippedCount > 0) {
        chList.appendChild(
          emptyState({
            title: S.allHidden(hiddenSkippedCount),
            compact: true,
            actions: [
              button({
                label: S.showHidden,
                variant: 'ghost',
                onClick: () => void saveInterestUpdate({ hideIgnoredChapters: false }),
              }),
            ],
          })
        );
      } else {
        chList.appendChild(emptyState({ title: S.noChapterMatch, compact: true }));
      }
      return;
    }
    for (const ch of filteredChapters) chList.appendChild(renderChapterRow(ch, activeCh?.id));
  });

  // Sponsor and fluff segments
  (document.getElementById('sb-summary-text') as HTMLElement).textContent = String(nonChapterSegs.length);
  const fluffToggle = document.getElementById('quick-autoskip-fluff-toggle') as HTMLInputElement | null;
  if (fluffToggle) fluffToggle.checked = settings.categoryRules?.filler === 'skip';
  const segList = document.getElementById('segments-list') as HTMLElement;
  preserveFocus(segList, () => {
    segList.textContent = '';
    const aiSegs = videoState?.aiSponsors ?? [];
    const vid = videoState?.meta?.videoId;
    if (aiSegs.length > 0 && vid) {
      const activeCount = aiSegs.filter((s) => !s.disabled).length;
      const bar = document.createElement('div');
      bar.className = `deep-scan-persist-bar${videoState?.deepScanSaved ? ' is-saved' : ''}`;
      const info = document.createElement('span');
      info.className = 'deep-scan-persist-text';
      info.textContent = videoState?.deepScanSaved
        ? S.deepScanSavedHint(activeCount, aiSegs.length)
        : S.deepScanUnsavedHint(activeCount, aiSegs.length);
      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'btn-row';
      if (videoState?.deepScanSaved) {
        actionsWrap.append(
          button({
            label: S.deepScanClearBtn,
            variant: 'ghost',
            size: 'sm',
            focusKey: 'deepscan:clear',
            onClick: async () => {
              try {
                await sendMessage({ type: 'DEEP_SCAN_CLEAR', videoId: vid });
                if (videoState && videoState.meta?.videoId === vid) {
                  videoState.deepScanSaved = false;
                  videoState.aiSponsors = videoState.kbEntry?.aiSponsors ?? [];
                }
                renderWatchingTab();
                showBanner(S.deepScanClearedToast, 'info');
              } catch (err) {
                showErrorBanner(err, 'Could not clear saved Deep Scan');
              }
            },
          })
        );
      } else {
        actionsWrap.append(
          button({
            label: S.deepScanKeepBtn,
            icon: 'check',
            variant: 'primary',
            size: 'sm',
            focusKey: 'deepscan:keep',
            onClick: async () => {
              try {
                const res = await sendMessage<{ segments?: SponsorSegment[] }>({
                  type: 'DEEP_SCAN_SAVE',
                  videoId: vid,
                  segments: aiSegs,
                });
                if (videoState && videoState.meta?.videoId === vid) {
                  videoState.deepScanSaved = true;
                  if (Array.isArray(res?.segments)) videoState.aiSponsors = res.segments;
                }
                renderWatchingTab();
                showBanner(S.deepScanSavedToast(activeCount), 'success');
              } catch (err) {
                showErrorBanner(err, 'Could not keep Deep Scan');
              }
            },
          })
        );
      }
      bar.append(info, actionsWrap);
      segList.appendChild(bar);
    }
    if (nonChapterSegs.length === 0) {
      segList.appendChild(emptyState({ title: S.segmentsNone, compact: true }));
      return;
    }
    for (const seg of nonChapterSegs) segList.appendChild(renderSegmentRow(seg));
  });
}

function segmentSnippet(seg: SponsorSegment): string {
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
}

function renderSegmentRow(seg: SponsorSegment): HTMLElement {
  const card = document.createElement('div');
  card.className = `item-card seg-row${seg.disabled ? ' is-disabled' : ''}`;
  const label = CATEGORY_LABELS[seg.category] || seg.category;

  const seek = document.createElement('button');
  seek.type = 'button';
  seek.className = 'ch-seek';
  seek.dataset.focusKey = `seg:${seg.uuid}:seek`;
  const dot = document.createElement('span');
  dot.className = 'seg-dot';
  dot.style.background = CATEGORY_COLORS[seg.category] || '#00d400';
  dot.setAttribute('aria-hidden', 'true');
  const ts = document.createElement('span');
  ts.className = 'ts-badge';
  ts.textContent = `${formatTimestamp(seg.startTime)}–${formatTimestamp(seg.endTime)}`;
  const text = document.createElement('span');
  text.className = 'ch-text';
  const title = document.createElement('span');
  title.className = 'item-title';
  title.textContent = label;
  text.appendChild(title);
  const snippet = segmentSnippet(seg);
  if (seg.description || snippet) {
    const sub = document.createElement('span');
    sub.className = 'item-sub';
    sub.textContent = seg.description && snippet ? `${seg.description} — ${snippet}` : seg.description || snippet;
    text.appendChild(sub);
  }
  seek.append(dot, ts, text);
  seek.setAttribute('aria-label', `Play from ${formatTimestamp(seg.startTime)}: ${label}`);
  seek.addEventListener('click', () => {
    hideFramePreview();
    void seekVideo(seg.startTime);
  });
  bindHoverFramePreview(seek, () => ({
    spec: videoState?.storyboardSpec,
    durationSec: videoState?.meta?.durationSec ?? 0,
    timeSec: seg.startTime + Math.min(3, Math.max(0, Math.floor((seg.endTime - seg.startTime) / 3))),
    caption: label,
  }));

  const actions = document.createElement('div');
  actions.className = 'ch-actions';
  const jumpPast = iconButton({
    icon: 'skip-forward',
    label: S.segJumpPast(formatTimestamp(seg.endTime)),
    focusKey: `seg:${seg.uuid}:jump`,
    onClick: () => void seekVideo(seg.endTime, { reason: 'Jumped past segment' }),
  });
  // Match playback/tick.ts exactly: Filler/Tangent & other 'show' categories are suggestions ("Skip?"),
  // AI segments stay suggestions unless Auto-Fluff is on, and heatmap hints are always suggestions.
  const rawRule = settings.categoryRules?.[seg.category] ?? 'show';
  const effectiveRule =
    seg.source === 'heatmap'
      ? 'show'
      : seg.source === 'ai' && rawRule === 'skip' && settings.categoryRules?.filler !== 'skip'
        ? 'show'
        : rawRule;
  const segModeLabel = seg.disabled
    ? S.segEnable
    : seg.source === 'heatmap'
      ? S.segPeakSuggest
      : seg.source === 'ai'
        ? effectiveRule === 'skip'
          ? S.segAiSkip
          : S.segAiSuggest
        : effectiveRule === 'skip'
          ? S.segSkip
          : effectiveRule === 'mute'
            ? S.segMute
            : S.segSuggest;
  const toggleBtn = button({
    label: segModeLabel,
    variant: 'ghost',
    focusKey: `seg:${seg.uuid}:toggle`,
    title: seg.disabled
      ? 'Turn this segment back on'
      : effectiveRule === 'show'
        ? 'Shows a "Skip?" suggestion (does not auto-skip). Click to turn off for this video.'
        : 'Auto-skips this segment. Click to turn off for this video.',
    onClick: () => {
      if (!activeTabId) return;
      const nextDisabled = !seg.disabled;
      seg.disabled = nextDisabled;
      void sendTabMessage(activeTabId, { type: 'TOGGLE_SEGMENT_DISABLED', uuid: seg.uuid, disabled: nextDisabled });
      // If this video's Deep Scan is kept, persist the updated on/off choice right away.
      if (seg.source === 'ai' && videoState?.deepScanSaved && videoState.meta?.videoId) {
        void sendMessage({
          type: 'DEEP_SCAN_SAVE',
          videoId: videoState.meta.videoId,
          segments: videoState.aiSponsors,
        }).catch(() => {});
      }
      renderWatchingTab();
    },
  });
  actions.append(jumpPast, toggleBtn);
  card.append(seek, actions);
  return card;
}

function renderFooter() {
  const undoBtn = document.getElementById('undo-last-skip-btn') as HTMLButtonElement | null;
  if (undoBtn) {
    undoBtn.disabled = !videoState?.lastSkipInfo;
    undoBtn.title = S.undoSkipTitle(videoState?.lastSkipInfo?.reason);
  }
  const hasPlan = Boolean(draftWatchPlan && draftWatchPlan.videoId === videoState?.meta?.videoId);
  document.getElementById('plan-clear-btn')?.classList.toggle('hidden', !hasPlan);
  const status = document.getElementById('now-footer-status');
  if (status) {
    status.textContent = hasPlan
      ? isPlanApplied()
        ? S.planRunning
        : S.planReady
      : settings.autoSkipIgnoredChapters
        ? S.autoSkipOn
        : S.suggestOnly;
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
  preserveFocus(container, () => {
    container.textContent = '';
    if (topics.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted-small';
      empty.textContent = kind === 'ignore' ? S.noSkipTopics : S.noPriorityTopics;
      container.appendChild(empty);
      return;
    }
    topics.forEach((topic, i) => {
      const token = removableChip({
        label: topic,
        removeLabel: S.removeTopic(topic),
        tone: kind === 'ignore' ? 'warn' : 'ok',
        onRemove: () => onRemove(topic),
      });
      token.setAttribute('role', 'listitem');
      // After removing, focus lands on the token that took its place.
      const rm = token.querySelector<HTMLElement>('.token-remove');
      if (rm) rm.dataset.focusKey = `${containerId}:${i}`;
      container.appendChild(token);
    });
  });
}

export function renderInterestFilterBar() {
  const autoSkipEl = document.getElementById('quick-autoskip-toggle') as HTMLInputElement | null;
  if (autoSkipEl) autoSkipEl.checked = settings.autoSkipIgnoredChapters;
  const hideEl = document.getElementById('hide-skipped-toggle') as HTMLInputElement | null;
  if (hideEl) hideEl.checked = settings.hideIgnoredChapters;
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
    const b = chip({ label: p.label, title: p.title, pressed: false, className: 'chip-sm' });
    b.dataset.cutMin = String(p.minutes);
    group.appendChild(b);
  }
  if (selected) input.value = String(selected.minutes);
  syncCutPresetSelection();
}

/** Marks the preset whose minutes equal the input value (none when a custom value is typed). */
function syncCutPresetSelection() {
  const input = document.getElementById('cut-budget-input') as HTMLInputElement | null;
  const val = Number(input?.value);
  document.querySelectorAll<HTMLButtonElement>('#cut-preset-group [data-cut-min]').forEach((b) => {
    setChipPressed(b, Number(b.dataset.cutMin) === val);
  });
}

/** Alt+Z inside the panel: same UNDO_LAST_SKIP the YouTube page uses (U-21). */
async function undoLastSkipFromPanel() {
  const tabId = await resolveTargetYouTubeTabId();
  if (!tabId) {
    showBanner(S.noYouTubeTab, 'error');
    return;
  }
  try {
    const res = await sendTabMessage<{ ok?: boolean }>(tabId, { type: 'UNDO_LAST_SKIP' });
    showBanner(res?.ok ? S.undid : S.nothingToUndo, 'info');
  } catch {
    showBanner(S.reconnect, 'error');
  }
}

async function saveSetting(partial: Partial<ExtensionSettings>) {
  const res = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_SAVE', settings: partial });
  setSettings(res.settings);
}

export function bindNowEvents() {
  mountNowFeatures();

  // U-21: Alt+Z in the panel reverses the last skip on the YouTube tab.
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key.toLowerCase() !== 'z' && e.code !== 'KeyZ') return;
    e.preventDefault();
    void undoLastSkipFromPanel();
  });

  // Menus, disclosures
  const moreBtn = document.getElementById('now-more-btn') as HTMLButtonElement | null;
  const moreMenu = document.getElementById('now-more-menu');
  if (moreBtn && moreMenu) bindMenu(moreBtn, moreMenu);
  const snapBtn = document.getElementById('now-quick-snap-btn') as HTMLButtonElement | null;
  const snapMenu = document.getElementById('now-snap-menu');
  if (snapBtn && snapMenu) bindMenu(snapBtn, snapMenu);
  const viewBtn = document.getElementById('chapters-view-btn') as HTMLButtonElement | null;
  const viewMenu = document.getElementById('chapters-view-menu');
  if (viewBtn && viewMenu) bindMenu(viewBtn, viewMenu);

  const paceToggle = document.getElementById('pace-popover-toggle');
  const paceBar = document.getElementById('pace-bar');
  if (paceToggle && paceBar) {
    paceCtrl = bindDisclosure(paceToggle, paceBar, { focusOnOpen: '#pace-rate-input' });
  }
  document.getElementById('pace-close-btn')?.addEventListener('click', () => paceCtrl?.close(true));
  document.getElementById('open-pace-menu-item')?.addEventListener('click', () => paceCtrl?.open(true));

  const editBtn = document.getElementById('skip-topics-edit-btn');
  const editor = document.getElementById('skip-topics-editor');
  if (editBtn && editor) {
    editBtn.setAttribute('aria-label', S.editSkipTopicsLabel);
    skipEditorCtrl = bindDisclosure(editBtn, editor, { focusOnOpen: '#quick-ignore-input' });
  }
  document.getElementById('skip-topics-close-btn')?.addEventListener('click', () => skipEditorCtrl?.close(true));

  const searchToggle = document.getElementById('chapter-search-toggle');
  const searchRow = document.getElementById('chapter-search-row');
  if (searchToggle && searchRow) {
    bindDisclosure(searchToggle, searchRow, {
      focusOnOpen: '#chapter-search',
      onToggle: (open) => {
        if (!open && chapterSearch) {
          chapterSearch = '';
          (document.getElementById('chapter-search') as HTMLInputElement).value = '';
          renderWatchingTab();
        }
      },
    });
  }

  const sbToggle = document.getElementById('sb-drawer-toggle');
  const sbBody = document.getElementById('sb-drawer-body');
  if (sbToggle && sbBody) sbCtrl = bindDisclosure(sbToggle, sbBody);

  // Skip-topic editor controls
  document.getElementById('quick-autoskip-toggle')?.addEventListener('change', (e) => {
    void saveInterestUpdate({ autoSkipIgnoredChapters: (e.currentTarget as HTMLInputElement).checked });
  });
  document.getElementById('hide-skipped-toggle')?.addEventListener('change', (e) => {
    void saveInterestUpdate({ hideIgnoredChapters: (e.currentTarget as HTMLInputElement).checked });
  });
  document.getElementById('hide-skipped-menu-item')?.addEventListener('click', () => {
    void saveInterestUpdate({ hideIgnoredChapters: !settings.hideIgnoredChapters });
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
      showBanner(S.skipTopicAdded(val), 'success');
      input?.focus();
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

  const timelineEl = document.getElementById('visual-timeline');
  timelineEl?.addEventListener('click', (e) => {
    hideFramePreview();
    if (!videoState?.meta) return;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    void seekVideo(ratio * videoState.meta.durationSec);
  });
  timelineEl?.addEventListener('mousemove', (e) => {
    if (!videoState?.meta || !videoState.storyboardSpec) return;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const sec = ratio * videoState.meta.durationSec;
    const ch = getActiveChapter(getMergedChapters(), sec);
    showFramePreview({
      spec: videoState.storyboardSpec,
      durationSec: videoState.meta.durationSec,
      timeSec: sec,
      caption: ch?.title,
      anchorRect: new DOMRect(e.clientX, rect.top, 0, rect.height),
    });
  });
  timelineEl?.addEventListener('mouseleave', hideFramePreview);
  // U-5: the timeline is a slider for keyboard users too.
  timelineEl?.addEventListener('keydown', (e) => {
    if (!videoState?.meta) return;
    const dur = videoState.meta.durationSec;
    const cur = videoState.currentTimeSec;
    const map: Record<string, number> = {
      ArrowRight: cur + 5,
      ArrowUp: cur + 5,
      ArrowLeft: cur - 5,
      ArrowDown: cur - 5,
      PageUp: cur + 30,
      PageDown: cur - 30,
      Home: 0,
      End: Math.max(0, dur - 1),
    };
    const target = map[e.key];
    if (target === undefined) return;
    e.preventDefault();
    void seekVideo(Math.max(0, Math.min(dur, target)));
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

  document.getElementById('quick-autoskip-fluff-toggle')?.addEventListener('change', async (e) => {
    const on = (e.currentTarget as HTMLInputElement).checked;
    await saveSetting({ categoryRules: { ...settings.categoryRules, filler: on ? 'skip' : 'show' } });
    renderWatchingTab();
    showBanner(on ? S.fluffOn : S.fluffOff, 'info');
  });

  const deepScanBtn = document.getElementById('deep-skip-scan-btn') as HTMLButtonElement | null;
  const deepScanInline = document.getElementById('deep-scan-inline-btn') as HTMLButtonElement | null;
  const runDeepScan = async (btn: HTMLButtonElement) => {
    if (!videoState?.meta) return;
    if (videoState.transcript.length === 0) {
      showErrorBanner(new Error('No transcript loaded yet for this video.'), S.noTranscriptYet);
      return;
    }
    const meta = videoState.meta;
    const transcript = videoState.transcript;
    const sponsorSegments = videoState.sponsorSegments;
    if (deepScanInline) setButtonLabel(deepScanInline, S.deepScanBusy);
    const jobId = newJobId('deep-scan');
    try {
      const res = await runLongJob(
        { label: S.deepScanLabel, trigger: btn, timeoutMs: JOB_WAIT_MS.ai, onCancel: () => cancelPanelJob(jobId) },
        () =>
          sendMessage<{ segments: SponsorSegment[] }>({ type: 'DEEP_SKIP_SCAN', meta, transcript, sponsorSegments, jobId })
      );
      if (!videoState || videoState.meta?.videoId !== meta.videoId) return;
      videoState.aiSponsors = res.segments ?? [];
      videoState.deepScanSaved = false;
      renderWatchingTab();
      sbCtrl?.open(false);
      showBanner(res.segments.length > 0 ? S.deepScanFound(res.segments.length) : S.deepScanNone, 'success');
    } catch (err) {
      reportJobFailure(err, S.cancelDeepScan, S.deepScanFailed, { retry: () => btn.click() });
    } finally {
      if (deepScanInline) setButtonLabel(deepScanInline, 'Deep Scan');
    }
  };
  deepScanBtn?.addEventListener('click', () => void runDeepScan(deepScanBtn));
  deepScanInline?.addEventListener('click', () => void runDeepScan(deepScanInline));

  // Plan box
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
      showErrorBanner(new Error('Transcript verification failed — refresh captions before planning.'), S.planMismatch);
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
    btn.textContent = S.planBuilding;
    const meta = videoState.meta;
    const chapters = getMergedChapters();
    const transcript = videoState.transcript;
    const sponsorSegments = [...videoState.sponsorSegments, ...videoState.aiSponsors];
    const jobId = newJobId('plan');
    try {
      const res = await runLongJob(
        {
          label: `Planning a ${budgetMinutes}m target`,
          trigger: btn,
          timeoutMs: JOB_WAIT_MS.ai,
          onCancel: () => cancelPanelJob(jobId),
        },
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
            heatmapPeaks: videoState?.heatmapPeaks ?? [],
            jobId,
          })
      );
      draftWatchPlan = migrateWatchPlan(res.plan);
      renderWatchingTab();
      if (draftWatchPlan) {
        showBanner(
          S.planBannerReady(
            res.usedAi ? 'AI' : 'local',
            formatWatchPlanSummary(summarizeWatchPlan(draftWatchPlan, viewerBaseRate()), viewerBaseRate())
          ),
          'success'
        );
      }
    } catch (err) {
      reportJobFailure(err, S.cancelPlan, S.planFailed, { retry: () => btn.click() });
    } finally {
      btn.textContent = 'Plan';
    }
  });

  document.getElementById('plan-clear-btn')?.addEventListener('click', async () => {
    if (isPlanApplied()) await stopActivePlan();
    draftWatchPlan = null;
    renderWatchingTab();
    document.getElementById('plan-cut-btn')?.focus();
  });

  document.getElementById('whats-new-btn')?.addEventListener('click', async (e) => {
    if (!videoState?.meta) return;
    const btn = e.currentTarget as HTMLButtonElement;
    const meta = videoState.meta;
    const chapters = getMergedChapters();
    const transcript = videoState.transcript;
    try {
      const res = await runLongJob({ label: S.noveltyComparing, trigger: btn, timeoutMs: JOB_WAIT_MS.ai }, () =>
        sendMessage<{ report: NoveltyReport; usedAi: boolean }>({ type: 'CHECK_VIDEO_NOVELTY', meta, chapters, transcript })
      );
      currentNoveltyReport = res.report;
      renderNoveltyReport();
      showBanner(S.noveltyDone(res.report.noveltyScore, res.report.comparedCount), 'success');
    } catch (err) {
      showErrorBanner(err, S.noveltyFailed, { retry: () => btn.click() });
    }
  });

  document.getElementById('undo-last-skip-btn')?.addEventListener('click', () => {
    void undoLastSkipFromPanel();
  });

  // Speed and voice
  document.getElementById('pace-wpm-badge')?.addEventListener('click', (e) => {
    const gaps = document.getElementById('pace-gaps-list');
    if (!gaps) return;
    const open = gaps.classList.toggle('hidden') === false;
    (e.currentTarget as HTMLElement).setAttribute('aria-expanded', String(open));
  });

  document.getElementById('pace-auto-btn')?.addEventListener('click', () => {
    if (!videoState) return;
    const pace = estimateSpeakerPace(videoState.transcript, videoState.sponsorSegments, settings.targetWpm ?? 185);
    const target = pace ? pace.recommendedRate : 1.5;
    void setVideoPlaybackRate(target).then(() => {
      showBanner(pace ? S.autoSpeed(pace.wpm, pace.label, target) : S.autoSpeedPlain(target), 'success');
    });
  });
  document.getElementById('pace-dec-btn')?.addEventListener('click', () => {
    void setVideoPlaybackRate(normalizePlaybackRate(videoState?.playbackRate ?? 1) - 0.1);
  });
  document.getElementById('pace-inc-btn')?.addEventListener('click', () => {
    void setVideoPlaybackRate(normalizePlaybackRate(videoState?.playbackRate ?? 1) + 0.1);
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
    showBanner(next === 'window' ? S.windowOn(settings.dynamicWindowSec ?? 60) : S.windowOff, 'info');
  });
  document.getElementById('pace-chapter-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'chapter' ? 'off' : 'chapter';
    await setPaceMode(next);
    showBanner(next === 'chapter' ? S.chapterOn : S.chapterOff, 'info');
  });
  document.getElementById('pace-silence-btn')?.addEventListener('click', async () => {
    const next = getEffectivePaceMode() === 'silence' ? 'off' : 'silence';
    await setPaceMode(next);
    showBanner(
      next === 'silence'
        ? S.silenceOn(settings.silenceThresholdDb ?? -38, settings.silenceBoostRate ?? 2.5)
        : S.silenceOff,
      'info'
    );
  });

  document.querySelectorAll<HTMLButtonElement>('[data-pace-win]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const win = Number(btn.dataset.paceWin);
      if (!Number.isFinite(win)) return;
      await saveSetting({ dynamicWindowSec: win });
      renderPaceBar();
    });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-rate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rate = Number(btn.dataset.silRate);
      if (!Number.isFinite(rate)) return;
      await saveSetting({ silenceBoostRate: rate });
      renderPaceBar();
    });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sil-db]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const db = Number(btn.dataset.silDb);
      if (!Number.isFinite(db)) return;
      await saveSetting({ silenceThresholdDb: db });
      renderPaceBar();
    });
  });

  document.getElementById('pace-crisp-btn')?.addEventListener('click', async () => {
    const nextEnabled = !settings.crispVoiceEnabled;
    try {
      await saveSetting({ crispVoiceEnabled: nextEnabled });
      renderPaceBar();
      showBanner(nextEnabled ? S.crispOn : S.crispOff, 'info');
    } catch {
      showBanner(S.crispFailed, 'error');
    }
  });

  document.getElementById('tldr-toggle-btn')?.addEventListener('click', (e) => {
    const tldr = document.getElementById('video-tldr');
    const btn = e.currentTarget as HTMLButtonElement;
    if (!tldr) return;
    const expanded = !tldr.classList.toggle('clamped');
    btn.textContent = expanded ? S.tldrLess : S.tldrMore;
    btn.setAttribute('aria-expanded', String(expanded));
  });

  document.querySelectorAll<HTMLElement>('#chapters-view-menu [data-mode]').forEach((item) => {
    item.addEventListener('click', async () => {
      await saveSetting({ chapterFilterMode: item.dataset.mode as ChapterFilterMode });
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
      showErrorBanner(new Error('No transcript available for this video yet.'), S.noTranscriptYet);
      return;
    }
    const targetMeta = videoState.meta;
    const targetVideoId = targetMeta.videoId;
    if (analyzingVideoIds.has(targetVideoId)) return;
    const targetTranscript = [...videoState.transcript];
    const targetChapters = [...videoState.youtubeChapters];
    const targetSponsors = [...videoState.sponsorSegments];

    // F4: with "Save to Library when I analyze" off, the result is kept for this session only.
    const unsaved = analyzeMessageType(settings) === 'ANALYZE_EPHEMERAL';
    // ANALYZE_EPHEMERAL takes no jobId, so only the saving run offers Cancel (item 23).
    const jobId = unsaved ? null : newJobId('analyze');
    const input = {
      meta: targetMeta,
      transcript: targetTranscript,
      youtubeChapters: targetChapters,
      sponsorSegments: targetSponsors,
      heatmapPeaks: videoState?.heatmapPeaks ?? [],
    };

    analyzingVideoIds.add(targetVideoId);
    discardedEphemeral.delete(targetVideoId);
    updateAnalyzeButtonState();
    renderOpenTabsBar();
    try {
      const res = await runLongJob(
        {
          label: unsaved ? S.analyzingUnsaved(targetMeta.title, engineName()) : S.analyzing(targetMeta.title, engineName()),
          timeoutMs: JOB_WAIT_MS.ai,
          onCancel: jobId ? () => cancelPanelJob(jobId) : undefined,
        },
        () =>
          sendMessage<{ entry: KnowledgeEntry }>(
            jobId ? { type: 'ANALYZE_VIDEO_API', ...input, jobId } : { type: 'ANALYZE_EPHEMERAL', ...input }
          )
      );
      applyEntryToStates(res.entry, res.entry.videoId);
      if (videoState?.meta?.videoId === res.entry.videoId) renderWatchingTab();
      if (isUnsavedEntry(res.entry)) {
        if (videoState?.meta?.videoId === res.entry.videoId) ephemeralBar?.show(res.entry as EphemeralEntry);
        showBanner(S.analyzedUnsaved(res.entry.chapters.length), 'success');
      } else {
        if (ephemeralBar?.shownVideoId() === res.entry.videoId) ephemeralBar.hide();
        await loadKb();
        showBanner(S.analyzed(res.entry.chapters.length, res.entry.title), 'success');
      }
    } catch (err) {
      reportJobFailure(err, S.cancelAnalyze, S.analyzeFailed, {
        retry: () => document.getElementById('analyze-api-btn')?.click(),
      });
    } finally {
      analyzingVideoIds.delete(targetVideoId);
      updateAnalyzeButtonState();
      renderOpenTabsBar();
      if (settings.apiProvider === 'openrouter') void loadOpenRouterStatus(false);
    }
  });

  // Subscription bridge (Claude / ChatGPT / Gemini web tabs)
  document.querySelectorAll<HTMLElement>('[data-bridge-provider]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!videoState?.meta) return;
      if (videoState.transcript.length === 0) {
        showErrorBanner(new Error('No transcript loaded yet for this video.'), S.noTranscriptYet);
        return;
      }
      const provider = btn.dataset.bridgeProvider as SubscriptionProvider;
      try {
        const res = await sendMessage<{ prompt: string }>({
          type: 'START_SUBSCRIPTION_BRIDGE',
          provider,
          kind: 'analyze_video',
          meta: videoState.meta,
          transcript: videoState.transcript,
          youtubeChapters: videoState.youtubeChapters,
          sponsorSegments: videoState.sponsorSegments,
          heatmapPeaks: videoState.heatmapPeaks ?? [],
          tabId: activeTabId ?? undefined,
        });
        await navigator.clipboard.writeText(res.prompt).catch(() => {});
        const names: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };
        showBanner(S.bridgeOpened(names[provider] ?? provider), 'success');
      } catch (err) {
        showErrorBanner(err, S.bridgeFailed);
      }
    });
  });

  // Paste AI reply
  document.getElementById('toggle-manual-paste-btn')?.addEventListener('click', () => {
    document.getElementById('manual-paste-box')?.classList.remove('hidden');
    document.getElementById('manual-paste-input')?.focus();
  });
  document.getElementById('close-manual-paste-btn')?.addEventListener('click', () => {
    document.getElementById('manual-paste-box')?.classList.add('hidden');
    document.getElementById('now-more-btn')?.focus();
  });

  document.getElementById('copy-prompt-only-btn')?.addEventListener('click', async () => {
    if (!videoState?.meta || videoState.transcript.length === 0) {
      showBanner(S.needVideo, 'error');
      return;
    }
    const stripped = stripSponsorSegmentsFromTranscript(videoState.transcript, videoState.sponsorSegments);
    const { buildVideoAnalysisPrompt } = await import('../../shared/prompts');
    const { formatTranscriptForPrompt } = await import('../../shared/transcript');
    const formatted = formatTranscriptForPrompt(stripped.cleanedCues);
    const prompt = buildVideoAnalysisPrompt(
      videoState.meta,
      formatted.text,
      videoState.youtubeChapters,
      videoState.sponsorSegments.filter((s) => s.category !== 'chapter').length,
      { topicsCare: settings.topicsCare, topicsIgnore: settings.topicsIgnore }
    );
    await navigator.clipboard.writeText(prompt);
    showBanner(S.promptCopied, 'success');
  });

  document.getElementById('import-manual-btn')?.addEventListener('click', async () => {
    if (!videoState?.meta) return;
    const rawText = (document.getElementById('manual-paste-input') as HTMLTextAreaElement).value;
    if (!rawText.trim()) {
      showBanner(S.pasteFirst, 'error');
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
      showBanner(S.imported(res.entry.chapters.length), 'success');
    } catch (err) {
      showErrorBanner(err, S.parseFailed);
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
      showBanner(
        res.queuedCount > 0 ? S.queuedOpenTabs(res.queuedCount) : S.allOpenSaved(res.skippedSavedCount),
        res.queuedCount > 0 ? 'success' : 'info'
      );
    } catch (err) {
      showErrorBanner(err, S.queueOpenFailed);
    }
  });
}

/** Re-render guard used by main.ts so playback ticks don't rebuild the list. */
export function watchingSignatureChanged(): boolean {
  return getWatchingRenderSignature() !== lastWatchingRenderSig;
}
