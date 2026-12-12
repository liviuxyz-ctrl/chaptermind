import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/** @typedef {import('../../src/shared/discovery/protocol.ts').FeedPayload} FeedPayload */
/** @typedef {import('../../src/shared/discovery/protocol.ts').PageRequest} PageRequest */
/** @typedef {import('../../src/shared/discovery/protocol.ts').FeedPage} FeedPage */

// One isolated SQLite database per synthetic subscription. No transport or credentials.
const source = 'https://example.org/lab';
const hour = 3600000;
const cadence = 6 * hour;
const iso = ms => new Date(ms).toISOString();
const validCursor = n => Number.isSafeInteger(n) && n >= 0;

function reject(status, reason, window) {
  throw Object.assign(new Error(reason), { status, reason, requestId: randomUUID(), window });
}

function id(value) {
  if (typeof value !== 'string' || !value || !value.isWellFormed() ||
      /\p{Cc}/u.test(value) || Buffer.byteLength(value) > 128) reject(400, 'invalid_id');
  return value;
}

function text(value, limit) {
  if (typeof value !== 'string' || !value.isWellFormed()) reject(400, 'invalid_text');
  const normalized = value.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  if ([...normalized].length > limit) reject(400, 'text_limit');
  return normalized;
}

function published(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))?$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || iso(Date.parse(value.slice(0, 10))).slice(0, 10) !== value.slice(0, 10)) {
    reject(400, 'invalid_date');
  }
  return iso(Date.parse(value));
}

function link(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed() || !/^https:\/\/example\.org(?:[/?#]|$)/i.test(raw) ||
      /[\s\\\p{Cc}]/u.test(raw) || /%(?![\da-f]{2})/i.test(raw) ||
      Buffer.byteLength(raw) > 2048 || !URL.canParse(raw)) reject(400, 'invalid_link');
  const url = new URL(raw);
  if (url.origin !== 'https://example.org' || url.username || url.password) reject(400, 'invalid_link');
  // No tracking keys approved for removal in this connector.
  if (Buffer.byteLength(url.href) > 2048) reject(400, 'invalid_link');
  return url.href;
}

function normalize(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > 1024 * 1024) reject(400, 'body_limit');
  let rows;
  try { rows = JSON.parse(body); } catch { reject(400, 'invalid_json'); }
  if (!Array.isArray(rows) || rows.length > 100) reject(400, 'item_limit');
  const byId = new Map();
  for (const row of rows) {
    if (!row || !['video', 'release', 'paper', 'benchmark'].includes(row.kind) ||
        row.publisherId !== 'lab' || (row.feedId !== undefined && row.feedId !== 'lab')) reject(400, 'invalid_item');
    const title = text(row.title, 512);
    if (!title) reject(400, 'missing_title');
    /** @type {FeedPayload} */
    const payload = {
      feedId: 'lab', itemId: id(row.itemId), kind: row.kind, title,
      canonicalUrl: link(row.canonicalUrl), publishedAt: published(row.publishedAt),
      description: row.description == null ? null : text(row.description, 2048), publisherId: 'lab',
    };
    const serialized = JSON.stringify(['feed-payload.v1', ...Object.values(payload)]);
    const revision = createHash('sha256').update(serialized).digest('hex');
    const previous = byId.get(payload.itemId);
    if (previous && previous.json !== JSON.stringify(payload)) reject(400, 'conflicting_item');
    byId.set(payload.itemId, { itemId: payload.itemId, revision, json: JSON.stringify(payload) });
  }
  return [...byId.values()].sort((a, b) => Buffer.compare(Buffer.from(a.itemId), Buffer.from(b.itemId)));
}

const schema = `
  CREATE TABLE IF NOT EXISTS feed_state (
    feedId TEXT PRIMARY KEY, sourceUrl TEXT, generation INTEGER DEFAULT 7,
    configVersion INTEGER DEFAULT 1, checkpointVersion INTEGER DEFAULT 0,
    lastSeq INTEGER DEFAULT 0, floor INTEGER DEFAULT 1, paused INTEGER DEFAULT 0,
    etag TEXT, lastModified TEXT, lastAttemptAt TEXT, lastSuccessAt TEXT, lastError TEXT,
    coverageVersion INTEGER DEFAULT 0, lastOutcome TEXT, nextDueAt TEXT, retryAt TEXT,
    missedSlots INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS feed_payload (
    feedId TEXT, itemId TEXT, revision TEXT, json TEXT,
    PRIMARY KEY (feedId,itemId,revision)
  );
  CREATE TABLE IF NOT EXISTS feed_current (
    feedId TEXT, generation INTEGER, itemId TEXT, revision TEXT, seq INTEGER,
    PRIMARY KEY (feedId,generation,itemId)
  );
  CREATE TABLE IF NOT EXISTS feed_event (
    feedId TEXT, generation INTEGER, seq INTEGER, itemId TEXT, revision TEXT, observedAt TEXT,
    PRIMARY KEY (feedId,generation,seq),
    FOREIGN KEY (feedId,itemId,revision) REFERENCES feed_payload
  );
  CREATE TABLE IF NOT EXISTS read_grant (
    installationId TEXT, feedId TEXT, grantId TEXT, scope TEXT, expiresAt TEXT, revokedAt TEXT,
    grantVersion INTEGER DEFAULT 1, PRIMARY KEY (installationId,feedId,grantId)
  );
  CREATE TABLE IF NOT EXISTS last_gap (
    feedId TEXT PRIMARY KEY, afterSeq INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS usage_day (day TEXT PRIMARY KEY, requests INTEGER);
`;

/** The supplied clock returns epoch milliseconds. Responses are synthetic JSON strings only. */
export function openCollector(path = ':memory:', { now = Date.now, maxEvents = 30000 } = {}) {
  if (!validCursor(maxEvents)) reject(400, 'invalid_cap');
  const db = new DatabaseSync(path);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const state = () => one("SELECT * FROM feed_state WHERE feedId='lab'");
  db.exec(schema);
  run("INSERT OR IGNORE INTO feed_state(feedId,sourceUrl) VALUES('lab',?)", source);

  function transaction(mode, action) {
    try {
      db.exec(mode);
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (error.requestId) throw error;
      reject(503, 'storage_error');
    }
  }

  function beginPoll() {
    const start = now();
    const expected = transaction('BEGIN IMMEDIATE', () => {
      const s = state();
      if (s.sourceUrl !== source) reject(403, 'unapproved_source');
      if (s.paused) reject(403, 'paused');
      const due = s.retryAt ?? s.nextDueAt;
      if (due && start < Date.parse(due)) reject(429, 'not_due');
      const day = iso(start).slice(0, 10);
      const reserved = run(`INSERT INTO usage_day VALUES (?,1)
        ON CONFLICT(day) DO UPDATE SET requests=requests+1 WHERE requests<8`, day);
      if (!reserved.changes) reject(429, 'daily_limit');
      if (s.retryAt) {
        // Consume the retry before returning to the caller. A lost reply or process
        // crash cannot let another collector spend the same retry a second time.
        const slot = Date.parse(s.nextDueAt);
        const next = slot > start ? slot : slot + (1 + Math.floor((start - slot) / cadence)) * cadence;
        run("UPDATE feed_state SET retryAt=NULL,nextDueAt=? WHERE feedId='lab'", iso(next));
      }
      return s;
    });

    // Overlapping polls may observe the same checkpoint. Only one can finalize it.
    let consumed = false;
    return function finish(response) {
      const { status, body, endpoint = source, etag, lastModified, retryAfterMs = 0 } = response ?? {};
      if (consumed) reject(409, 'spent_attempt');
      consumed = true;
      let rows = [];
      let failure;
      try {
        if (!Number.isInteger(status)) reject(400, 'invalid_response');
        if (endpoint !== source) reject(400, 'unapproved_source');
        if (status === 401 || status === 403) reject(403, 'denied');
        if (status === 429 || (status >= 500 && status <= 599)) reject(503, 'transient');
        if (status === 304) {
          if (!(expected.etag || expected.lastModified) || body) reject(400, 'invalid_304');
        } else if (status === 200) rows = normalize(body);
        else reject(400, 'invalid_response');
        for (const value of [etag, lastModified]) {
          if (value != null && (typeof value !== 'string' || value.length > 512 || /\p{Cc}/u.test(value))) {
            reject(400, 'invalid_validator');
          }
        }
      } catch (error) {
        failure = error.reason ?? 'invalid_response';
      }
      const time = now();
      const at = iso(time);
      const scheduled = expected.nextDueAt ? Date.parse(expected.nextDueAt) : start;
      const missed = Math.max(0, Math.floor((time - scheduled) / cadence));
      const due = iso(time < scheduled ? scheduled : scheduled + (missed + 1) * cadence);
      const fence = [expected.generation, expected.configVersion, expected.checkpointVersion, expected.coverageVersion];
      const where = `WHERE feedId='lab' AND paused=0 AND generation=? AND configVersion=?
        AND checkpointVersion=? AND coverageVersion=?`;
      const result = transaction('BEGIN IMMEDIATE', () => {
        if (!one('SELECT 1 FROM feed_state ' + where, ...fence)) reject(409, 'stale_poll');
        // A brief limited to a later interval does not inherit every old missed slot.
        if (missed) run("INSERT OR REPLACE INTO last_gap VALUES ('lab',?)", expected.lastSeq);
        const changes = rows.filter(row => one(`SELECT revision FROM feed_current
          WHERE feedId='lab' AND generation=? AND itemId=?`, expected.generation, row.itemId)?.revision !== row.revision);
        if (!failure && one('SELECT count(*) AS n FROM feed_event').n + changes.length > maxEvents) {
          failure = 'storage_limit';
        }
        if (failure) {
          const canRetry = failure === 'transient' && !expected.retryAt;
          const backoff = validCursor(retryAfterMs) ? retryAfterMs : 0;
          const wait = iso(Math.min(Date.UTC(9999, 11, 31), time + Math.max(hour / 4, backoff)));
          const paused = Number(failure === 'denied' || failure === 'storage_limit');
          const updated = run(`UPDATE feed_state SET lastAttemptAt=?,lastOutcome='failed',lastError=?,paused=?,
            coverageVersion=coverageVersion+1,nextDueAt=?,retryAt=?,missedSlots=missedSlots+? ${where}`,
          at, failure, paused, !canRetry && failure === 'transient' && wait > due ? wait : due,
          canRetry ? wait : null, missed, ...fence);
          if (!updated.changes) reject(409, 'stale_poll');
          return null;
        }
        let seq = expected.lastSeq;
        for (const row of changes) {
          if (!Number.isSafeInteger(++seq)) reject(409, 'sequence_limit');
          const key = [row.itemId, row.revision];
          run("INSERT OR IGNORE INTO feed_payload VALUES('lab',?,?,?)", ...key, row.json);
          if (one("SELECT json FROM feed_payload WHERE feedId='lab' AND itemId=? AND revision=?", ...key).json !== row.json) {
            reject(409, 'digest_conflict');
          }
          run("INSERT INTO feed_event VALUES('lab',?,?,?,?,?)", expected.generation, seq, ...key, at);
          run(`INSERT INTO feed_current VALUES('lab',?,?,?,?)
            ON CONFLICT(feedId,generation,itemId) DO UPDATE SET revision=excluded.revision,seq=excluded.seq`,
          expected.generation, ...key, seq);
        }
        const updated = run(`UPDATE feed_state SET lastSeq=?,etag=?,lastModified=?,lastAttemptAt=?,lastSuccessAt=?,
          lastOutcome=?,lastError=NULL,checkpointVersion=checkpointVersion+1,coverageVersion=coverageVersion+1,
          nextDueAt=?,retryAt=NULL,missedSlots=missedSlots+? ${where}`, seq,
        etag ?? (status === 304 ? expected.etag : null), lastModified ?? (status === 304 ? expected.lastModified : null),
        at, at, changes.length ? 'ok' : 'unchanged', due, missed, ...fence);
        if (updated.changes !== 1) reject(409, 'stale_poll');
        return state();
      });
      if (failure) {
        const statuses = { denied: 403, transient: status, storage_limit: 503 };
        reject(statuses[failure] ?? 400, failure);
      }
      return result;
    };
  }

  // Session identities are supplied by the offline harness, never by the page request.
  function grant({ installationId, grantId }, expiresAt) {
    const created = run("INSERT OR IGNORE INTO read_grant VALUES(?,'lab',?,'feed.read',?,NULL,1)",
      id(installationId), id(grantId), iso(expiresAt));
    if (!created.changes) reject(409, 'grant_exists');
  }

  function revoke({ installationId, grantId }) {
    run(`UPDATE read_grant SET revokedAt=?,grantVersion=grantVersion+1
      WHERE installationId=? AND grantId=? AND feedId='lab' AND revokedAt IS NULL`,
    iso(now()), id(installationId), id(grantId));
  }

  /** @param {{installationId:string,grantId:string}} session @param {PageRequest} request @returns {FeedPage} */
  function page(session, request) {
    return transaction('BEGIN', () => {
      if (!session?.installationId || !session.grantId) reject(401, 'missing_session');
      const access = one(`SELECT * FROM read_grant WHERE installationId=? AND grantId=? AND feedId='lab'`,
        id(session.installationId), id(session.grantId));
      if (!access || access.revokedAt || access.expiresAt <= iso(now())) reject(401, 'invalid_session');
      if (request?.feedId !== access.feedId || access.scope !== 'feed.read') reject(403, 'forbidden');
      const { limit = 50, bootstrap, generation, after, through } = request;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) reject(400, 'invalid_limit');
      if (bootstrap !== undefined) {
        if (bootstrap !== true || generation !== undefined || after !== undefined || through !== undefined) {
          reject(400, 'invalid_bootstrap');
        }
      } else if (!validCursor(generation) || !generation || !validCursor(after) ||
          (through !== undefined && (!validCursor(through) || through < after))) reject(400, 'invalid_cursor');

      const s = state();
      const window = { generation: s.generation, floor: s.floor, latestSeq: s.lastSeq };
      const start = bootstrap ? s.floor - 1 : after;
      const highWater = through ?? s.lastSeq;
      if (!bootstrap && generation !== s.generation) reject(409, 'generation_mismatch', window);
      if (start > s.lastSeq || highWater > s.lastSeq) reject(409, 'cursor_ahead', window);
      if (start < s.floor - 1) reject(410, 'expired_cursor', window);
      const items = db.prepare(`SELECT seq, generation, observedAt, revision, json
        FROM feed_event JOIN feed_payload USING(feedId,itemId,revision)
        WHERE feedId='lab' AND generation=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?`)
        .all(s.generation, start, highWater, limit)
        .map(({ json, ...event }) => ({ ...JSON.parse(json), ...event }));
      if (items.length !== Math.min(limit, highWater - start) || items.some((e, i) => e.seq !== start + i + 1)) {
        reject(503, 'incomplete_log');
      }
      const next = items.at(-1)?.seq ?? start;
      return {
        schema: 'feed-page.v1', feedId: s.feedId, ...window, after: start, highWater, items,
        next, hasMore: next < highWater, coverageVersion: s.coverageVersion,
        lastAttemptAt: s.lastAttemptAt, lastSuccessAt: s.lastSuccessAt, lastOutcome: s.lastOutcome,
        nextDueAt: s.nextDueAt, retryAt: s.retryAt, missedSlots: s.missedSlots,
        ...(s.missedSlots ? { lastMissedAfterSeq: one("SELECT afterSeq FROM last_gap WHERE feedId='lab'")?.afterSeq } : {}),
        historyGap: bootstrap && s.floor > 1 ? [1, s.floor - 1] : null,
      };
    });
  }

  function compact() {
    return transaction('BEGIN IMMEDIATE', () => {
      const s = state();
      // Keep a contiguous suffix, even if the source clock moved backwards.
      const floor = one(`SELECT min(seq) AS first FROM feed_event
        WHERE feedId='lab' AND generation=? AND observedAt>=?`, s.generation, iso(now() - 30 * 24 * hour)).first
        ?? s.lastSeq + 1;
      run("DELETE FROM feed_event WHERE feedId='lab' AND generation=? AND seq<?", s.generation, floor);
      // A current digest still deduplicates an unchanged item outside the retained interval.
      run(`DELETE FROM feed_payload AS p WHERE NOT EXISTS (SELECT 1 FROM feed_event AS e
        WHERE e.feedId=p.feedId AND e.itemId=p.itemId AND e.revision=p.revision)`);
      run("UPDATE feed_state SET floor=? WHERE feedId='lab'", floor);
      return floor;
    });
  }

  function pause(paused = true) {
    run("UPDATE feed_state SET paused=?, configVersion=configVersion+1 WHERE feedId='lab'", Number(paused));
  }

  function replaceSubscription() {
    transaction('BEGIN IMMEDIATE', () => {
      run("UPDATE read_grant SET revokedAt=?,grantVersion=grantVersion+1 WHERE revokedAt IS NULL", iso(now()));
      run('DELETE FROM last_gap');
      run('DELETE FROM feed_current');
      run('DELETE FROM feed_event');
      run('DELETE FROM feed_payload');
      run(`UPDATE feed_state SET generation=generation+1,configVersion=configVersion+1,checkpointVersion=0,
        lastSeq=0,floor=1,etag=NULL,lastModified=NULL,lastAttemptAt=NULL,lastSuccessAt=NULL,lastError=NULL,
        coverageVersion=0,lastOutcome=NULL,nextDueAt=NULL,retryAt=NULL,missedSlots=0 WHERE feedId='lab'`);
    });
  }

  return {
    state, beginPoll, poll: response => beginPoll()(response), page, grant, revoke, compact, pause, replaceSubscription,
    requestsToday: () => one('SELECT requests FROM usage_day WHERE day=?', iso(now()).slice(0, 10))?.requests ?? 0,
    close: () => db.close(),
  };
}
