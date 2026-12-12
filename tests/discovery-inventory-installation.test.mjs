import { describe, expect, it, vi } from 'vitest';
import { installationVault, origin } from '../scripts/discovery/inventory-installation.mjs';

const journal = { name: 'cm-offline-cross-morning-v1', stores: [{ name: 'timelines', records: [] }] };
const state = {
  cookies: [{ name: 'excluded' }],
  origins: [
    { origin: 'https://other.invalid', indexedDB: [journal] },
    { origin, localStorage: [{ name: 'excluded' }], indexedDB: [journal, { name: 'old-inbox' }] },
  ],
};
const pending = { capture: 'clip', operation: 'original', link: 'https://example.org/short-clip' };

describe('CM-112 AC8 isolated installation snapshots', () => {
  it('keeps only the trusted journal and exact pending identity, never an old grant or cursor store', () => {
    const vault = installationVault();
    const snapshot = vault.seal('a', state, { ...pending, destination: 'excluded' });
    expect(snapshot).toEqual({ profile: 'a', journal, uncertain: pending });
    const copy = vault.restore('a', snapshot, 'x');
    expect(copy).toEqual({ cookies: [], origins: [{ origin, localStorage: [], indexedDB: [journal] }] });
    copy.origins[0].indexedDB[0].stores.length = 0;
    expect(snapshot.journal).toEqual(journal);
    expect(() => vault.seal('a', state)).toThrow('duplicate');
  });

  it('refuses missing, crossed or changed journals and reused destinations', () => {
    const vault = installationVault();
    expect(() => vault.seal('a', { origins: [state.origins[0]] })).toThrow('Missing');
    const left = vault.seal('a', state, pending);
    const right = vault.seal('b', state);
    expect(() => vault.restore('a', right, 'x')).toThrow('Unverified');
    expect(() => vault.restore('a', { ...left, journal: null }, 'x')).toThrow('Unverified');
    expect(() => vault.restore('a', left, 'b')).toThrow('fresh');
    vault.restore('a', left, 'x');
    expect(() => vault.restore('b', right, 'x')).toThrow('fresh');
    expect(() => vault.restore('a', left, 'y')).toThrow('fresh');
  });

  it('requires owner reconciliation after re-enrollment and rejects mismatched operations', () => {
    const vault = installationVault();
    const left = vault.seal('a', state, pending);
    const replacement = { scope: { installation: 'x' } };
    const owner = { reconcile: vi.fn(() => ({ capture: 'clip', operation: 'other' })) };
    const check = () => vault.reconcile('a', left, owner, replacement);
    expect(check).toThrow('Wrong installation');
    vault.restore('a', left, 'x');
    left.uncertain.operation = 'changed';
    expect(check).toThrow('Unverified');
    expect(owner.reconcile).not.toHaveBeenCalled();
    left.uncertain.operation = pending.operation;
    expect(check).toThrow('Quarantined');
    expect(owner.reconcile).toHaveBeenCalledWith(replacement.scope, pending.capture, pending.link, pending.operation);
  });
});
