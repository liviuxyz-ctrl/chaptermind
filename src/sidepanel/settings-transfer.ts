/**
 * Panel side of Settings import / export (S-3, S-7). Pure; tested in
 * tests/settings-transfer.test.ts.
 *
 * The policy itself (which keys an import may apply, when secrets are dropped, when stored
 * secrets are cleared because an endpoint moved) lives in shared/settings-security.ts, which
 * the service worker also uses. This module only prepares what the confirm dialog shows and
 * the patch the panel sends, so the dialog and the background never disagree.
 */

import type { ExtensionSettings } from '../shared/types';
import { SENSITIVE_SETTINGS_KEYS, type SensitiveSettingsKey } from '../shared/settings-export';
import {
  applyOriginSecretPolicy,
  buildSettingsExport as buildSharedSettingsExport,
  diffEndpoints,
  planSettingsImport,
} from '../shared/settings-security';

/** Settings that decide where data or stored secrets are sent, as the dialog names them. */
export const ENDPOINT_SETTING_LABELS = {
  ragEndpointUrl: 'Cloudflare Sync & RAG server',
  customBaseUrl: 'Local / Custom AI server',
  githubRepo: 'GitHub repository',
  apiProvider: 'AI provider',
} as const;
type EndpointLabelKey = keyof typeof ENDPOINT_SETTING_LABELS;

const SECRET_LABELS: Record<string, string> = {
  ragApiKey: 'RAG API key',
  ragCfAccessClientId: 'Cloudflare Access client ID',
  ragCfAccessClientSecret: 'Cloudflare Access secret',
  'providerKeys.custom': 'Local / Custom AI key',
};

export interface SettingsImportPreview {
  /** One line per endpoint-type key in the file: "Label: value (was …)" or "(unchanged)". */
  endpointLines: string[];
  /** True when the file moves the RAG server, custom AI server or GitHub repo. */
  endpointChanged: boolean;
  /** Secret keys the file carries with a non-empty value. */
  secretKeys: SensitiveSettingsKey[];
  /** Secrets can only be applied when no endpoint changes (shared policy). */
  secretsAllowed: boolean;
  /** Number of keys applied when secrets are not applied. */
  applyCount: number;
  /** Stored secrets that would be cleared because their server changes (without secrets). */
  clearedSecrets: string[];
}

function hasSecretValue(v: unknown): boolean {
  if (typeof v === 'string') return v.trim().length > 0;
  if (v && typeof v === 'object') {
    return Object.values(v as Record<string, unknown>).some(
      (x) => typeof x === 'string' && x.trim().length > 0
    );
  }
  return false;
}

/** The patch the panel saves for a confirmed import (endpoint changes were shown). */
export function settingsImportPatch(
  current: ExtensionSettings,
  imported: Partial<ExtensionSettings>,
  opts: { applySecrets: boolean }
): Partial<ExtensionSettings> {
  return planSettingsImport(current, imported, {
    allowSecrets: opts.applySecrets,
    confirmEndpointChanges: true,
  }).patch;
}

export function describeSettingsImport(
  current: ExtensionSettings,
  imported: Partial<ExtensionSettings>
): SettingsImportPreview {
  const changes = diffEndpoints(current, imported);
  const changedKeys = new Set<string>(changes.map((c) => c.key));
  const endpointLines: string[] = [];
  for (const key of Object.keys(ENDPOINT_SETTING_LABELS) as EndpointLabelKey[]) {
    if (!(key in imported) || imported[key] === undefined) continue;
    const to = String(imported[key] ?? '').trim();
    const from = String(current[key] ?? '').trim();
    const changed = key === 'apiProvider' ? to !== from : changedKeys.has(key);
    const label = ENDPOINT_SETTING_LABELS[key];
    endpointLines.push(
      changed
        ? `${label}: ${to || '(empty)'} (now ${from || 'not set'})`
        : `${label}: ${to || '(empty)'} (unchanged)`
    );
  }
  const secretKeys = SENSITIVE_SETTINGS_KEYS.filter(
    (k) => k in imported && hasSecretValue(imported[k])
  );
  const patch = settingsImportPatch(current, imported, { applySecrets: false });
  const cleared = applyOriginSecretPolicy(current, patch).clearedSecrets;
  return {
    endpointLines,
    endpointChanged: changes.length > 0,
    secretKeys,
    secretsAllowed: changes.length === 0,
    applyCount: Object.keys(patch).length,
    clearedSecrets: cleared.map((k) => SECRET_LABELS[k] ?? k),
  };
}

/** Settings export payload: secrets only when explicitly requested (S-7). */
export function buildSettingsExport(
  settings: ExtensionSettings,
  opts: { includeSecrets: boolean }
): Record<string, unknown> {
  return buildSharedSettingsExport(settings, opts) as Record<string, unknown>;
}
