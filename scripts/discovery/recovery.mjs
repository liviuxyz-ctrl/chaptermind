/** CM-112 local drill only. No path to an existing collector, network or user profile. */
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCollector } from './collector.mjs';
import { createFixture } from './fixture.mjs';

const frozenAt = '2026-12-12T07:15:00.000Z';
const clock = () => Date.parse(frozenAt);
const oldGrant = { installationId: 'demo', grantId: 'demo-read' };
const readRequest = { feedId: 'lab', bootstrap: true, limit: 50 };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => sha(JSON.stringify(value));
const privateFile = { flag: 'wx', mode: 0o600 };

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

export const supportsPrivateRestore = typeof process.getuid === 'function';

function privateRoot(directory) {
  check(supportsPrivateRestore, 'Restore requires POSIX ownership checks');
  const root = realpathSync(directory);
  const info = lstatSync(directory);
  check(root.startsWith(realpathSync(tmpdir()) + sep) && info.isDirectory() &&
    info.uid === process.getuid() && !(info.mode & 0o077), 'Expected a private temporary directory');
  return root;
}

function readArtifact(root, name) {
  const file = join(root, name);
  try {
    const stat = lstatSync(file);
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, 'Invalid artifact');
    return readFileSync(file);
  } catch {
    throw new Error('Missing or inaccessible snapshot artifact');
  }
}

// Inventory the closed fixture in primary-key order, including state that a page alone cannot prove.
function inventory(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      db.prepare('PRAGMA foreign_key_check').all().length === 0, 'Invalid database integrity');
    const order = {
      feed_state: 'feedId', feed_event: 'feedId,generation,seq', feed_payload: 'feedId,itemId,revision',
      feed_current: 'feedId,generation,itemId', read_grant: 'installationId,feedId,grantId',
      last_gap: 'feedId', usage_day: 'day',
    };
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    check(digest(tables.map(t => t.name)) === digest(Object.keys(order).sort()), 'Unexpected database inventory');
    const rows = {};
    const partitions = {};
    for (const [table, key] of Object.entries(order)) {
      const records = db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all();
      rows[table] = records;
      partitions[table] = { count: records.length, sha256: digest(records) };
    }
    const [state] = rows.feed_state;
    const [grant] = rows.read_grant;
    check(rows.read_grant.length === 1 && grant.installationId === oldGrant.installationId &&
      grant.grantId === oldGrant.grantId && grant.feedId === 'lab' && grant.scope === 'feed.read' &&
      grant.revokedAt === null && grant.grantVersion === 1, 'Unexpected grant inventory');
    check(rows.feed_state.length === 1 && state.feedId === 'lab' && state.generation === 7 && state.floor === 1 &&
      state.lastSeq === 4 && state.checkpointVersion === 5 && rows.feed_event.length === state.lastSeq &&
      rows.feed_current.length === 2 && rows.feed_payload.length === 3, 'Incomplete discovery inventory');
    const pointers = new Map();
    for (const event of rows.feed_event) pointers.set(event.itemId, event);
    for (const pointer of rows.feed_current) {
      const event = pointers.get(pointer.itemId);
      check(event?.seq === pointer.seq && event.revision === pointer.revision &&
        pointer.generation === state.generation && pointer.feedId === state.feedId, 'Current revision mismatch');
    }
    return {
      generation: state.generation, checkpoint: state.checkpointVersion,
      floor: state.floor, lastSeq: state.lastSeq, partitions,
    };
  } finally { db.close(); }
}

function expectedPage() {
  const fixture = createFixture();
  try { return fixture.page(readRequest); } finally { fixture.close(); }
}

function describe(bytes, records) {
  return {
    schema: 'discovery-snapshot.v1', snapshotId: 'lab-g7-c5', parent: null,
    authority: 'offline-lab', epoch: 1, destination: 'private-local-rehearsal',
    startedAt: frozenAt, finishedAt: frozenAt, retainUntil: '2026-12-19T07:15:00.000Z',
    records, pageSha256: digest(expectedPage()), bytes: bytes.length, sha256: sha(bytes),
    objects: 0, deletions: 0,
    excluded: ['Library', 'Space edits', 'attachments', 'search index', 'device cursors', 'credentials', 'billing'],
  };
}

/** Return the independently held manifest digest to the caller. Never recover trust from the backup. */
export function snapshotFixture(directory) {
  const root = privateRoot(directory);
  check(!readdirSync(root).length, 'Expected empty recovery directory');
  const source = join(root, 'source.sqlite');
  const fixture = createFixture(source);
  try {
    check(digest(fixture.page(readRequest)) === digest(expectedPage()), 'Unexpected fixture revisions');
  } finally { fixture.close(); }

  // This process owns the only connection. Closing it freezes the complete SQLite file.
  const bytes = readArtifact(root, 'source.sqlite');
  const manifest = JSON.stringify(describe(bytes, inventory(source)));
  writeFileSync(join(root, 'snapshot.sqlite'), bytes, privateFile);
  writeFileSync(join(root, 'manifest.json'), manifest, privateFile);

  // The retained snapshot predates both decisions. Neither can be inferred from its active flags.
  const owner = openCollector(source, { now: clock });
  try {
    owner.pause();
    owner.revoke(oldGrant);
  } finally { owner.close(); }
  return sha(manifest);
}

function expectBlocked(action, reason) {
  try { action(); } catch (error) {
    if (error.reason === reason) return;
  }
  throw new Error('Restore fence failed');
}

function replay(path, manifest) {
  const reader = openCollector(path, { now: clock });
  const fresh = { installationId: 'rehearsal', grantId: 'fresh-read' };
  try {
    // Conservatively invalidate all old grants before any consumer read, even without a revocation log.
    reader.pause();
    reader.revoke(oldGrant);
    expectBlocked(() => reader.page(oldGrant, readRequest), 'invalid_session');
    expectBlocked(() => reader.grant(oldGrant, clock() + 60000), 'grant_exists');
    expectBlocked(() => reader.beginPoll(), 'paused');
    reader.grant(fresh, clock() + 60000);
    const first = reader.page(fresh, { ...readRequest, limit: 2 });
    const second = reader.page(fresh, {
      feedId: 'lab', generation: first.generation, after: first.next, through: first.highWater, limit: 2,
    });
    const items = [...first.items, ...second.items];
    check(first.hasMore && !second.hasMore && second.next === manifest.records.lastSeq &&
      digest({ ...first, items, next: second.next, hasMore: false }) === manifest.pageSha256,
      'Replay differs from frozen fixture');
    reader.revoke(fresh);
    expectBlocked(() => reader.page(fresh, readRequest), 'invalid_session');
    return { pages: 2, transitions: items.length, cursor: second.next, pageSha256: manifest.pageSha256 };
  } finally { reader.close(); }
}

/** Only accepts the synthetic snapshot produced above. Publish nothing outside the private drill. */
export function restoreFixture(directory, trustedDigest) {
  const root = privateRoot(directory);
  const raw = readArtifact(root, 'manifest.json');
  check(sha(raw) === trustedDigest, 'Manifest digest mismatch');
  const manifest = JSON.parse(raw);
  const bytes = readArtifact(root, 'snapshot.sqlite');
  check(bytes.length === manifest.bytes && sha(bytes) === manifest.sha256, 'Snapshot digest mismatch');
  const target = join(root, 'restored');
  check(!readdirSync(root).includes('restored'), 'Restore destination already exists');
  const stage = mkdtempSync(join(root, '.verify-'));
  try {
    const restored = join(stage, 'discovery.sqlite');
    writeFileSync(restored, bytes, privateFile);
    const records = inventory(restored);
    check(digest(describe(bytes, records)) === trustedDigest, 'Manifest lineage or inventory mismatch');
    const replayed = replay(restored, manifest);
    const evidence = {
      scope: 'same-host synthetic discovery only', snapshotId: manifest.snapshotId,
      manifestSha256: trustedDigest, snapshotSha256: manifest.sha256, bytes: bytes.length,
      generation: records.generation, checkpoint: records.checkpoint,
      payloads: records.partitions.feed_payload.count, current: records.partitions.feed_current.count,
      replay: replayed, paused: true, oldGrantRejected: true, excluded: manifest.excluded,
    };
    writeFileSync(join(stage, 'receipt.json'), JSON.stringify(evidence), privateFile);
    renameSync(stage, target);
    return evidence;
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

export function runRecoveryDrill(directory) {
  return restoreFixture(directory, snapshotFixture(directory));
}
