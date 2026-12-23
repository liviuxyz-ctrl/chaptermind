import type { ExtensionSettings } from './types';
import {
  exportNonSensitiveSettings,
  exportSensitiveSettings,
  filterKnownSettings,
  SENSITIVE_SETTINGS_KEYS,
  type NonSensitiveSettings,
  type SensitiveSettings,
} from './settings-export';

/**
 * Review S-3 / S-7: secrets must never silently follow an endpoint to a new origin, and a settings
 * file must not be able to swap endpoints and keep (or plant) credentials in one step.
 * Pure functions only; the service worker wires them into SETTINGS_SAVE / SETTINGS_IMPORT / SETTINGS_EXPORT.
 */

/** Secrets that are sent to the RAG endpoint. */
export const RAG_SECRET_KEYS = ['ragApiKey', 'ragCfAccessClientId', 'ragCfAccessClientSecret'] as const;

/** Settings that decide where data and credentials are sent. */
export const ENDPOINT_KEYS = ['ragEndpointUrl', 'customBaseUrl', 'githubRepo'] as const;
export type EndpointKey = (typeof ENDPOINT_KEYS)[number];

export interface EndpointChange {
  key: EndpointKey;
  from: string;
  to: string;
}

/** `scheme://host[:port]` in lower case, or '' for blank / unparsable values. */
export function endpointOrigin(url: string | undefined | null): string {
  const raw = (url ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return `invalid:${raw.toLowerCase()}`;
  }
}

function endpointIdentity(key: EndpointKey, value: string | undefined | null): string {
  if (key === 'githubRepo') return (value ?? '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  return endpointOrigin(value);
}

/** Endpoints in `patch` whose origin (or, for githubRepo, owner/repo) differs from `current`. */
export function diffEndpoints(
  current: Pick<ExtensionSettings, EndpointKey>,
  patch: Partial<ExtensionSettings>
): EndpointChange[] {
  const changes: EndpointChange[] = [];
  for (const key of ENDPOINT_KEYS) {
    if (!(key in patch) || patch[key] === undefined) continue;
    const to = String(patch[key] ?? '');
    const from = String(current[key] ?? '');
    if (endpointIdentity(key, from) !== endpointIdentity(key, to)) changes.push({ key, from, to });
  }
  return changes;
}

export interface OriginSecretPolicyOptions {
  /**
   * The user explicitly confirmed that the secrets sent in this same save belong to the new
   * endpoint, even when they equal the stored ones. Default false.
   */
  secretsConfirmedForNewOrigin?: boolean;
}

export interface OriginSecretPolicyResult {
  patch: Partial<ExtensionSettings>;
  /** Secret keys that were cleared because their endpoint origin changed. */
  clearedSecrets: string[];
}

/** A secret counts as "supplied for the new origin" when the save carries a new non-empty value. */
function suppliesNewSecret(
  patchValue: string | undefined,
  currentValue: string | undefined,
  confirmed: boolean
): boolean {
  if (patchValue === undefined) return false;
  const next = patchValue.trim();
  if (!next) return false;
  return confirmed || next !== (currentValue ?? '').trim();
}

/**
 * On a settings save: when the RAG URL or the custom AI base URL moves to another origin, clear the
 * secrets bound to the old origin unless the same save supplies new ones (or explicitly confirms them).
 * The form re-sends unchanged secrets on every save, so "same value as stored" is treated as not supplied.
 */
export function applyOriginSecretPolicy(
  current: ExtensionSettings,
  patch: Partial<ExtensionSettings>,
  options: OriginSecretPolicyOptions = {}
): OriginSecretPolicyResult {
  const confirmed = Boolean(options.secretsConfirmedForNewOrigin);
  const out: Partial<ExtensionSettings> = { ...patch };
  const cleared: string[] = [];

  if ('ragEndpointUrl' in patch && patch.ragEndpointUrl !== undefined) {
    if (endpointOrigin(patch.ragEndpointUrl) !== endpointOrigin(current.ragEndpointUrl)) {
      for (const key of RAG_SECRET_KEYS) {
        if (suppliesNewSecret(patch[key], current[key], confirmed)) continue;
        if ((current[key] ?? '').trim() || (patch[key] ?? '').trim()) cleared.push(key);
        out[key] = '';
      }
    }
  }

  if ('customBaseUrl' in patch && patch.customBaseUrl !== undefined) {
    if (endpointOrigin(patch.customBaseUrl) !== endpointOrigin(current.customBaseUrl)) {
      const provider = patch.apiProvider ?? current.apiProvider;
      const storedCustomKey =
        current.providerKeys?.custom ?? (current.apiProvider === 'custom' ? current.apiKey : '');
      const suppliedCustomKey =
        patch.providerKeys?.custom ?? (provider === 'custom' ? patch.apiKey : undefined);
      if (!suppliesNewSecret(suppliedCustomKey, storedCustomKey, confirmed)) {
        if ((storedCustomKey ?? '').trim() || (suppliedCustomKey ?? '').trim()) cleared.push('providerKeys.custom');
        out.providerKeys = { ...(patch.providerKeys ?? {}), custom: '' };
        if (provider === 'custom') out.apiKey = '';
      }
    }
  }

  // The GitHub token is bound to the repository (owner/repo) it was entered for.
  if ('githubRepo' in patch && patch.githubRepo !== undefined) {
    if (endpointIdentity('githubRepo', patch.githubRepo) !== endpointIdentity('githubRepo', current.githubRepo)) {
      if (!suppliesNewSecret(patch.githubToken, current.githubToken, confirmed)) {
        if ((current.githubToken ?? '').trim() || (patch.githubToken ?? '').trim()) cleared.push('githubToken');
        out.githubToken = '';
      }
    }
  }

  return { patch: out, clearedSecrets: cleared };
}

export interface SettingsImportOptions {
  /** Keep secrets found in the file. Default false. Honoured only when no endpoint in the file changes. */
  allowSecrets?: boolean;
  /** Apply endpoint changes found in the file (after the user saw them). Default false. */
  confirmEndpointChanges?: boolean;
}

export interface SettingsImportPlan {
  /** What to pass to the normal settings save. */
  patch: Partial<ExtensionSettings>;
  /** Setting keys that will be applied. */
  applied: string[];
  /** Secret keys present in the file that were not imported. */
  droppedSecrets: string[];
  /** Endpoint changes present in the file (applied only when confirmEndpointChanges). */
  endpointChanges: EndpointChange[];
  /** Endpoint keys present in the file that were not imported. */
  droppedEndpoints: EndpointKey[];
  /** True when the file changes an endpoint and the import did not confirm it. */
  needsEndpointConfirmation: boolean;
}

/**
 * Settings import (S-3): unknown keys are dropped; secrets are kept only with `allowSecrets` AND no
 * endpoint change in the file; endpoint changes are applied only with `confirmEndpointChanges`.
 */
export function planSettingsImport(
  current: ExtensionSettings,
  imported: unknown,
  options: SettingsImportOptions = {}
): SettingsImportPlan {
  const filtered = filterKnownSettings(imported);
  const endpointChanges = diffEndpoints(current, filtered);
  const patch: Partial<ExtensionSettings> = { ...filtered };
  const droppedSecrets: string[] = [];
  const droppedEndpoints: EndpointKey[] = [];

  const keepSecrets = Boolean(options.allowSecrets) && endpointChanges.length === 0;
  if (!keepSecrets) {
    for (const key of SENSITIVE_SETTINGS_KEYS) {
      if (key in patch) {
        droppedSecrets.push(key);
        delete patch[key];
      }
    }
  }

  if (!keepSecrets && Array.isArray(patch.aiRouting?.customNodes)) {
    patch.aiRouting = { ...patch.aiRouting, customNodes: patch.aiRouting.customNodes.map(({ apiKey, ...node }) => {
      if (apiKey) droppedSecrets.push('aiRouting.customNodes.apiKey');
      return node;
    }) };
  }
  const needsEndpointConfirmation = endpointChanges.length > 0 && !options.confirmEndpointChanges;
  if (needsEndpointConfirmation) {
    for (const change of endpointChanges) {
      droppedEndpoints.push(change.key);
      delete patch[change.key];
    }
  }

  return {
    patch,
    applied: Object.keys(patch),
    droppedSecrets,
    endpointChanges,
    droppedEndpoints,
    needsEndpointConfirmation,
  };
}

export type SettingsExportPayload = NonSensitiveSettings | (NonSensitiveSettings & SensitiveSettings);

/** Settings export (S-7): secrets only with an explicit opt-in. */
export function buildSettingsExport(
  settings: ExtensionSettings,
  options: { includeSecrets?: boolean } = {}
): SettingsExportPayload {
  const safe = exportNonSensitiveSettings(settings);
  return options.includeSecrets ? { ...safe, ...exportSensitiveSettings(settings), aiRouting: settings.aiRouting } : safe;
}
