/** Content-script helpers: SponsorBlock lookup and opening the side panel. */

import { fetchSponsorBlockSegments } from '../../shared/sponsorblock';
import { loadSettings } from '../services/settings-store';
import { SPONSOR_CACHE_MAX, getSponsorCache, setBounded } from '../state';
import type { PartialHandlerRegistry } from '../router';

const sponsorCache = getSponsorCache();

export const youtubeHandlers = {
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
