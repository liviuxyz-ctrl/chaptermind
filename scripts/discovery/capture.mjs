// CM-109 synthetic transport only. All participants use separate temporary stores.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const minute = 60_000;
const day = 1440 * minute;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function check(ok, reason = 'Denied') {
  if (!ok) throw new Error(reason);
}

function store(root, label, schema) {
  const stat = lstatSync(root);
  check(realpathSync(root).startsWith(realpathSync(tmpdir()) + sep + 'cm109-') &&
    stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
    /^[a-z0-9-]{1,32}$/.test(label), 'Expected a private CM-109 temporary directory');
  const path = join(root, label + '.sqlite');
  const file = lstatSync(path, { throwIfNoEntry: false });
  check(!file || (file.isFile() && file.nlink === 1 && file.uid === stat.uid));
  const db = new DatabaseSync(path, { timeout: 1000 });
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS identity(id TEXT);' + schema);
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const sql = query => db.prepare(query);
  const id = atomic(() => {
    sql('INSERT INTO identity SELECT ? WHERE NOT EXISTS (SELECT 1 FROM identity)').run(randomUUID());
    return sql('SELECT id FROM identity').get().id;
  });
  return { id, sql, atomic, close: () => db.close() };
}

// The fixture accepts exactly two inert destinations. It does not resolve URLs.
export function preview(text) {
  check(typeof text === 'string' && Buffer.byteLength(text) <= 8192 &&
    /^https:\/\/example\.org\/(short-clip|full-lecture)(\?utm_source=[a-z0-9_-]+)?$/.test(text), 'Invalid share');
  return text.split('?')[0];
}

function digest(op) {
  check(op.v === 1 && op.kind === 'capture' && op.expected === 0 && op.policy === 1 &&
    uuid(op.capture) && uuid(op.operation) && preview(op.link) === op.link &&
    Number.isSafeInteger(op.created) && Object.keys(op).length === 8, 'Invalid operation');
  return hash([op.v, op.kind, op.expected, op.policy, op.capture, op.link, op.created]);
}

export function openOwner(root, now) {
  const { id, sql, atomic, close } = store(root, 'owner', `
    CREATE TABLE IF NOT EXISTS authority(space TEXT PRIMARY KEY, epoch INTEGER);
    CREATE TABLE IF NOT EXISTS invites(ticket TEXT PRIMARY KEY, installation TEXT, role TEXT, epoch INTEGER, expires INTEGER);
    CREATE TABLE IF NOT EXISTS grants(ref TEXT PRIMARY KEY, installation TEXT, role TEXT, epoch INTEGER, expires INTEGER, active INTEGER);
    CREATE TABLE IF NOT EXISTS windows(operation TEXT PRIMARY KEY, capture TEXT UNIQUE, ref TEXT, digest TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS inbox(capture TEXT PRIMARY KEY, link TEXT, created INTEGER, payload TEXT);
    CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY, capture TEXT UNIQUE REFERENCES inbox);
    CREATE TABLE IF NOT EXISTS receipts(operation TEXT PRIMARY KEY REFERENCES windows, ref TEXT,
      capture TEXT UNIQUE REFERENCES inbox, seq INTEGER REFERENCES changes);
    CREATE TABLE IF NOT EXISTS replacements(ref TEXT, operation TEXT REFERENCES receipts, PRIMARY KEY(ref,operation));
  `);
  sql('INSERT OR IGNORE INTO authority VALUES (?,1)').run(id);
  const epoch = () => sql('SELECT epoch FROM authority').get().epoch;
  function allow(scope, role) {
    const row = sql('SELECT * FROM grants WHERE ref=?').get(scope.ref);
    check(row?.active && row.role === role && scope.v === 1 && scope.space === id &&
      row.installation === scope.installation && row.epoch === scope.epoch &&
      scope.epoch === epoch() && now() < row.expires);
    return row;
  }

  function receipt(scope, operation) {
    allow(scope, 'phone');
    const row = sql(`SELECT r.operation,r.capture,r.seq,w.digest FROM receipts r JOIN windows w USING(operation)
      WHERE r.operation=? AND (r.ref=? OR EXISTS
      (SELECT 1 FROM replacements p WHERE p.operation=r.operation AND p.ref=?))`).get(operation, scope.ref, scope.ref);
    return row ? { ...scope, ...row } : null;
  }

  // A scoped endpoint represents the authenticated channel in this simulation.
  function connect(binding) {
    const { v, installation, space, epoch: current, ref } = binding;
    const scope = Object.freeze({ v, installation, space, epoch: current, ref });
    return Object.freeze({
      scope,
      receipt: operation => atomic(() => receipt(scope, operation)),
      window: op => atomic(() => {
        const grant = allow(scope, 'phone');
        const sum = digest(op);
        const old = sql('SELECT * FROM windows WHERE operation=?').get(op.operation);
        if (old) {
          check(old.ref === scope.ref && old.digest === sum && now() < old.expires, 'Review required');
          return old.expires;
        }
        // An unresolved capture remains fenced even across a new installation or epoch.
        check(!sql('SELECT 1 FROM windows WHERE capture=?').get(op.capture), 'Review required');
        const expires = Math.min(now() + 30 * day, grant.expires);
        sql('INSERT INTO windows VALUES (?,?,?,?,?)').run(op.operation, op.capture, scope.ref, sum, expires);
        return expires;
      }),
      submit: op => atomic(() => {
        allow(scope, 'phone');
        const sum = digest(op);
        const window = sql('SELECT * FROM windows WHERE operation=?').get(op.operation);
        check(window?.ref === scope.ref && window.digest === sum && now() < window.expires, 'Review required');
        const prior = receipt(scope, op.operation);
        if (prior) return prior;
        check(!sql('SELECT 1 FROM inbox WHERE capture=?').get(op.capture), 'Review required');
        sql('INSERT INTO inbox VALUES (?,?,?,?)').run(op.capture, op.link, op.created, hash(op.link));
        const seq = sql('INSERT INTO changes(capture) VALUES (?)').run(op.capture).lastInsertRowid;
        sql('INSERT INTO receipts VALUES (?,?,?,?)').run(op.operation, scope.ref, op.capture, seq);
        return receipt(scope, op.operation);
      }),
      pull: after => atomic(() => {
        const grant = allow(scope, 'reader');
        check(Number.isSafeInteger(after) && after >= 0);
        const rows = sql(`SELECT seq,capture,link,created FROM changes JOIN inbox USING(capture)
          WHERE seq>? ORDER BY seq LIMIT 50`).all(after);
        return { scope, after, rows, expires: grant.expires };
      }),
    });
  }

  return {
    close, space: id, connect,
    invite(installation, role) {
      check(uuid(installation) && ['phone', 'reader'].includes(role));
      const ticket = randomUUID();
      sql('INSERT INTO invites VALUES (?,?,?,?,?)').run(ticket, installation, role, epoch(), now() + 5 * minute);
      return ticket;
    },
    redeem: (ticket, installation, space) => atomic(() => {
      const invite = sql('DELETE FROM invites WHERE ticket=? RETURNING *').get(ticket);
      check(invite && space === id && invite.installation === installation && invite.epoch === epoch() && now() < invite.expires);
      const ref = randomUUID();
      sql('INSERT INTO grants VALUES (?,?,?,?,?,1)').run(ref, installation, invite.role, epoch(), now() + 30 * day);
      return connect({ v: 1, installation, space, epoch: epoch(), ref });
    }),
    revoke: ref => sql('UPDATE grants SET active=0 WHERE ref=?').run(ref),
    advance: () => sql('UPDATE authority SET epoch=epoch+1').run(),
    // Owner-only exact lookup. Never search by link alone or mint a new operation.
    reconcile: (scope, capture, link, expectedOperation) => atomic(() => {
      allow(scope, 'phone');
      check(uuid(capture), 'Quarantined');
      const row = sql('SELECT operation,payload FROM receipts JOIN inbox USING(capture) WHERE capture=?').get(capture);
      check(row && row.payload === hash(preview(link)) &&
        (expectedOperation === undefined || row.operation === expectedOperation), 'Quarantined');
      sql('INSERT OR IGNORE INTO replacements VALUES (?,?)').run(scope.ref, row.operation);
      return receipt(scope, row.operation);
    }),
    counts: () => ['inbox', 'changes', 'receipts'].map(table => sql('SELECT count(*) AS n FROM ' + table).get().n),
  };
}

export function openPhone(root, label, now) {
  const { id, sql, atomic, close } = store(root, 'phone-' + label, `
    CREATE TABLE IF NOT EXISTS queue(capture TEXT PRIMARY KEY, op TEXT, destination TEXT, deadline INTEGER,
      sending INTEGER DEFAULT 0, cancelled INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS delivered(capture TEXT PRIMARY KEY, receipt TEXT);
  `);
  const queued = capture => {
    const row = sql('SELECT * FROM queue WHERE capture=?').get(capture);
    check(row, 'Not queued');
    return { ...row, op: JSON.parse(row.op), destination: JSON.parse(row.destination) };
  };
  function saveReceipt(scope, op, result) {
    check(result && Object.keys(result).length === 9 && same(scope, { v: result.v, installation: result.installation, space: result.space,
      epoch: result.epoch, ref: result.ref }) && result.capture === op.capture && result.operation === op.operation &&
      result.digest === digest(op) && Number.isSafeInteger(result.seq) && result.seq > 0, 'Unverified receipt');
    return atomic(() => {
      sql('INSERT INTO delivered VALUES (?,?)').run(op.capture, JSON.stringify(result));
      sql('DELETE FROM queue WHERE capture=?').run(op.capture);
      return result;
    });
  }
  return {
    id, close, queued,
    pending: () => sql('SELECT count(*) AS n FROM queue').get().n,
    delivered: capture => JSON.parse(sql('SELECT receipt FROM delivered WHERE capture=?').get(capture)?.receipt ?? 'null'),
    draft: text => atomic(() => {
      check(sql('SELECT count(*) AS n FROM queue').get().n < 100, 'Not saved');
      const capture = randomUUID();
      const op = { v: 1, kind: 'capture', expected: 0, policy: 1, capture, operation: randomUUID(),
        link: preview(text), created: now() };
      sql('INSERT INTO queue(capture,op) VALUES (?,?)').run(capture, JSON.stringify(op));
      return capture;
    }),
    confirm(capture, scope) {
      check(id === scope.installation && scope.v === 1 && uuid(scope.space) && uuid(scope.ref));
      check(sql('UPDATE queue SET destination=? WHERE capture=? AND destination IS NULL')
        .run(JSON.stringify(scope), capture).changes === 1, 'Review required');
    },
    cancel: capture => atomic(() => {
      if (queued(capture).sending) sql('UPDATE queue SET cancelled=1 WHERE capture=?').run(capture);
      else sql('DELETE FROM queue WHERE capture=?').run(capture);
    }),
    deliver(capture, channel) {
      const { op, destination, sending, cancelled } = queued(capture);
      check(destination && destination.installation === id && same(channel.scope, destination), 'Review required');
      if (sending) {
        const previous = channel.receipt(op.operation);
        if (previous) return saveReceipt(destination, op, previous);
        check(!cancelled, 'Cancelled');
      }
      const deadline = channel.window(structuredClone(op));
      // Commit locally before dispatch. A replay must use the original deadline and operation.
      check(sql(`UPDATE queue SET sending=1,deadline=? WHERE capture=? AND cancelled=0
        AND (deadline IS NULL OR deadline=?)`).run(deadline, capture, deadline).changes === 1, 'Review required');
      return saveReceipt(destination, op, channel.submit(structuredClone(op)));
    },
  };
}

export function openReader(root, label, now) {
  const { id, sql, atomic, close } = store(root, 'reader-' + label, `
    CREATE TABLE IF NOT EXISTS selection(singleton INTEGER PRIMARY KEY, scope TEXT, revision INTEGER);
    INSERT OR IGNORE INTO selection VALUES (1,NULL,0);
    CREATE TABLE IF NOT EXISTS progress(scope TEXT PRIMARY KEY, cursor INTEGER, expires INTEGER);
    CREATE TABLE IF NOT EXISTS cards(scope TEXT, seq INTEGER, capture TEXT, link TEXT, created INTEGER,
      PRIMARY KEY(scope,seq), UNIQUE(scope,capture));
  `);
  function selection() {
    return sql('SELECT * FROM selection').get();
  }
  function checkpoint(scope) {
    return sql('SELECT * FROM progress WHERE scope=?').get(scope) ?? { cursor: 0, expires: 0 };
  }
  function read(channel, selected, after) {
    check(channel.scope.installation === id && JSON.stringify(channel.scope) === selected.scope, 'Wrong selection');
    try {
      return channel.pull(after);
    } catch (error) {
      if (error.message === 'Denied') {
        // Invalidate staged reads in every tab, even before a first checkpoint exists.
        atomic(() => {
          sql('UPDATE progress SET expires=0 WHERE scope=?').run(selected.scope);
          sql('UPDATE selection SET revision=revision+1 WHERE scope=?').run(selected.scope);
        });
      }
      throw error;
    }
  }
  return {
    id, close,
    select(scope) {
      check(!scope || scope.installation === id);
      sql('UPDATE selection SET scope=?,revision=revision+1').run(scope ? JSON.stringify(scope) : null);
    },
    offline: () => atomic(() => {
      const { scope } = selection();
      const { cursor, expires } = checkpoint(scope);
      check(scope && now() < expires, 'Locked');
      const cards = sql('SELECT seq,capture,link,created FROM cards WHERE scope=? ORDER BY seq').all(scope);
      return { cursor, cards, stale: true };
    }),
    // Keep an uncommitted response private until this profile and authority both revalidate it.
    stage(channel) {
      const selected = selection();
      const { scope } = selected;
      const after = checkpoint(scope).cursor;
      const page = read(channel, selected, after);
      return function commit() {
        check(same(selected, selection()), 'Stale selection');
        const verified = read(channel, selected, after);
        return atomic(() => {
          check(same(selected, selection()) && checkpoint(scope).cursor === after, 'Stale page');
          check(same(page, verified) && JSON.stringify(page.scope) === scope && page.after === after &&
            page.rows.length <= 50 && now() < page.expires, 'Invalid page');
          let cursor = after;
          for (const row of page.rows) {
            check(row.seq === ++cursor && uuid(row.capture) && preview(row.link) === row.link &&
              Number.isSafeInteger(row.created), 'Invalid row');
            sql('INSERT INTO cards VALUES (?,?,?,?,?)').run(scope, cursor, row.capture, row.link, row.created);
          }
          sql('INSERT OR REPLACE INTO progress VALUES (?,?,?)').run(scope, cursor, page.expires);
          return cursor;
        });
      };
    },
  };
}
