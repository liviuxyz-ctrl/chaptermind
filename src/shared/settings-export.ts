import { DEFAULT_SETTINGS, type ExtensionSettings } from './types';

export const SENSITIVE_SETTINGS_KEYS = [
  'apiKey',
  'providerKeys',
  'githubToken',
  'ragApiKey',
  'ragCfAccessClientId',
  'ragCfAccessClientSecret',
] as const;
export type SensitiveSettingsKey = (typeof SENSITIVE_SETTINGS_KEYS)[number];
export type NonSensitiveSettings = Omit<ExtensionSettings, SensitiveSettingsKey | 'webTabsEnabled'>;
export type SensitiveSettings = Pick<ExtensionSettings, SensitiveSettingsKey>;

const SENSITIVE_KEY_SET = new Set<string>(SENSITIVE_SETTINGS_KEYS);
// A local site-access decision cannot be transferred in a backup.
const KNOWN_SETTINGS_KEYS = new Set<string>(Object.keys(DEFAULT_SETTINGS).filter(k => k !== 'webTabsEnabled'));

/** Return a copy of settings with all sensitive credentials stripped. */
export function exportNonSensitiveSettings(settings: ExtensionSettings): NonSensitiveSettings {
  const result: Record<string, unknown> = {};
  for (const key of KNOWN_SETTINGS_KEYS) {
    if (!SENSITIVE_KEY_SET.has(key)) {
      result[key] = settings[key as keyof ExtensionSettings];
    }
  }
  const nodes = settings.aiRouting?.customNodes;
  if (nodes) {
    result.aiRouting = { ...settings.aiRouting, customNodes: nodes.map(({ apiKey: _key, ...node }) => node) };
  }
  return result as NonSensitiveSettings;
}

/** Return only sensitive credentials (API key and GitHub token) for separate backup. */
export function exportSensitiveSettings(settings: ExtensionSettings): SensitiveSettings {
  return {
    apiKey: settings.apiKey ?? '',
    providerKeys: { ...(settings.providerKeys ?? {}) },
    githubToken: settings.githubToken ?? '',
    ragApiKey: settings.ragApiKey ?? '',
    ragCfAccessClientId: settings.ragCfAccessClientId ?? '',
    ragCfAccessClientSecret: settings.ragCfAccessClientSecret ?? '',
  };
}

/** Keep only recognized ExtensionSettings keys of a parsed settings object ({} for non-objects). */
export function filterKnownSettings(parsed: unknown): Partial<ExtensionSettings> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (KNOWN_SETTINGS_KEYS.has(key) && value !== undefined) {
      filtered[key] = value;
    }
  }
  const patch = filtered as Partial<ExtensionSettings>;
  // An old export does not identify which of the two skip controls was used.
  if (typeof patch.autoSkipAiSegments !== 'boolean') {
    delete patch.autoSkipAiSegments;
    if (patch.categoryRules?.filler === 'skip') patch.categoryRules = { ...patch.categoryRules, filler: 'show' };
  }
  return patch;
}

/** Parse an imported settings JSON string, keeping only recognized ExtensionSettings keys. */
export function parseImportedSettingsJson(rawJson: string): Partial<ExtensionSettings> {
  const parsed: unknown = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object of ChapterMind settings.');
  }
  const filtered = filterKnownSettings(parsed);
  if (Object.keys(filtered).length === 0) {
    throw new Error('No recognized ChapterMind settings keys found in JSON.');
  }
  return filtered;
}
