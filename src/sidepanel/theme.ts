/**
 * Light / dark theme. The stored preference ("system", "light" or "dark") lives in the panel's
 * localStorage so it can be applied synchronously before the first paint. "system" follows
 * prefers-color-scheme and updates live when the OS setting changes. The resolved theme is set
 * as data-theme on <html>; sidepanel.css holds one token block per theme.
 */
import { parseThemePreference, resolveTheme, type ThemePreference } from './ui-logic';

export const THEME_STORAGE_KEY = 'cm-theme';

let mql: MediaQueryList | null = null;

export function getThemePreference(): ThemePreference {
  try {
    return parseThemePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function applyTheme(pref: ThemePreference = getThemePreference()) {
  const systemLight = Boolean(mql?.matches ?? window.matchMedia?.('(prefers-color-scheme: light)').matches);
  const theme = resolveTheme(pref, systemLight);
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.themePref = pref;
  root.style.colorScheme = theme;
}

export function setThemePreference(pref: ThemePreference) {
  try {
    if (pref === 'system') localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // Storage blocked: the choice still applies for this panel session.
  }
  applyTheme(pref);
}

export function initTheme() {
  mql = window.matchMedia?.('(prefers-color-scheme: light)') ?? null;
  applyTheme();
  mql?.addEventListener?.('change', () => {
    if (getThemePreference() === 'system') applyTheme('system');
  });
}
