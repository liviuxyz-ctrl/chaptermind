import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openCollector } from '../scripts/discovery/collector.mjs';
import { supportsPrivateRestore, restoreFixture, runRecoveryDrill, snapshotFixture } from '../scripts/discovery/recovery.mjs';

const roots = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'cm112-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = (root, name) => readFileSync(join(root, name));
const json = (root, name) => JSON.parse(read(root, name));

function updateManifest(root, patch) {
  const raw = JSON.stringify({ ...json(root, 'manifest.json'), ...patch });
  writeFileSync(join(root, 'manifest.json'), raw);
  return sha(raw);
}

function expectQuarantine(root, digest, failure) {
  expect(() => restoreFixture(root, digest)).toThrow(failure);
  expect(readdirSync(root).filter(name => name === 'restored' || name.startsWith('.verify-'))).toEqual([]);
}

describe.skipIf(!supportsPrivateRestore)('CM-112 same-host discovery recovery', () => {
  it('replays the exact A → B → A sequence and lecture, with no active grants or dispatch on reopen', () => {
    const root = temporary();
    const evidence = runRecoveryDrill(root);
    expect(evidence).toMatchObject({
      generation: 7, checkpoint: 5, payloads: 3, current: 2, paused: true, oldGrantRejected: true,
      replay: { pages: 2, transitions: 4, cursor: 4 },
      manifestSha256: sha(read(root, 'manifest.json')), snapshotSha256: sha(read(root, 'snapshot.sqlite')),
    });
    expect(JSON.stringify(evidence)).not.toContain(root);
    expect(json(root, 'restored/receipt.json')).toEqual(evidence);
    expect(runRecoveryDrill(temporary())).toEqual(evidence);
    for (const name of ['restored', 'restored/discovery.sqlite', 'restored/receipt.json', 'snapshot.sqlite', 'manifest.json']) {
      expect(statSync(join(root, name)).mode & 0o077).toBe(0);
    }
    const now = Date.parse('2026-12-12T07:16:00.000Z');
    const collector = openCollector(join(root, 'restored/discovery.sqlite'), { now: () => now });
    try {
      const session = { installationId: 'demo', grantId: 'demo-read' };
      const request = { feedId: 'lab', bootstrap: true };
      expect(collector.state().paused).toBe(1);
      expect(() => collector.beginPoll()).toThrow('paused');
      expect(() => collector.page(session, request)).toThrow('invalid_session');
      expect(() => collector.grant(session, now + 60000)).toThrow('grant_exists');
      const reader = { installationId: 'independent', grantId: 'r' };
      collector.grant(reader, now + 60000);
      const page = collector.page(reader, request);
      expect(sha(JSON.stringify(page))).toBe(evidence.replay.pageSha256);
      const [a, b, reverted, lecture] = page.items;
      expect(a.revision).toBe(reverted.revision);
      expect(a.revision).not.toBe(b.revision);
      expect(lecture.itemId).not.toBe(a.itemId);
      collector.revoke(reader);
    } finally { collector.close(); }
  });

  it.each(['snapshot.sqlite', 'manifest.json'])('blocks missing %s without recreating it', name => {
    const root = temporary();
    const trusted = snapshotFixture(root);
    unlinkSync(join(root, name));
    expectQuarantine(root, trusted, 'Missing or inaccessible');
    expect(readdirSync(root)).not.toContain(name);
  });

  it.each(['truncated', 'same-size corruption'])('blocks %s before opening SQLite', fault => {
    const root = temporary();
    const trusted = snapshotFixture(root);
    const bytes = read(root, 'snapshot.sqlite');
    bytes[100] ^= 1;
    writeFileSync(join(root, 'snapshot.sqlite'), fault === 'truncated' ? bytes.subarray(0, 100) : bytes);
    expectQuarantine(root, trusted, 'Snapshot digest mismatch');
  });

  it('requires an independent digest and checks the declared parent even with recomputed hashes', () => {
    const root = temporary();
    const trusted = snapshotFixture(root);
    const altered = updateManifest(root, { parent: 'different' });
    expectQuarantine(root, trusted, 'Manifest digest mismatch');
    expectQuarantine(root, altered, 'Manifest lineage or inventory mismatch');
  });

  it.each([
    ['DELETE FROM feed_event WHERE seq=2', 'Incomplete discovery inventory'],
    ['UPDATE feed_current SET seq=1 WHERE seq=3', 'Current revision mismatch'],
    ['UPDATE feed_payload SET json=replace(json,\'short clip\',\'short fake\')', 'Manifest lineage or inventory mismatch'],
    ["UPDATE read_grant SET grantId='unrelated'", 'Unexpected grant inventory'],
  ])('blocks semantic divergence despite a new file checksum (%#)', (sql, failure) => {
    const root = temporary();
    snapshotFixture(root);
    const path = join(root, 'snapshot.sqlite');
    const db = new DatabaseSync(path);
    try { db.exec(sql); } finally { db.close(); }
    const bytes = readFileSync(path);
    const digest = updateManifest(root, { sha256: sha(bytes), bytes: bytes.length });
    expectQuarantine(root, digest, failure);
  });

  it('never overwrites a previously verified destination or unrelated files', () => {
    const root = temporary();
    const evidence = runRecoveryDrill(root);
    const prior = read(root, 'restored/discovery.sqlite');
    expect(() => runRecoveryDrill(root)).toThrow('Expected empty');
    expect(() => restoreFixture(root, evidence.manifestSha256)).toThrow('already exists');
    expect(read(root, 'restored/discovery.sqlite').equals(prior)).toBe(true);
  });
});
