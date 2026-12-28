/** Content-script helpers: SponsorBlock lookup and opening the side panel. */

import { fetchSponsorBlockSegments } from '../../shared/sponsorblock';
import { loadSettings } from '../services/settings-store';
import { SPONSOR_CACHE_MAX, getSponsorCache, setBounded } from '../state';
import type { PartialHandlerRegistry } from '../router';

const sponsorCache = getSponsorCache();

export const youtubeHandlers = {
  // One extension-private slot per tab. Never write these samples to the synced Library.
  PLAYBACK_CHECKPOINT: async ({ videoId, seconds }, { sender }) => {
    const tab = sender.tab?.id;
    if (tab == null || !/^[\w-]{11}$/.test(videoId)) return { seconds: null };
    const key = 'cm.playback.' + tab;
    const storage = chrome.storage.session;
    if (seconds === undefined) {
      const row = (await storage.get(key))[key];
      return { seconds: row?.videoId === videoId ? row.seconds : null };
    }
    if (seconds === null) await storage.remove(key);
    else if (Number.isFinite(seconds) && seconds >= 0) await storage.set({ [key]: { videoId, seconds } });
    return { ok: true };
  },

  FETCH_SPONSORBLOCK: async (msg) => {
    const settings = await loadSettings();
    if (!settings.sponsorBlockEnabled) {
      return { segments: [] };
    }
    const cached = sponsorCache.get(msg.videoId);
    if (!msg.forceRefresh && cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
      return { segments: cached.segments };
    }
    const segments = await fetchSponsorBlockSegments(msg.videoId, settings.usePrivacyPrefix);
    setBounded(sponsorCache, msg.videoId, { fetchedAt: Date.now(), segments }, SPONSOR_CACHE_MAX);
    return { segments };
  },

  OPEN_SIDEPANEL: async (_msg, { sender }) => {
    if (sender.tab?.windowId && chrome.sidePanel?.open) {
      await chrome.sidePanel.open({ windowId: sender.tab.windowId });
    }
    return { ok: true };
  },
} satisfies PartialHandlerRegistry;
