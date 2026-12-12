/** CM-112 offline only. One owner, two in-memory copies, no external executor. */
import { isDeepStrictEqual } from 'node:util';
import { inventoryFixture, inventoryVault, pageReader } from './inventory.mjs';

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

const hold = 'uncertain-request';

function apply(copy, event) {
  check(event.seq === copy.seq + 1, 'Log gap');
  switch (event.kind) {
    case 'delete':
    case 'edit': {
      const row = copy.rows.find(r => r.id === event.id);
      check(row && !row.deleted && row.revision === event.base, 'Stale or deleted entry');
      if (event.kind === 'delete') {
        row.deleted = true;
        row.attachment = null;
        row.title = null;
      } else {
        check(event.id === 'cmPilot0001' && event.title === 'Short clip B', 'Unsupported edit');
        row.title = event.title;
      }
      row.revision++;
      break;
    }
    case 'revoke':
      copy.revoked = true;
      break;
    case 'pause':
      copy.watch.paused = true;
      copy.watch.version++;
      break;
    case 'query':
      copy.watch.terms = 'lecture memory limit';
      copy.watch.version++;
      break;
    case 'reserve':
    case 'spent':
      check(!copy.reservations.length && copy.spent === 0, 'Credit held');
      if (event.kind === 'reserve') copy.reservations.push(hold);
      else copy.spent++;
      break;
    default:
      throw new Error('Unsupported change');
  }
  copy.seq = event.seq;
}

// The verified inventory excludes grants, watches and spend. This separate
// fixture represents an independently protected owner checkpoint and ordered log.
export function cutoverFixture(now) {
  const original = Object.freeze({ alias: 'old-reader' });
  const source = inventoryFixture();
  const vault = inventoryVault(() => ({ id: 'fixture-vault', visibility: 'private' }), now);
  const plan = vault.begin('export-1', pageReader(source));
  const receipt = vault.finalize(plan.manifest.exportId, plan.expected, plan.batches.map(vault.stage));
  const checkpoint = {
    seq: source.watermark, revoked: false, reservations: [], spent: 0,
    watch: { version: 1, terms: 'short clip', paused: false, destination: 'offline-index', expires: now() + 3600000 },
  };
  const log = { snapshot: receipt.digest, checkpoint, events: [] };
  const copies = { source: { ...structuredClone(checkpoint), rows: source.rows, profile: source.profile } };
  let active = 'source';
  let epoch = plan.manifest.epoch;
  let writer = Object.freeze({ active, epoch });
  let staged;
  let confirmed = true;
  const readers = new WeakSet();

  function requireWriter(token) {
    check(writer && writer === token, 'Writer fenced');
    return copies[active];
  }

  function change(token, kind, id, base, title) {
    const current = requireWriter(token);
    const event = { seq: current.seq + 1, kind, id, base, title };
    const next = structuredClone(current);
    apply(next, event);
    log.events.push(event);
    copies[active] = next;
    if (kind === 'pause' || kind === 'query') confirmed = false;
  }

  function verified() {
    const snapshot = vault.inspect(receipt.exportId);
    check(snapshot && isDeepStrictEqual(snapshot.receipt, receipt), 'Inventory unavailable');
    return snapshot;
  }

  function freeze(token) {
    requireWriter(token);
    writer = null;
    staged = undefined;
    confirmed = false;
  }

  function stage(currentLog, destination) {
    check(!writer, 'Freeze first');
    staged = undefined;
    check(destination === 'source' || destination === 'canary', 'Unknown destination');
    check(currentLog && isDeepStrictEqual(currentLog, log), 'Current owner log required');
    const snapshot = verified();
    // Handback starts at the last frozen source, never by reopening a stale writer.
    const copy = destination === 'source' ? structuredClone(copies.source) :
      { ...structuredClone(log.checkpoint), rows: snapshot.rows, profile: snapshot.profile };
    const from = copy.seq;
    for (const event of log.events) if (event.seq > from) apply(copy, event);
    check(isDeepStrictEqual(copy, copies[active]), 'Unverified delta');
    const review = Object.freeze({ from, through: copy.seq, destination, applied: copy.seq - from });
    staged = { review, copy };
    return review;
  }

  // Explicit owner action. Each transition issues a new capability, including
  // a reopen of the same source after an interrupted migration.
  function activate(review) {
    check(!writer && staged && staged.review === review, 'Quarantined');
    const { destination } = review;
    verified();
    copies[destination] = staged.copy;
    staged = undefined;
    active = destination;
    writer = Object.freeze({ active, epoch: ++epoch });
    return writer;
  }

  function enroll(token) {
    requireWriter(token);
    const reader = Object.freeze({ epoch });
    readers.add(reader);
    return reader;
  }

  function read(reader) {
    check(writer, 'Quarantined');
    const copy = copies[active];
    const prior = reader === original && epoch === plan.manifest.epoch && !copy.revoked;
    check(prior || (readers.has(reader) && reader.epoch === epoch), 'Reader denied');
    return structuredClone(copy.rows.filter(r => !r.deleted));
  }

  function watchStatus() {
    if (!writer) return 'quarantined';
    const copy = copies[active];
    if (copy.watch.paused) return 'paused';
    if (copy.spent) return 'exhausted';
    if (!confirmed || !(now() < copy.watch.expires) || copy.reservations.length) return 'awaiting confirmation';
    return 'ready';
  }

  return {
    receipt: structuredClone(receipt), original, initialWriter: writer,
    ownerLog: () => structuredClone(log),
    freeze, stage, activate, enroll, read,
    revoke: token => change(token, 'revoke'),
    remove: (token, id, base) => change(token, 'delete', id, base),
    edit: (token, id, base, title) => change(token, 'edit', id, base, title),
    hold: token => change(token, 'reserve'),
    pause: token => change(token, 'pause'),
    changeQuery: token => change(token, 'query'),
    review(token) {
      return { epoch, ...requireWriter(token).watch };
    },
    confirm(token, reviewed) {
      const copy = requireWriter(token);
      check(isDeepStrictEqual(reviewed, { epoch, ...copy.watch }) && !copy.watch.paused &&
        now() < copy.watch.expires && !copy.spent && !copy.reservations.length, 'Owner review required');
      confirmed = true;
    },
    dispatch(token, reviewed) {
      const copy = requireWriter(token);
      check(watchStatus() === 'ready' && isDeepStrictEqual(reviewed, { epoch, ...copy.watch }), 'Dispatch blocked');
      change(token, 'spent');
    },
    status() {
      const copy = copies[active];
      return { epoch, writer: writer?.active ?? null, staged: staged?.review.destination ?? null,
        seq: copy.seq, reserved: copy.reservations.length, watch: watchStatus(), dispatches: copy.spent };
    },
  };
}
