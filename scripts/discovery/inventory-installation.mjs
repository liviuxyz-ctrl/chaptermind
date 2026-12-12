// CM-112 offline owner. Only accept snapshots from the two controlled test profiles.
import { createHash } from 'node:crypto';
import { preview } from './capture.mjs';

export const origin = 'https://restore.invalid';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function installationVault() {
  const pins = new Map();
  const replacements = new Map();

  function verify(profile, snapshot) {
    const bytes = JSON.stringify(snapshot);
    if (!bytes || pins.get(profile) !== digest(bytes)) throw new Error('Unverified installation');
    const verified = JSON.parse(bytes);
    if (verified.profile !== profile) throw new Error('Unverified installation');
    return verified;
  }

  return {
    // The test owner supplies trusted, freshly generated Chromium state. Keep only the journal.
    seal(profile, state, pending = null) {
      const databases = state.origins.find(o => o.origin === origin)?.indexedDB ?? [];
      const journals = databases.filter(db => db.name === 'cm-offline-cross-morning-v1');
      if (pins.has(profile) || journals.length !== 1) throw new Error('Missing or duplicate journal');
      const snapshot = structuredClone({
        profile,
        journal: journals[0],
        uncertain: pending ? {
          capture: pending.capture, operation: pending.operation, link: preview(pending.link),
        } : null,
      });
      pins.set(profile, digest(JSON.stringify(snapshot)));
      return snapshot;
    },
    restore(profile, snapshot, installation) {
      const { journal } = verify(profile, snapshot);
      if (!installation || pins.has(installation) || replacements.has(profile) ||
          [...replacements.values()].includes(installation)) throw new Error('Expected fresh installation');
      replacements.set(profile, installation);
      return { cookies: [], origins: [{ origin, localStorage: [], indexedDB: [journal] }] };
    },
    // Owner-only reconciliation. This path has no submit, retry or draft capability.
    reconcile(profile, snapshot, owner, replacement) {
      const { uncertain } = verify(profile, snapshot);
      if (!replacements.has(profile) || replacements.get(profile) !== replacement.scope.installation) {
        throw new Error('Wrong installation');
      }
      if (!uncertain) throw new Error('No pending capture');
      const { capture, operation, link } = uncertain;
      if (typeof operation !== 'string' || !operation) throw new Error('Quarantined');
      const receipt = owner.reconcile(replacement.scope, capture, link, operation);
      if (receipt.operation !== operation || receipt.capture !== capture) throw new Error('Quarantined');
      return receipt;
    },
  };
}
