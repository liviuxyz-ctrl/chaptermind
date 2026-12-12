/** CM-112 Library drill. Two fictional records, a fake clock and no I/O. */
import { createHash } from 'node:crypto';
import { types } from 'node:util';

const ids = ['cmPilot0001', 'cmPilot0002'];
const utc = ms => new Date(ms).toISOString();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => sha(JSON.stringify(value));
const positive = n => Number.isSafeInteger(n) && n > 0;
const frame = () => new TextEncoder().encode('fictional frame for the short clip');

function check(ok, reason = 'Invalid inventory') {
  if (!ok) throw new Error(reason);
}

// Reject unknown fields before serializing anything. Never interpolate input into diagnostics.
const dataField = (value, key) => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value');

function fields(value, keys) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length && keys.every(k => dataField(value, k)), 'Unexpected fields');
}

// Only dense, ordinary arrays with data slots. Never invoke a supplied iterator or index getter.
function list(value) {
  check(!types.isProxy(value) && Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    value.length <= ids.length && Reflect.ownKeys(value).length === value.length + 1, 'Unexpected fields');
  for (let i = 0; i < value.length; i++) check(dataField(value, i), 'Unexpected fields');
}

function sourceFields(source) {
  fields(source, ['profile', 'watermark', 'rows']);
  list(source.rows);
}

export function inventoryFixture() {
  const bytes = frame();
  return {
    watermark: 7, profile: { language: 'en' },
    rows: [
      { id: ids[0], revision: 3, updated: 100, deleted: false, title: 'Short clip A',
        attachment: { id: 'frame-1', parent: ids[0], length: bytes.length, sha256: sha(bytes), bytes } },
      { id: ids[1], revision: 1, updated: 100, deleted: true, title: 'Full lecture', attachment: null },
    ],
  };
}

function profile(value) {
  check(value, 'Missing profile');
  fields(value, ['language']);
  check(['en', 'ro'].includes(value.language), 'Unsupported profile');
  return { language: value.language };
}

function entry(row) {
  fields(row, ['id', 'revision', 'updated', 'deleted', 'title', 'attachment']);
  const { id, revision, updated, deleted, title, attachment } = row;
  check(ids.includes(id) && positive(revision) && positive(updated) && typeof deleted === 'boolean' &&
    (id === ids[0] ? ['Short clip A', 'Short clip B'].includes(title) : title === 'Full lecture'));
  const metadata = { id, revision, updated, deleted, title };
  if (id === ids[1]) {
    check(attachment === null, 'Unexpected attachment');
    return { metadata, readable: true, row: { ...metadata, attachment: null } };
  }
  if (!attachment) return { metadata, readable: false };
  fields(attachment, ['id', 'parent', 'length', 'sha256', 'bytes']);
  const { parent, length, sha256, bytes } = attachment;
  const object = { id: attachment.id, parent, length, sha256 };
  const expected = frame();
  if (bytes != null) {
    check(types.isUint8Array(bytes) && Object.getPrototypeOf(bytes) === Uint8Array.prototype &&
      !Object.hasOwn(bytes, 'length') && bytes.length <= expected.length &&
      Reflect.ownKeys(bytes).length === bytes.length, 'Unexpected fields');
  }
  const readable = attachment.id === 'frame-1' && parent === id && length === expected.length &&
    sha256 === sha(expected) && bytes instanceof Uint8Array && bytes.length === length && sha(bytes) === sha256;
  return { metadata: { ...metadata, attachment: object }, readable,
    row: readable ? { ...metadata, attachment: { ...object, bytes: Uint8Array.from(bytes) } } : undefined };
}

function index(source) {
  sourceFields(source);
  check(positive(source.watermark));
  const items = new Map();
  for (const row of source.rows) {
    const item = entry(row);
    check(!items.has(row.id), 'Duplicate record');
    items.set(row.id, item);
  }
  return { items, language: profile(source.profile).language };
}

/** A directional report never synthesizes a merged index or assumes timestamp order. */
export function compareInventories(left, right) {
  const a = index(left), b = index(right);
  const report = { onlyLeft: [], onlyRight: [], conflicting: [], inaccessible: [],
    profileChanged: a.language !== b.language, watermarkChanged: left.watermark !== right.watermark };
  for (const id of ids) {
    const l = a.items.get(id), r = b.items.get(id);
    if (l && !r) report.onlyLeft.push(id);
    if (r && !l) report.onlyRight.push(id);
    if (l && !l.readable) report.inaccessible.push({ id, side: 'left' });
    if (r && !r.readable) report.inaccessible.push({ id, side: 'right' });
    // A missing frame must not hide a simultaneous edit to its parent record.
    if (l && r && digest({ ...l.metadata, attachment: undefined }) !== digest({ ...r.metadata, attachment: undefined })) {
      report.conflicting.push(id);
    }
  }
  return report;
}

// Exactly one row per page. The pilot has an independent two-ID expectation,
// so two equally truncated exports still cannot pass.
export function pageReader(source) {
  sourceFields(source);
  return (_pass, offset) => {
    sourceFields(source);
    return { offset, count: source.rows.length, watermark: source.watermark,
      profile: source.profile, row: source.rows[offset] };
  };
}

function scan(read, pass) {
  const rows = [];
  let header;
  for (let offset = 0; offset < ids.length; offset++) {
    let page;
    try { page = read(pass, offset); } catch { throw new Error('Page unavailable'); }
    check(page, 'Missing page');
    fields(page, ['offset', 'count', 'watermark', 'profile', 'row']);
    check(page.count === ids.length && page.offset === offset && page.row,
      'Empty, missing or unordered records');
    check(positive(page.watermark));
    const current = { watermark: page.watermark, profile: profile(page.profile) };
    if (header) check(digest(header) === digest(current), 'Unstable export');
    header = current;
    const item = entry(page.row);
    check(item.metadata.id === ids[offset], 'Empty, missing or unordered records');
    check(item.readable, 'Missing or corrupt attachment');
    rows.push(item.row);
  }
  return { ...header, rows };
}

function describeBatch(batch) {
  fields(batch, ['exportId', 'index', 'profile', 'row']);
  const { exportId, index, row } = batch;
  const item = entry(row);
  check(item.readable, 'Missing or corrupt attachment');
  check(Number.isSafeInteger(index) && ids[index] === row.id, 'Invalid batch index');
  check(index === 0 || batch.profile === null, 'Unexpected profile');
  const content = { exportId, index, profile: index === 0 ? profile(batch.profile) : null, row: item.metadata };
  return { exportId, index, id: row.id, bytes: Buffer.byteLength(JSON.stringify(content)), digest: digest(content) };
}

function manifestFor(exportId, parent, start, finish, source, batches) {
  const deleted = source.rows.filter(r => r.deleted).length;
  const { id, parent: owner, length, sha256 } = source.rows[0].attachment;
  return {
    schema: 'inventory.v1', exportId, parent, authority: 'fixture-owner', epoch: 1,
    destination: 'fixture-vault', start: utc(start), finish: utc(finish), retainUntil: utc(finish + 86400000),
    consistency: 'two matching reads', watermark: source.watermark,
    included: ['library.v1', 'profile.v1', 'frames.v1'],
    excluded: ['discovery', 'space-changes', 'grants', 'reservations', 'private-edits', 'search-index'],
    library: { active: source.rows.length - deleted, deleted }, objects: 1,
    profile: { count: 1, bytes: Buffer.byteLength(JSON.stringify(source.profile)), digest: digest(source.profile) },
    attachments: [{ id, parent: owner, length, sha256 }], batches: batches.map(describeBatch),
  };
}

/** Simulated independent destination. State survives retries only within this instance. */
export function inventoryVault(destination, now) {
  const exports = new Map();
  let head = null;
  function verifyDestination() {
    let target;
    try { target = destination(); } catch { throw new Error('Destination unavailable'); }
    fields(target, ['id', 'visibility']);
    check(target.id === 'fixture-vault' && target.visibility === 'private', 'Destination not approved');
  }
  function lookup(id) {
    verifyDestination();
    const record = exports.get(id);
    check(record, 'Unknown export');
    check(now() < Date.parse(record.manifest.retainUntil), 'Expired export');
    return record;
  }
  function begin(exportId, read) {
    verifyDestination();
    check(typeof exportId === 'string' && /^export-[1-9][0-9]{0,5}$/.test(exportId), 'Invalid export ID');
    const start = now();
    const source = scan(read, 1);
    check(digest(source) === digest(scan(read, 2)), 'Unstable export');
    const finish = now();
    check(Number.isSafeInteger(start) && Number.isSafeInteger(finish) && finish >= start, 'Invalid clock');
    const batches = source.rows.map((row, index) => ({ exportId, index, profile: index === 0 ? source.profile : null, row }));
    const previous = exports.get(exportId);
    if (previous) {
      check(previous.sourceDigest === digest(source), 'Export conflict');
      lookup(exportId);
    } else {
      verifyDestination();
      const manifest = manifestFor(exportId, head, start, finish, source, batches);
      exports.set(exportId, { manifest, expected: digest(manifest), sourceDigest: digest(source),
        staged: new Map(), receipt: null });
    }
    const { manifest, expected } = exports.get(exportId);
    return structuredClone({ manifest, expected, batches });
  }

  function stage(batch) {
    fields(batch, ['exportId', 'index', 'profile', 'row']);
    const record = lookup(batch.exportId);
    const description = describeBatch(batch);
    check(digest(description) === digest(record.manifest.batches[batch.index]), 'Batch conflict');
    if (!record.staged.has(batch.index)) {
      // Keep only verified fields and the exact byte view, never an oversized backing buffer.
      record.staged.set(batch.index, { exportId: batch.exportId, index: batch.index,
        profile: batch.index === 0 ? profile(batch.profile) : null, row: entry(batch.row).row });
    }
    return { exportId: batch.exportId, index: batch.index, digest: description.digest, status: 'staged' };
  }

  function finalize(exportId, expected, receipts) {
    const record = lookup(exportId);
    const { manifest, staged } = record;
    check(expected === record.expected && digest(manifest) === expected, 'Manifest conflict');
    list(receipts);
    check(receipts.length === manifest.batches.length, 'Incomplete receipts');
    const rows = [];
    for (const [index, declared] of manifest.batches.entries()) {
      const receipt = receipts[index];
      fields(receipt, ['exportId', 'index', 'digest', 'status']);
      const batch = staged.get(index);
      check(batch && receipt.exportId === exportId && receipt.index === index &&
        receipt.status === 'staged' && receipt.digest === declared.digest &&
        digest(describeBatch(batch)) === digest(declared), 'Unverified batch');
      rows.push(batch.row);
    }
    const restored = { watermark: manifest.watermark, profile: profile(staged.get(0).profile), rows };
    check(digest(restored) === record.sourceDigest, 'Restore mismatch');
    if (record.receipt) return structuredClone(record.receipt);
    check(head === manifest.parent, 'Destination advanced');
    const verified = now();
    check(Number.isSafeInteger(verified) && verified >= Date.parse(manifest.finish) && verified < Date.parse(manifest.retainUntil), 'Invalid verification time');
    record.receipt = { status: 'verified', exportId, digest: expected, destination: manifest.destination,
      revision: exportId, verifiedAt: utc(verified), elapsedMs: verified - Date.parse(manifest.start),
      included: manifest.included, excluded: manifest.excluded, unresolved: [] };
    head = exportId;
    return structuredClone(record.receipt);
  }

  function inspect(exportId = head) {
    if (!exportId) return null;
    const record = lookup(exportId);
    if (!record.receipt) return null;
    return structuredClone({ receipt: record.receipt, manifest: record.manifest, profile: record.staged.get(0).profile,
      rows: record.manifest.batches.map(({ index }) => record.staged.get(index).row) });
  }
  return { begin, stage, finalize, inspect };
}
