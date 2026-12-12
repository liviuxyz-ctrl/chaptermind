/**
 * Side panel entry point (bundled by scripts/build.mjs). Bootstrap only: registers the runtime and
 * tab listeners, wires each tab, then loads settings / state. Views live in ./tabs and ./components,
 * shared state in ./store.
 */
import { watchFileIssue } from '../shared/channel-file-state';
import type { ExtensionSettings, RuntimeMessage } from '../shared/types';
import {
  formProvider,
  activeTabId,
  videoState,
  tabStateByTabId,
  settings,
  lastWatchingRenderSig,
  queueJobs,
  activityLogs,
  setActiveTabId,
  setVideoState,
  setSettings,
  setQueueJobs,
  setActivityLogs,
  subscribe,
} from './store';
import type { PlaybackTick } from '../shared/playback-tick';
import { connectPlaybackPort, createPlaybackPortManager } from './playback-port';
import { observeWatchlistScope } from '../shared/watchlist-scope';
import { queueUpdateNeedsLibraryReload } from './queue-reload';
import { sendMessage, refreshOpenYouTubeTabs, syncActiveYouTubeTab } from './messaging';
import { showBanner, bindBannerEvents } from './components/banner';
import { observeGlyphButtons } from './components/glyph-buttons';
import { bindTabNavigation } from './components/tab-nav';
import {
  refreshPermissionBanner,
  bindPermissionBannerEvents,
} from './components/permission-banner';
import { loadSetupCardDismissed, bindSetupCardEvents } from './components/setup-card';
import {
  syncPlanWithPins,
  getWatchingRenderSignature,
  updateWatchingPlaybackOnly,
  updateAnalyzeButtonState,
  invalidateTabWatchlist,
  renderOpenTabsBar,
  renderWatchingTab,
  bindNowEvents,
  filterIncomingState,
  showFramePending,
  showFrameSnapReply,
} from './tabs/now';
import { renderTranscriptTab, bindTranscriptEvents, updateTranscriptPlayback } from './tabs/transcript';
import { initTheme } from './theme';
import { hydrateIcons } from './icons';
import {
  renderKbAnswer,
  renderKbTab,
  loadKb,
  renderQueueCard,
  loadQueue,
  renderLogsDrawer,
  loadLogs,
  bindLibraryEvents,
} from './tabs/library';
import {
  renderSettingsInterestChips,
  renderEngineChip,
  renderSettingsTab,
  loadOpenRouterStatus,
  renderOpenRouterPanel,
  bindSettingsEvents,
} from './tabs/settings';
import { bindLimitsEvents } from './tabs/limits';

/** Wires every tab and shared component; called once from init(). Order follows the old single bindEvents(). */
function bindEvents() {
  const fileIssue = document.getElementById('library-file-issue');
  if (fileIssue) watchFileIssue(fileIssue);
  document.getElementById('open-discovery-btn')?.addEventListener('click', () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('studio.html#discovery') });
  });
  document.getElementById('open-studio-btn')?.addEventListener('click', () => {
    const url = chrome.runtime.getURL('studio.html');
    if (chrome.tabs?.query && chrome.tabs?.create) {
      chrome.tabs.query({ url }, (tabs) => {
        const existing = tabs?.[0];
        if (existing?.id) {
          void chrome.tabs.update(existing.id, { active: true });
          if (typeof existing.windowId === 'number' && chrome.windows?.update) {
            void chrome.windows.update(existing.windowId, { focused: true });
          }
        } else {
          void chrome.tabs.create({ url });
        }
      });
    } else {
      window.open(url, '_blank', 'noopener');
    }
  });
  document.getElementById('home-edit-topics')?.addEventListener('click', () => {
    document.getElementById('tabbtn-settings')?.click();
    const card = document.querySelector<HTMLDetailsElement>('#interests-card');
    if (!card) return;
    card.open = true;
    card.scrollIntoView({ block: 'start' });
    document.getElementById(settings.watchlistBadges ? 'set-care-input' : 'set-watchlist-badges')?.focus();
  });
  const build = document.getElementById('home-build');
  if (build) build.textContent = 'v' + chrome.runtime.getManifest().version;
  bindBannerEvents();
  bindTabNavigation();
  bindNowEvents();
  bindPermissionBannerEvents();
  bindSettingsEvents();
  bindTranscriptEvents();
  bindLibraryEvents();
  bindSetupCardEvents();
  bindLimitsEvents();
}

/** Saved video ids from the last QUEUE_UPDATED (null until one arrives); see queue-reload.ts. */
let lastQueueLibraryIds: Set<string> | null = null;

observeWatchlistScope(invalidateTabWatchlist);
chrome.runtime.onMessage.addListener((msg: RuntimeMessage, sender) => {
  if (msg.type === 'VIDEO_STATE_CHANGED') {
    if (sender.tab?.url?.includes('cm_headless=1')) {
      return;
    }
    const incoming = filterIncomingState(msg.state);
    if (sender.tab?.id) {
      tabStateByTabId.set(sender.tab.id, incoming ?? msg.state);
      // Never let an inactive background YouTube tab overwrite the currently inspected video
      if (!sender.tab.active && sender.tab.id !== activeTabId) {
        renderOpenTabsBar();
        return;
      }
      if (sender.tab.active) {
        setActiveTabId(sender.tab.id);
      }
      // A full broadcast proves the content script is there: reopen the playback port if it dropped.
      playbackPort.nudge(sender.tab.id);
    }
    setVideoState(incoming);
    const nextSig = getWatchingRenderSignature();
    if (nextSig === lastWatchingRenderSig) {
      updateWatchingPlaybackOnly();
      updateTranscriptPlayback();
    } else {
      renderWatchingTab();
      renderTranscriptTab();
    }
    renderOpenTabsBar();
  } else if (sender.tab) {
    // Everything below is a broadcast from the service worker; content scripts may not send it (S-11).
    return;
  } else if (msg.type === 'FRAME_SNAP_STARTED') {
    if (settings.frameArtifactsEnabled === true) {
      showFramePending();
    }
  } else if (msg.type === 'FRAME_SNAP_RESULT') {
    // Snap frame (screenshot) picked from the right-click menu on the YouTube page.
    if (settings.frameArtifactsEnabled === true && msg.reply && typeof msg.reply === 'object') {
      showFrameSnapReply(msg.reply);
    }
  } else if (msg.type === 'PROTECTED_SPANS_UPDATED') {
    if (videoState?.meta?.videoId === msg.videoId && Array.isArray(msg.spans)) {
      videoState.protectedSpans = msg.spans;
      syncPlanWithPins();
      renderWatchingTab();
    }
  } else if (msg.type === 'SETTINGS_UPDATED') {
    setSettings(msg.settings);
    renderWatchingTab();
    renderTranscriptTab();
    renderKbTab();
    renderSettingsInterestChips();
    // Settings can change outside the form (import, another panel); keep the header chip in step.
    renderEngineChip();
    void refreshPermissionBanner();
  } else if (msg.type === 'ANALYSIS_COMPLETED') {
    for (const [tid, st] of tabStateByTabId.entries()) {
      if (st.meta?.videoId === msg.entry.videoId) {
        tabStateByTabId.set(tid, {
          ...st,
          kbEntry: msg.entry,
          aiSponsors: msg.entry.aiSponsors,
        });
      }
    }
    if (videoState?.meta?.videoId === msg.entry.videoId) {
      videoState.kbEntry = msg.entry;
      videoState.aiSponsors = msg.entry.aiSponsors;
      renderWatchingTab();
    }
    void loadKb();
  } else if (msg.type === 'BRIDGE_ANALYSIS_READY') {
    for (const [tid, st] of tabStateByTabId.entries()) {
      if (st.meta?.videoId === msg.entry.videoId) {
        tabStateByTabId.set(tid, {
          ...st,
          kbEntry: msg.entry,
          aiSponsors: msg.entry.aiSponsors,
        });
      }
    }
    if (videoState?.meta?.videoId === msg.entry.videoId) {
      videoState.kbEntry = msg.entry;
      videoState.aiSponsors = msg.entry.aiSponsors;
      renderWatchingTab();
    }
    void loadKb();
    showBanner(
      `Captured ${msg.entry.chapters.length} chapters from your AI subscription and saved them to the Library.`,
      'success'
    );
  } else if (msg.type === 'OPENROUTER_USAGE_UPDATED') {
    void loadOpenRouterStatus(false);
  } else if (msg.type === 'BRIDGE_KB_ANSWER_READY') {
    const ansBox = document.getElementById('kb-answer-box');
    if (ansBox) {
      renderKbAnswer(ansBox, msg.answer, msg.entries ?? []);
    }
    showBanner('Captured the answer from your AI subscription.', 'success');
  } else if (msg.type === 'QUEUE_UPDATED') {
    const reloadLibrary = queueUpdateNeedsLibraryReload(queueJobs, msg.jobs, lastQueueLibraryIds, msg.kbVideoIds);
    if (msg.kbVideoIds) lastQueueLibraryIds = new Set(msg.kbVideoIds);
    setQueueJobs(msg.jobs);
    renderQueueCard();
    renderOpenTabsBar();
    updateAnalyzeButtonState();
    if (reloadLibrary) {
      void loadKb();
    }
  } else if (msg.type === 'LOGS_UPDATED') {
    setActivityLogs(msg.logs);
    renderLogsDrawer();
  }
});

/**
 * #26: a PlaybackTick from the followed tab. Only the playback fields change, so the cheap update
 * runs (timeline, active chapter, pace badge, transcript line) unless the render signature moved.
 */
function onPlaybackTick(tick: PlaybackTick) {
  const vs = videoState;
  if (!vs?.meta || tick.videoId !== vs.meta.videoId) return;
  vs.currentTimeSec = tick.currentTimeSec;
  vs.paused = tick.paused;
  vs.playbackRate = tick.playbackRate;
  if (tick.userBaseRate !== null) vs.userBaseRate = tick.userBaseRate;
  if (getWatchingRenderSignature() === lastWatchingRenderSig) {
    updateWatchingPlaybackOnly();
    updateTranscriptPlayback();
  } else {
    renderWatchingTab();
    renderTranscriptTab();
  }
}

const playbackPort = createPlaybackPortManager({
  connect: (tabId, onTick, onDisconnect) => connectPlaybackPort(tabId, onTick, { onDisconnect }),
  onTick: onPlaybackTick,
  onStatus: (open) => {
    document.body.dataset.playbackPort = open ? 'open' : 'closed';
  },
});
// Follow the tab the panel inspects; no YouTube tab (null) closes the port.
subscribe((key) => {
  if (key === 'activeTabId') playbackPort.setTarget(activeTabId);
  if (key === 'settings') {
    const topics = document.getElementById('home-topics');
    const help = document.getElementById('home-topic-help');
    if (!topics || !help) return;
    const care = settings.topicsCare ?? [];
    help.textContent = !settings.watchlistBadges
      ? 'Topic badges are off. Choose Edit topics to enable them.'
      : care.length ? 'Look for ★ Your topic on matching videos in your feed.'
      : 'Choose Edit topics to start highlighting videos in your feed.';
    const labels = care.slice(0, 4);
    if (care.length > 4) labels.push('+' + (care.length - 4));
    topics.replaceChildren(...labels.map(label => {
      const tag = document.createElement('span');
      tag.textContent = label;
      return tag;
    }));
  }
});
window.addEventListener('pagehide', () => playbackPort.close());

chrome.tabs.onActivated.addListener(() => void syncActiveYouTubeTab());
chrome.windows?.onFocusChanged?.addListener(() => void syncActiveYouTubeTab());
chrome.tabs.onCreated?.addListener(() => void refreshOpenYouTubeTabs());
chrome.tabs.onRemoved?.addListener((tabId) => {
  tabStateByTabId.delete(tabId);
  void refreshOpenYouTubeTabs();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete') {
    void refreshOpenYouTubeTabs();
  }
  if (tabId === activeTabId && (changeInfo.status === 'complete' || changeInfo.url)) {
    void syncActiveYouTubeTab();
  }
});

// Theme first so the panel never flashes the wrong palette.
initTheme();

async function init() {
  hydrateIcons(document);
  const app = document.getElementById('app');
  if (app) observeGlyphButtons(app);
  bindEvents();
  await loadSetupCardDismissed();
  const res = await sendMessage<{ settings: ExtensionSettings }>({ type: 'SETTINGS_GET' });
  setSettings(res.settings);
  renderSettingsTab();
  updateAnalyzeButtonState();
  const initialTab = new URLSearchParams(window.location.search).get('tab');
  if (initialTab) {
    document.querySelector<HTMLButtonElement>(`.tab[data-tab="${CSS.escape(initialTab)}"]`)?.click();
  }
  void refreshPermissionBanner();
  chrome.permissions?.onAdded?.addListener(() => void refreshPermissionBanner());
  chrome.permissions?.onRemoved?.addListener(() => void refreshPermissionBanner());
  void loadOpenRouterStatus(false);
  // Keep the "resets in" countdown fresh.
  window.setInterval(() => {
    if (settings.apiProvider === 'openrouter' || formProvider === 'openrouter') renderOpenRouterPanel();
  }, 60_000);
  await Promise.all([syncActiveYouTubeTab(), loadKb(), loadQueue(), loadLogs()]);
  await refreshOpenYouTubeTabs();
}

void init();
