/** Optional host-permission checks and the "Grant access" banner (S-8). */
import { originPatternForUrl } from '../ui-logic';
import { settings } from '../store';
import { showBanner } from './banner';
import { openSearchIndexSettings } from './tab-nav';

/** S-8: the permission banner was dismissed for this panel session. */
let permBannerDismissed = false;

export async function requestConfiguredEndpointAccess() {
  const patterns = configuredEndpointPatterns().map((p) => p.pattern);
  if (patterns.length === 0) {
    openSearchIndexSettings();
    return;
  }
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: patterns });
  } catch {
    granted = false;
  }
  showBanner(
    granted ? 'Access granted. Try again.' : 'Access not granted. Sync and the search index on that server stay off.',
    granted ? 'success' : 'info'
  );
  void refreshPermissionBanner();
}

/**
 * Asks Chrome for access to a user-configured endpoint (S-8). Must run from a click
 * handler: chrome.permissions.request needs a user gesture, so it is called first,
 * before any other await. Returns false when the URL is invalid or access is denied.
 */
export async function ensureCustomHostPermission(baseUrl: string): Promise<boolean> {
  const pattern = originPatternForUrl(baseUrl);
  if (!pattern) return false;
  try {
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

/** Endpoints the user configured that need an optional host permission. */
function configuredEndpointPatterns(): Array<{ label: string; pattern: string }> {
  const out: Array<{ label: string; pattern: string }> = [];
  const rag = settings.ragEnabled ? settings.ragEndpointUrl?.trim() : '';
  if (rag) {
    const p = originPatternForUrl(rag);
    if (p) out.push({ label: 'Search index and cloud sync server', pattern: p });
  }
  const custom = settings.customBaseUrl?.trim();
  if (settings.apiProvider === 'custom' && custom) {
    const p = originPatternForUrl(custom);
    if (p && !out.some((o) => o.pattern === p)) out.push({ label: 'Local / Custom AI server', pattern: p });
  }
  return out;
}

/** S-8: show "Grant access" when a configured endpoint lost (or never had) host access. */
export async function refreshPermissionBanner() {
  const banner = document.getElementById('perm-banner');
  const text = document.getElementById('perm-banner-text');
  if (!banner || !text) return;
  if (permBannerDismissed) {
    banner.classList.add('hidden');
    return;
  }
  const missing: Array<{ label: string; pattern: string }> = [];
  for (const ep of configuredEndpointPatterns()) {
    try {
      if (!(await chrome.permissions.contains({ origins: [ep.pattern] }))) missing.push(ep);
    } catch {
      // Invalid pattern for this Chrome; nothing we can request.
    }
  }
  if (missing.length === 0) {
    banner.classList.add('hidden');
    banner.dataset.patterns = '';
    return;
  }
  const hosts = missing.map((m) => m.pattern.replace(/\/\*$/, '')).join(', ');
  text.textContent = `ChapterMind needs your permission to reach your ${missing
    .map((m) => m.label)
    .join(' and ')} (${hosts}).`;
  banner.dataset.patterns = missing.map((m) => m.pattern).join(' ');
  banner.classList.remove('hidden');
}

export function bindPermissionBannerEvents() {
  // S-8: permission banner for user-configured endpoints
  document.getElementById('perm-banner-grant-btn')?.addEventListener('click', async () => {
    const banner = document.getElementById('perm-banner');
    const patterns = (banner?.dataset.patterns ?? '').split(' ').filter(Boolean);
    if (patterns.length === 0) return;
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: patterns });
    } catch {
      granted = false;
    }
    if (granted) {
      showBanner('Access granted. Cloud Sync / custom AI server can be reached again.', 'success');
    } else {
      showBanner(
        'Access not granted. Sync and the search index on that server stay off until you click "Grant access".',
        'error'
      );
    }
    void refreshPermissionBanner();
  });
  document.getElementById('perm-banner-dismiss-btn')?.addEventListener('click', () => {
    permBannerDismissed = true;
    document.getElementById('perm-banner')?.classList.add('hidden');
  });
}
