#!/usr/bin/env node
// Local verification of the ChapterMind RAG Worker on Cloudflare's local runtime (workerd + local D1).
//
//   node cloudflare-rag/test-local/verify-local.mjs [--skip-large]
//
// Everything runs with --local and a dedicated --persist-to directory (cloudflare-rag/.wrangler-verify,
// gitignored, wiped at the start). Nothing talks to a Cloudflare account; wrangler does not need to be
// logged in. The generated wrangler config is the real one minus the Workers AI binding (Workers AI has
// no local mode and would try to reach the account); every vector is supplied by the client instead.
//
// Scenarios
//   A  upgrade path: old schema.sql (commit 98a418e) + rows written the way the old Worker wrote them,
//      then the README "Upgrading an existing database" steps (mark 0001, list, apply).
//   B  fresh database: migrations apply on an empty DB.
//   C  the Worker on workerd (wrangler dev --local) driven over HTTP.
//   D  one /index of a 1,000-chunk video at the size caps (single db.batch).
//   E  backup (as deploy.mjs takes it, row counts verified) of the POST-migration schema, then
//      restore over a modified DB: seq, embed_key, triggers and the contentless FTS5 table intact.
// Exits non-zero if any check fails.

import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, cpSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RAG_DIR, DB_NAME, resolveWrangler, runWrangler, spawnWrangler, killTree, parseD1Json } from '../scripts/lib-wrangler.mjs';
import { SCHEMA_QUERY, exportableTables, buildRestoreSql, rowCountQuery, rowCountsFromResults, countInsertsPerTable, verifyBackupCounts } from '../scripts/lib-backup.mjs';

const SKIP_LARGE = process.argv.includes('--skip-large');
const VERIFY_DIR = join(RAG_DIR, '.wrangler-verify');
const CONFIG = join(VERIFY_DIR, 'wrangler.verify.jsonc');
/** Every migration file, in the order wrangler applies them. */
const MIGRATIONS = readdirSync(join(RAG_DIR, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const FIXTURE_SCHEMA = join(RAG_DIR, 'test-local', 'fixtures', 'schema-v0-98a418e.sql');
const DIMS = 768;
const MODEL = '@cf/baai/bge-base-en-v1.5';
const MAX_WRITE_BODY = 10 * 1024 * 1024; // LIMITS.maxWriteBodyBytes in src/lib.ts
/** Every migration file, in the order wrangler applies them. */
const MIGRATION_FILES = readdirSync(join(RAG_DIR, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
// Workers AI is not bound locally: every /search sends a queryVector. KW points in a direction no
// indexed vector is near (cosine ~0 < MIN_DENSE_SIMILARITY), so those searches are keyword-only.
let KW = null;

// ---------------------------------------------------------------------------------------------
// result bookkeeping
const results = [];
const notes = [];
function check(name, ok, detail = '') {
  detail = String(detail).replace(/\u001b\[[0-9;]*m/g, ''); // strip wrangler's ANSI colours
  results.push({ name, ok: Boolean(ok), detail });
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`;
  console.log(line);
  return Boolean(ok);
}
function note(msg) {
  notes.push(msg);
  console.log(`INFO  ${msg}`);
}

// ---------------------------------------------------------------------------------------------
// deterministic vectors (client-side equivalent of lib.ts quantizeInt8)
function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function seedOf(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
function floatVec(seed) {
  const r = mulberry32(seedOf(seed));
  return Array.from({ length: DIMS }, () => r() * 2 - 1);
}
function quantize(vec) {
  const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
  return Int8Array.from(vec, (x) => Math.max(-127, Math.min(127, Math.round((x / norm) * 127))));
}
function vecB64(seed) {
  const q = quantize(floatVec(seed));
  return Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('base64');
}
function vecHex(seed) {
  const q = quantize(floatVec(seed));
  return Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('hex');
}

// ---------------------------------------------------------------------------------------------
// wrangler wrappers (all --local, all on our persist dir and config)
function d1Args(persist) {
  return ['--local', '--persist-to', persist, '-c', CONFIG];
}
async function d1Exec(persist, sqlOrFile, { file = false } = {}) {
  const args = ['d1', 'execute', DB_NAME, ...d1Args(persist), '--json', '-y'];
  args.push(file ? `--file=${sqlOrFile}` : `--command=${sqlOrFile}`);
  const r = await runWrangler(args);
  if (r.code !== 0) throw new Error(`d1 execute failed (${r.code}): ${(r.stderr || r.stdout).slice(-800)}`);
  return parseD1Json(r.stdout);
}
async function q(persist, sql) {
  const out = await d1Exec(persist, sql);
  return out[out.length - 1]?.results ?? [];
}
async function scalar(persist, sql) {
  const rows = await q(persist, sql);
  const row = rows[0] || {};
  return Object.values(row)[0];
}

// ---------------------------------------------------------------------------------------------
function writeConfig() {
  const cfg = {
    name: 'chaptermind-rag-verify',
    main: resolve(RAG_DIR, 'src/index.ts').replace(/\\/g, '/'),
    compatibility_date: '2026-12-04',
    d1_databases: [
      {
        binding: 'DB',
        database_name: DB_NAME,
        database_id: '00000000-0000-4000-8000-000000000000',
        migrations_dir: resolve(RAG_DIR, 'migrations').replace(/\\/g, '/'),
      },
    ],
    vars: { EMBEDDING_MODEL: MODEL },
  };
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
}

function sqlStr(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

// ---------------------------------------------------------------------------------------------
// Scenario A: upgrade path
const OLD_VIDEOS = [
  { id: 'oldVid0001', title: 'Rust ownership deep dive', category: 'Programming / Rust', words: ['borrowchecker', 'lifetimes', 'ownership'] },
  { id: 'oldVid0002', title: 'Sourdough at home', category: 'Cooking', words: ['levain', 'autolyse', 'crumb'] },
  { id: 'oldVid0003', title: 'Quantum computing basics', category: 'Science / Physics', words: ['qubit', 'superposition', 'decoherence'] },
  { id: 'oldVid0004', title: 'Untagged ramble', category: '', words: ['zygomorphic', 'pellucid', 'quixotic'] },
];

function oldWorkerSeedSql() {
  const lines = [];
  const now = 1764000000000;
  for (const [vi, v] of OLD_VIDEOS.entries()) {
    lines.push(
      `INSERT INTO video_meta (video_id, content_hash, embedding_model, chunk_count, updated_at) VALUES (${sqlStr(v.id)}, 'hash-${v.id}', '${MODEL}', 3, ${now});`
    );
    for (let c = 0; c < 3; c++) {
      const id = `${v.id}:${c}`;
      // last video has no tags at all (tags_json '[]'), others have 2 tags incl. a unicode one
      const tags = vi === 3 ? [] : [`tag${vi}${c}`, vi === 1 ? 'pâtisserie' : `topic${vi}`];
      const entity = vi === 0 ? ['language'] : [];
      const text = `Chunk ${c} of ${v.title}. Keyword ${v.words[c]} appears here once. It's got an apostrophe.`;
      lines.push(
        `INSERT INTO chunks (id, video_id, title, channel_name, kind, start_sec, end_sec, category, tags_json, entity_types_json, text, embed_text, vec_int8, dims, content_hash, updated_at) VALUES (` +
          [
            sqlStr(id), sqlStr(v.id), sqlStr(v.title), sqlStr('Old Channel'), sqlStr(c === 0 ? 'overview' : 'chapter'),
            c * 60, c * 60 + 59, sqlStr(v.category), sqlStr(JSON.stringify(tags)), sqlStr(JSON.stringify(entity)),
            sqlStr(text), sqlStr(text), `X'${vecHex(id)}'`, DIMS, sqlStr(`hash-${v.id}`), now,
          ].join(', ') +
          ');'
      );
      // exactly what the old Worker wrote into the standalone FTS table
      lines.push(
        `INSERT INTO chunks_fts (chunk_id, video_id, title, category, tags, text) VALUES (${sqlStr(id)}, ${sqlStr(v.id)}, ${sqlStr(v.title)}, ${sqlStr(v.category)}, ${sqlStr(tags.join(' '))}, ${sqlStr(text)});`
      );
    }
  }
  lines.push(`INSERT INTO kb_entries (video_id, content_hash, entry_json, trashed_at, updated_at) VALUES ('oldVid0001', 'h1', '{"videoId":"oldVid0001"}', NULL, ${now});`);
  lines.push(`INSERT INTO kb_entries (video_id, content_hash, entry_json, trashed_at, updated_at) VALUES ('oldVid0009', 'h9', '{"videoId":"oldVid0009"}', ${now}, ${now});`);
  lines.push(`INSERT INTO kb_profile (id, profile_json, updated_at) VALUES (1, '{"name":"p"}', ${now});`);
  return lines.join('\n') + '\n';
}

async function scenarioA() {
  console.log('\n== Scenario A: upgrade an existing (pre-migration) database ==');
  const persist = join(VERIFY_DIR, 'state-a');
  await d1Exec(persist, FIXTURE_SCHEMA, { file: true });
  const seedFile = join(VERIFY_DIR, 'seed-old.sql');
  writeFileSync(seedFile, oldWorkerSeedSql());
  await d1Exec(persist, seedFile, { file: true });
  const before = {
    chunks: await scalar(persist, 'SELECT COUNT(*) AS n FROM chunks'),
    meta: await scalar(persist, 'SELECT COUNT(*) AS n FROM video_meta'),
    kb: await scalar(persist, 'SELECT COUNT(*) AS n FROM kb_entries'),
    profile: await scalar(persist, 'SELECT COUNT(*) AS n FROM kb_profile'),
    fts: await scalar(persist, 'SELECT COUNT(*) AS n FROM chunks_fts'),
  };
  check('A seed: old schema + old-Worker rows written', before.chunks === 12 && before.fts === 12 && before.meta === 4, JSON.stringify(before));

  // Backup as deploy.mjs does it. A plain `d1 export` must fail (FTS5 virtual table); the
  // tables-only export + sqlite_master schema must produce a working restore script.
  const plain = await exportLocal(persist, join(VERIFY_DIR, 'export-plain.sql'), []);
  check('A plain d1 export refuses the DB (FTS5 virtual table) - why deploy.mjs exports per table',
    !plain.ok && /virtual tables/i.test(plain.output), plain.ok ? 'export unexpectedly succeeded' : plain.output.match(/cannot export[^\n]*/i)?.[0] || '');
  const schemaRows = await q(persist, SCHEMA_QUERY);
  const tables = exportableTables(schemaRows);
  const dumpFile = join(VERIFY_DIR, 'backup-tables.sql');
  const dump = await exportLocal(persist, dumpFile, tables);
  check('A tables-only export works and is non-empty', dump.ok && statSync(dumpFile).size > 0, `${tables.join(',')} ${dump.ok ? statSync(dumpFile).size + ' bytes' : dump.output.slice(-300)}`);
  if (dump.ok) {
    const live = rowCountsFromResults(await q(persist, rowCountQuery(tables)));
    const problems = verifyBackupCounts(tables, live, countInsertsPerTable(readFileSync(dumpFile, 'utf8')));
    check('A backup verification: row count per table == INSERTs in the export', problems.length === 0 && live.get('chunks') === 12, problems.join('; ') || JSON.stringify([...live]));
  }
  const restoreFile = join(VERIFY_DIR, 'backup.restore.sql');
  if (dump.ok) writeFileSync(restoreFile, buildRestoreSql(schemaRows, readFileSync(dumpFile, 'utf8')));

  // README step 1 (verbatim SQL), with --local instead of --remote
  const mark = await runWrangler([
    'd1', 'execute', DB_NAME, ...d1Args(persist), '-y',
    "--command=CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_init.sql');",
  ]);
  check('A step 1: record 0001_init.sql as applied', mark.code === 0, mark.code === 0 ? '' : (mark.stderr || mark.stdout).slice(-300));

  // README step 2
  const list = await runWrangler(['d1', 'migrations', 'list', DB_NAME, ...d1Args(persist)]);
  const listOut = list.stdout + list.stderr;
  check(
    'A step 2: migrations list shows 0002 and later pending, not 0001',
    list.code === 0 && MIGRATION_FILES.slice(1).every((f) => listOut.includes(f)) && !listOut.includes('0001_init.sql'),
    list.code === 0 ? '' : listOut.slice(-300)
  );

  // README step 3
  const t0 = Date.now();
  const apply = await runWrangler(['d1', 'migrations', 'apply', DB_NAME, ...d1Args(persist)]);
  check('A step 3: migrations apply (0002 and later on populated DB)', apply.code === 0, apply.code === 0 ? `${Date.now() - t0} ms incl. wrangler start` : (apply.stderr + apply.stdout).slice(-600));
  if (apply.code !== 0) return;

  const after = {
    chunks: await scalar(persist, 'SELECT COUNT(*) AS n FROM chunks'),
    meta: await scalar(persist, 'SELECT COUNT(*) AS n FROM video_meta'),
    kb: await scalar(persist, 'SELECT COUNT(*) AS n FROM kb_entries'),
    profile: await scalar(persist, 'SELECT COUNT(*) AS n FROM kb_profile'),
  };
  check('A row counts preserved (chunks, video_meta, kb_entries, kb_profile)',
    after.chunks === before.chunks && after.meta === before.meta && after.kb === before.kb && after.profile === before.profile,
    JSON.stringify(after));
  const seqStats = (await q(persist, 'SELECT COUNT(*) AS n, COUNT(seq) AS withSeq, COUNT(DISTINCT seq) AS distinctSeq, SUM(embed_key IS NULL) AS nullKeys, SUM(length(vec_int8) = 768) AS vecOk FROM chunks'))[0];
  check('A every chunk has a unique seq; embed_key NULL; vectors intact (768 bytes)',
    seqStats.withSeq === 12 && seqStats.distinctSeq === 12 && seqStats.nullKeys === 12 && seqStats.vecOk === 12, JSON.stringify(seqStats));
  const applied = (await q(persist, 'SELECT name FROM d1_migrations ORDER BY id')).map((r) => r.name);
  check('A d1_migrations lists every migration file', applied.join(',') === MIGRATION_FILES.join(','), applied.join(','));

  const ftsMatch = async (term) =>
    (await q(persist, `SELECT c.id AS id FROM chunks_fts JOIN chunks c ON c.seq = chunks_fts.rowid WHERE chunks_fts MATCH '"${term}"' ORDER BY bm25(chunks_fts)`)).map((r) => r.id);
  const m1 = await ftsMatch('superposition');
  check('A FTS MATCH on text finds the right chunk', m1.join(',') === 'oldVid0003:1', m1.join(','));
  const m2 = await ftsMatch('tag12');
  check('A FTS MATCH on a tag (from tags_json) finds the right chunk', m2.join(',') === 'oldVid0002:2', m2.join(','));
  const m3 = await ftsMatch('pâtisserie');
  check('A FTS MATCH on a unicode tag finds all 3 chunks of that video', m3.length === 3 && m3.every((id) => id.startsWith('oldVid0002:')), m3.join(','));
  const m4 = await ftsMatch('ownership'); // title word for all 3 rust chunks + text of chunk 2 (porter: ownership)
  check('A FTS MATCH on a title word finds all chunks of that video', m4.length === 3 && m4[0] === 'oldVid0001:2', m4.join(','));
  const ftsCount = await scalar(persist, "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'chunk'");
  check('A FTS repopulated with all 12 rows', ftsCount === 12, String(ftsCount));

  const triggers = (await q(persist, "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")).map((r) => r.name);
  check('A triggers exist (chunks_fts_ad, _ai, _au)', triggers.join(',') === 'chunks_fts_ad,chunks_fts_ai,chunks_fts_au', triggers.join(','));
  const idx = (await q(persist, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'chunks' AND name LIKE 'idx_%' ORDER BY name")).map((r) => r.name);
  check('A chunks indexes recreated', idx.join(',') === 'idx_chunks_category,idx_chunks_video', idx.join(','));

  await d1Exec(persist, "DELETE FROM chunks WHERE id = 'oldVid0003:1'");
  const m5 = await ftsMatch('superposition');
  const total = await scalar(persist, "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'chunk'");
  check('A deleting a chunk removes its FTS row (delete trigger)', m5.length === 0 && total === 11, `matches=${m5.length} remaining=${total}`);

  await d1Exec(persist, "UPDATE chunks SET text = 'Replaced text mentions xylophone only.' WHERE id = 'oldVid0004:0'");
  const m6 = await ftsMatch('xylophone');
  const m7 = await ftsMatch('zygomorphic');
  check('A updating chunk text re-indexes it (update trigger)', m6.join(',') === 'oldVid0004:0' && m7.length === 0, `new=${m6.join(',')} old=${m7.join(',')}`);

  await d1Exec(persist, `INSERT INTO chunks (id, video_id, title, kind, text, embed_text, vec_int8, content_hash, updated_at) VALUES ('oldVid0004:9', 'oldVid0004', 'T', 'chapter', 'brand new marmalade chunk', 'x', X'${vecHex('n')}', 'h', 1)`);
  const m8 = await ftsMatch('marmalade');
  check('A inserting a chunk indexes it (insert trigger)', m8.join(',') === 'oldVid0004:9', m8.join(','));

  const integ = await runWrangler(['d1', 'execute', DB_NAME, ...d1Args(persist), '-y', "--command=INSERT INTO chunks_fts(chunks_fts, rank) VALUES('integrity-check', 0)"]);
  check('A FTS5 integrity-check passes after migration + trigger writes', integ.code === 0, integ.code === 0 ? '' : (integ.stderr || integ.stdout).slice(-300));

  // Restore the pre-migration backup over the migrated (and since modified) DB, exactly as the
  // restore command printed by deploy.mjs would (`d1 execute --file=<ts>.restore.sql`).
  if (!existsSync(restoreFile)) return;
  const rs = await runWrangler(['d1', 'execute', DB_NAME, ...d1Args(persist), '-y', `--file=${restoreFile}`]);
  check('A restore script from the backup runs on the migrated DB', rs.code === 0, rs.code === 0 ? '' : (rs.stderr || rs.stdout).slice(-400));
  const rCols = (await q(persist, 'PRAGMA table_info(chunks)')).map((r) => r.name);
  const rCounts = (await q(persist, 'SELECT (SELECT COUNT(*) FROM chunks) AS c, (SELECT COUNT(*) FROM video_meta) AS m, (SELECT COUNT(*) FROM kb_entries) AS k, (SELECT COUNT(*) FROM kb_profile) AS p, (SELECT COUNT(*) FROM sqlite_master WHERE name = \'d1_migrations\') AS mig, (SELECT COUNT(*) FROM sqlite_master WHERE type = \'trigger\') AS trg'))[0];
  const rFts = (await q(persist, `SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH '"superposition"'`)).map((r) => r.chunk_id);
  check('A restored DB equals the backup (old schema, 12 chunks, old-style FTS, no d1_migrations)',
    !rCols.includes('seq') && rCounts.c === 12 && rCounts.m === 4 && rCounts.k === 2 && rCounts.p === 1 && rCounts.mig === 0 && rCounts.trg === 0 && rFts.join(',') === 'oldVid0003:1',
    `${JSON.stringify(rCounts)} fts=${rFts.join(',')}`);
  const mark2 = await runWrangler([
    'd1', 'execute', DB_NAME, ...d1Args(persist), '-y',
    "--command=CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_init.sql');",
  ]);
  const apply2 = await runWrangler(['d1', 'migrations', 'apply', DB_NAME, ...d1Args(persist)]);
  const seq2 = await scalar(persist, 'SELECT COUNT(seq) AS n FROM chunks');
  check('A upgrade can be re-run after a restore', mark2.code === 0 && apply2.code === 0 && seq2 === 12, `seq=${seq2}`);
}

/**
 * `wrangler d1 export --local` has no --persist-to: it reads <config dir>/.wrangler/state. Copy the
 * scenario's state there first. tables = [] means a plain export of everything.
 */
async function exportLocal(persist, outFile, tables) {
  const stateDir = join(VERIFY_DIR, '.wrangler', 'state');
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  cpSync(join(persist, 'v3'), join(stateDir, 'v3'), { recursive: true });
  rmSync(outFile, { force: true });
  const r = await runWrangler(['d1', 'export', DB_NAME, '--local', '-c', CONFIG, '-y', `--output=${outFile}`, ...tables.flatMap((t) => ['--table', t])]);
  return { ok: r.code === 0 && existsSync(outFile), output: r.stdout + r.stderr };
}

// ---------------------------------------------------------------------------------------------
// Scenario E: backup + restore of the post-migration schema (what deploy.mjs backs up from now on)
async function scenarioE() {
  console.log('\n== Scenario E: backup and restore of the post-migration schema ==');
  const persist = join(VERIFY_DIR, 'state-e');
  const apply = await runWrangler(['d1', 'migrations', 'apply', DB_NAME, ...d1Args(persist)]);
  check('E migrations apply on an empty DB', apply.code === 0, apply.code === 0 ? '' : (apply.stderr + apply.stdout).slice(-600));
  if (apply.code !== 0) return;

  // Rows with gaps in seq, a mix of NULL / non-NULL embed_key, a text with ';' and a quote.
  const rows = [
    { seq: 10, id: 'vidEcho001:0', vid: 'vidEcho001', text: "Echo overview; it's about saxophones.", tags: ['music', 'jazz'], key: 'a'.repeat(64) },
    { seq: 20, id: 'vidEcho001:1', vid: 'vidEcho001', text: 'Second chunk on embouchure technique.', tags: ['music'], key: null },
    { seq: 35, id: 'vidFoxt001:0', vid: 'vidFoxt001', text: 'Foxtrot chunk about permaculture swales.', tags: ['garden'], key: 'b'.repeat(64) },
  ];
  const now = 1765000000000;
  const seed = [
    `INSERT INTO video_meta (video_id, content_hash, embedding_model, chunk_count, updated_at) VALUES ('vidEcho001', 'he', '${MODEL}', 2, ${now}), ('vidFoxt001', 'hf', '${MODEL}', 1, ${now});`,
    ...rows.map((r) =>
      `INSERT INTO chunks (seq, id, video_id, title, kind, category, tags_json, text, embed_text, vec_int8, content_hash, updated_at, embed_key) VALUES (` +
      [r.seq, sqlStr(r.id), sqlStr(r.vid), sqlStr(`Title ${r.vid}`), sqlStr('chapter'), sqlStr('Cat'), sqlStr(JSON.stringify(r.tags)), sqlStr(r.text), sqlStr(r.text), `X'${vecHex(r.id)}'`, sqlStr('h'), now, r.key ? sqlStr(r.key) : 'NULL'].join(', ') +
      ');'),
    `INSERT INTO kb_entries (video_id, content_hash, entry_json, trashed_at, updated_at) VALUES ('vidEcho001', 'he', '{"videoId":"vidEcho001"}', NULL, ${now});`,
    `INSERT INTO kb_profile (id, profile_json, updated_at) VALUES (1, '{"name":"p"}', ${now});`,
  ];
  const seedFile = join(VERIFY_DIR, 'seed-e.sql');
  writeFileSync(seedFile, seed.join('\n') + '\n');
  await d1Exec(persist, seedFile, { file: true });
  const ftsMatch = async (term) =>
    (await q(persist, `SELECT c.id AS id FROM chunks_fts JOIN chunks c ON c.seq = chunks_fts.rowid WHERE chunks_fts MATCH '"${term}"' ORDER BY c.seq`)).map((r) => r.id);
  const seeded = await ftsMatch('saxophones');
  check('E seed: rows written, FTS filled by the insert trigger', seeded.join(',') === 'vidEcho001:0', seeded.join(','));

  // Backup exactly as deploy.mjs step 4: schema, row counts, per-table export, verify, restore script.
  const schemaRows = await q(persist, SCHEMA_QUERY);
  const tables = exportableTables(schemaRows);
  const live = rowCountsFromResults(await q(persist, rowCountQuery(tables)));
  const dumpFile = join(VERIFY_DIR, 'backup-e-tables.sql');
  const dump = await exportLocal(persist, dumpFile, tables);
  check('E tables-only export of the migrated DB works', dump.ok, `${tables.join(',')} ${dump.ok ? '' : dump.output.slice(-400)}`);
  if (!dump.ok) return;
  const dumpSql = readFileSync(dumpFile, 'utf8');
  const problems = verifyBackupCounts(tables, live, countInsertsPerTable(dumpSql));
  check('E backup verification: row count per table == INSERTs in the export',
    problems.length === 0 && live.get('chunks') === 3 && live.get('d1_migrations') === MIGRATIONS.length, problems.join('; ') || JSON.stringify([...live]));
  const restoreFile = join(VERIFY_DIR, 'backup-e.restore.sql');
  writeFileSync(restoreFile, buildRestoreSql(schemaRows, dumpSql));
  const restoreSql = readFileSync(restoreFile, 'utf8');
  check('E restore script recreates the contentless FTS keyed by seq', /content\s*=\s*''/.test(restoreSql) && restoreSql.includes('SELECT seq, title, category'), '');

  // Change the DB after the backup: delete, insert, update, drop a trigger.
  await d1Exec(persist, "DELETE FROM chunks WHERE id = 'vidFoxt001:0'");
  await d1Exec(persist, `INSERT INTO chunks (id, video_id, title, kind, text, embed_text, vec_int8, content_hash, updated_at) VALUES ('vidEcho001:9', 'vidEcho001', 'T', 'chapter', 'after backup marmalade', 'x', X'${vecHex('e9')}', 'h', 1)`);
  await d1Exec(persist, "UPDATE chunks SET embed_key = 'changed' WHERE seq = 10");
  await d1Exec(persist, 'DROP TRIGGER chunks_fts_au');

  const rs = await runWrangler(['d1', 'execute', DB_NAME, ...d1Args(persist), '-y', `--file=${restoreFile}`]);
  check('E restore script runs on the changed, migrated DB', rs.code === 0, rs.code === 0 ? '' : (rs.stderr || rs.stdout).slice(-600));
  if (rs.code !== 0) return;

  const got = await q(persist, 'SELECT seq, id, embed_key, length(vec_int8) AS vl FROM chunks ORDER BY seq');
  check('E restored chunks: same seq values, ids and embed_key (incl. NULL), vectors intact',
    JSON.stringify(got.map((r) => [r.seq, r.id, r.embed_key, r.vl])) === JSON.stringify(rows.map((r) => [r.seq, r.id, r.key, 768])),
    JSON.stringify(got.map((r) => [r.seq, r.id, r.embed_key && r.embed_key.slice(0, 4), r.vl])));
  const cols = (await q(persist, 'PRAGMA table_info(chunks)')).map((r) => r.name);
  const counts = (await q(persist, "SELECT (SELECT COUNT(*) FROM video_meta) AS m, (SELECT COUNT(*) FROM kb_entries) AS k, (SELECT COUNT(*) FROM kb_profile) AS p, (SELECT COUNT(*) FROM d1_migrations) AS mig"))[0];
  check('E restored schema: chunks has seq PK + embed_key; other tables and d1_migrations (one row per migration) back',
    cols[0] === 'seq' && cols.includes('embed_key') && counts.m === 2 && counts.k === 1 && counts.p === 1 && counts.mig === MIGRATIONS.length, `${cols.join(',')} ${JSON.stringify(counts)}`);
  const triggers = (await q(persist, "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")).map((r) => r.name);
  check('E restored triggers (chunks_fts_ad, _ai, _au)', triggers.join(',') === 'chunks_fts_ad,chunks_fts_ai,chunks_fts_au', triggers.join(','));
  const ftsSql = await scalar(persist, "SELECT sql FROM sqlite_master WHERE name = 'chunks_fts'");
  check('E restored chunks_fts is the contentless FTS5 table', /fts5/i.test(ftsSql) && /content\s*=\s*''/.test(ftsSql), ftsSql);
  const m1 = await ftsMatch('saxophones');
  const m2 = await ftsMatch('swales');
  const m3 = await ftsMatch('jazz');
  const m4 = await ftsMatch('marmalade');
  check('E FTS MATCH after restore: text and tag terms map back to the right seq; post-backup row gone',
    m1.join(',') === 'vidEcho001:0' && m2.join(',') === 'vidFoxt001:0' && m3.join(',') === 'vidEcho001:0' && m4.length === 0,
    `sax=${m1} swales=${m2} jazz=${m3} marmalade=${m4}`);
  await d1Exec(persist, "UPDATE chunks SET text = 'now about theremins' WHERE seq = 20");
  await d1Exec(persist, "DELETE FROM chunks WHERE seq = 35");
  const m5 = await ftsMatch('theremins');
  const m6 = await ftsMatch('embouchure');
  const m7 = await ftsMatch('swales');
  check('E triggers work after restore (update re-indexes, delete removes)', m5.join(',') === 'vidEcho001:1' && m6.length === 0 && m7.length === 0, `new=${m5} old=${m6} deleted=${m7}`);
  const integ = await runWrangler(['d1', 'execute', DB_NAME, ...d1Args(persist), '-y', "--command=INSERT INTO chunks_fts(chunks_fts, rank) VALUES('integrity-check', 0)"]);
  check('E FTS5 integrity-check passes after restore + trigger writes', integ.code === 0, integ.code === 0 ? '' : (integ.stderr || integ.stdout).slice(-300));
  const again = await runWrangler(['d1', 'migrations', 'apply', DB_NAME, ...d1Args(persist)]);
  check('E restored DB needs no migrations (d1_migrations restored)', again.code === 0 && /No migrations to apply/i.test(again.stdout + again.stderr), (again.stdout + again.stderr).trim().split('\n').slice(-1)[0]);
}

// ---------------------------------------------------------------------------------------------
// Scenario B: fresh database
async function scenarioB() {
  console.log('\n== Scenario B: fresh database ==');
  const persist = join(VERIFY_DIR, 'state-b');
  const apply = await runWrangler(['d1', 'migrations', 'apply', DB_NAME, ...d1Args(persist)]);
  check('B migrations apply on an empty DB', apply.code === 0, apply.code === 0 ? '' : (apply.stderr + apply.stdout).slice(-600));
  if (apply.code !== 0) return null;
  const tables = (await q(persist, "SELECT name FROM sqlite_master WHERE type IN ('table') AND name IN ('chunks','chunks_fts','video_meta','kb_entries','kb_profile','worker_state','d1_migrations') ORDER BY name")).map((r) => r.name);
  check('B all tables exist', tables.length === 7, tables.join(','));
  const applied = await scalar(persist, 'SELECT COUNT(*) AS n FROM d1_migrations');
  const triggers = await scalar(persist, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'");
  const cols = (await q(persist, 'PRAGMA table_info(chunks)')).map((r) => r.name);
  check(`B ${MIGRATIONS.length} migrations recorded, 3 triggers, chunks has seq + embed_key`, applied === MIGRATIONS.length && triggers === 3 && cols[0] === 'seq' && cols.includes('embed_key'), `applied=${applied} triggers=${triggers}`);
  const again = await runWrangler(['d1', 'migrations', 'apply', DB_NAME, ...d1Args(persist)]);
  check('B re-running migrations apply is a no-op', again.code === 0 && /No migrations to apply/i.test(again.stdout + again.stderr), (again.stdout + again.stderr).trim().split('\n').slice(-1)[0]);
  return persist;
}

// ---------------------------------------------------------------------------------------------
// Scenario C + D: the Worker on workerd
function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

let devChild = null;
let devLog = '';
async function startDev(persist, key) {
  const port = await freePort();
  devChild = spawnWrangler([
    'dev', '--local', '-c', CONFIG, '--persist-to', persist, '--ip', '127.0.0.1', '--port', String(port),
    '--var', `RAG_API_KEY:${key}`, '--show-interactive-dev-session=false', '--log-level', 'warn',
  ]);
  devChild.stdout.on('data', (d) => (devLog += d));
  devChild.stderr.on('data', (d) => (devLog += d));
  note(`wrangler dev started, PID ${devChild.pid}, port ${port}`);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (devChild.exitCode !== null) throw new Error(`wrangler dev exited early:\n${devLog.slice(-1500)}`);
    try {
      const r = await fetch(`${base}/health`);
      if (r.status === 401 || r.status === 200) return base;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev did not become ready:\n${devLog.slice(-1500)}`);
}
function stopDev() {
  if (devChild && devChild.exitCode === null) {
    killTree(devChild.pid);
  }
}

function chunk(videoId, i, text, extra = {}) {
  return {
    id: `${videoId}:${i}`,
    kind: i === 0 ? 'overview' : 'chapter',
    startSec: i * 30,
    endSec: i * 30 + 29,
    text,
    vecInt8B64: vecB64(`${videoId}:${i}`),
    ...extra,
  };
}

async function scenarioC(persist) {
  console.log('\n== Scenario C: Worker on workerd (wrangler dev --local) ==');
  KW = floatVec('keyword-only-probe');
  const key = randomBytes(24).toString('base64url'); // throwaway test key, never stored
  const base = await startDev(persist, key);
  const auth = { Authorization: `Bearer ${key}` };
  const call = async (method, path, body, headers = {}) => {
    const init = { method, headers: { ...auth, ...headers } };
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      init.headers['Content-Type'] = 'application/json';
    }
    const t0 = performance.now();
    const res = await fetch(base + path, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text, headers: res.headers, ms: Math.round(performance.now() - t0) };
  };

  // auth + origin
  const noAuth = await fetch(`${base}/health`);
  check('C /health without Authorization -> 401', noAuth.status === 401, String(noAuth.status));
  const wrong = await call('GET', '/health', undefined, { Authorization: 'Bearer wrong-key' });
  check('C /health with a wrong key -> 401', wrong.status === 401, String(wrong.status));
  const h0 = await call('GET', '/health');
  check('C /health ok on empty DB, expectedDims 768', h0.status === 200 && h0.json?.ok && h0.json.chunkCount === 0 && h0.json.expectedDims === 768 && h0.json.embeddingModel === MODEL, h0.text.slice(0, 200));
  const web = await call('GET', '/health', undefined, { Origin: 'https://evil.example.com' });
  check('C web Origin -> 403', web.status === 403, String(web.status));
  const extOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const ext = await call('GET', '/health', undefined, { Origin: extOrigin });
  check('C chrome-extension Origin -> 200 with matching CORS header', ext.status === 200 && ext.headers.get('access-control-allow-origin') === extOrigin, `${ext.status} ${ext.headers.get('access-control-allow-origin')}`);
  const pre = await fetch(`${base}/search`, { method: 'OPTIONS', headers: { Origin: extOrigin } });
  check('C CORS preflight from extension -> 204', pre.status === 204, String(pre.status));
  const nf = await call('GET', '/nope');
  check('C unknown route -> 404', nf.status === 404, String(nf.status));

  // index two videos
  const A = 'vidAlpha01';
  const B = 'vidBravo02';
  const idxA = await call('POST', '/index', {
    videoId: A, title: 'Alpha tech talk', channelName: 'Chan A', contentHash: 'a1', embeddingModel: MODEL,
    chunks: [
      chunk(A, 0, 'Overview of the alpha talk about computing.', { category: 'Tech / AI', tags: ['ml', 'Transformers'], entityTypes: ['company'] }),
      chunk(A, 1, 'Attention heads and transformers explained.', { category: 'Tech / AI', tags: ['ml'] }),
      chunk(A, 2, 'A quantum lattice cryptography segment.', { category: 'Tech / AI', tags: ['crypto'], entityTypes: ['algorithm'] }),
      chunk(A, 3, 'Questions from the audience about hardware.', { category: 'Tech / AI', tags: ['hardware'] }),
    ],
  });
  check('C /index video A (precomputed vecInt8B64)', idxA.status === 200 && idxA.json?.ok && idxA.json.chunkCount === 4 && idxA.json.skipped === false, idxA.text.slice(0, 200));
  const idxB = await call('POST', '/index', {
    videoId: B, title: 'Bravo cooking', channelName: 'Chan B', contentHash: 'b1',
    chunks: [
      chunk(B, 0, 'Braising short ribs with gremolata.', { category: 'Cooking', tags: ['beef'] }),
      chunk(B, 1, 'Plating and the quantum of salt.', { category: 'Cooking', tags: ['salt'] }),
    ],
  });
  check('C /index video B', idxB.status === 200 && idxB.json?.chunkCount === 2, idxB.text.slice(0, 200));
  const same = await call('POST', '/index', { videoId: B, contentHash: 'b1', chunks: [chunk(B, 0, 'x')] });
  check('C /index same contentHash -> skipped', same.status === 200 && same.json?.skipped === true, same.text.slice(0, 120));
  const h1 = await call('GET', '/health');
  check('C /health counts after indexing (2 videos, 6 chunks)', h1.json?.videoCount === 2 && h1.json?.chunkCount === 6 && h1.json?.dims === 768, `${h1.json?.videoCount}/${h1.json?.chunkCount}`);
  const lim = await call('GET', '/limits');
  check('C /limits: D1 size from meta.size_after, row counts, AI counter table present, no neurons claimed',
    lim.status === 200 && lim.json?.d1?.videoCount === 2 && lim.json.d1.chunkCount === 6 &&
      typeof lim.json.d1.sizeBytes === 'number' && lim.json.d1.sizeBytes > 0 &&
      lim.json.workersAi?.counterAvailable === true && lim.json.workersAi.neuronsReported === false,
    lim.text.slice(0, 300));

  // search
  const qv = floatVec(`${A}:2`); // exactly chunk A:2's direction
  const s1 = await call('POST', '/search', { query: 'quantum lattice', queryVector: qv, topK: 5 });
  const top = s1.json?.hits?.[0];
  check('C /search queryVector + keyword: top hit A:2 with vectorRank 1 and keywordRank 1',
    s1.status === 200 && top?.chunk?.id === `${A}:2` && top.vectorRank === 1 && top.keywordRank === 1 && top.similarity > 0.99,
    top ? `${top.chunk.id} v=${top.vectorRank} k=${top.keywordRank} sim=${top.similarity} score=${top.score}` : s1.text.slice(0, 200));
  const bHit = s1.json?.hits?.find((h) => h.chunk.id === `${B}:1`);
  check('C /search keyword-only hit (B:1 "quantum") has vectorRank null', bHit && bHit.vectorRank === null && bHit.keywordRank >= 1, bHit ? `k=${bHit.keywordRank}` : 'missing');
  check('C /search hit carries text/tags/category', top?.chunk?.text?.includes('lattice') && top.chunk.tags?.[0] === 'crypto' && top.chunk.category === 'Tech / AI');
  const s2 = await call('POST', '/search', { query: 'nothingmatcheshere', queryVector: floatVec(`${A}:1`) });
  check('C /search dense-only hit (no keyword match)', s2.json?.hits?.[0]?.chunk?.id === `${A}:1` && s2.json.hits[0].keywordRank === null, JSON.stringify(s2.json?.hits?.map((h) => h.chunk.id)));
  const fCat = await call('POST', '/search', { query: 'quantum', queryVector: qv, filters: { category: 'tech' } });
  check('C filter category "tech" (hierarchical parent) excludes Cooking', fCat.json?.hits?.length > 0 && fCat.json.hits.every((h) => h.chunk.videoId === A), JSON.stringify(fCat.json?.hits?.map((h) => h.chunk.id)));
  const fCook = await call('POST', '/search', { query: 'quantum', queryVector: qv, filters: { category: 'Cooking' } });
  check('C filter category "Cooking" applies to both branches', fCook.json?.hits?.length === 1 && fCook.json.hits[0].chunk.id === `${B}:1`, JSON.stringify(fCook.json?.hits?.map((h) => h.chunk.id)));
  const fTag = await call('POST', '/search', { query: 'transformers attention', queryVector: floatVec(`${A}:0`), filters: { tag: 'transformers' } });
  check('C filter tag (case-insensitive) -> only A:0', fTag.json?.hits?.length === 1 && fTag.json.hits[0].chunk.id === `${A}:0`, JSON.stringify(fTag.json?.hits?.map((h) => h.chunk.id)));
  const fEnt = await call('POST', '/search', { query: 'quantum', queryVector: qv, filters: { entityType: 'algorithm' } });
  check('C filter entityType -> only A:2', fEnt.json?.hits?.length === 1 && fEnt.json.hits[0].chunk.id === `${A}:2`, JSON.stringify(fEnt.json?.hits?.map((h) => h.chunk.id)));
  const bad = await call('POST', '/search', { query: 'x', queryVector: [1, 2, 3] });
  check('C queryVector of wrong dimension -> 400', bad.status === 400, String(bad.status));
  const badVec = await call('POST', '/index', { videoId: 'vidBadVec1', contentHash: 'z', chunks: [{ id: 'vidBadVec1:0', kind: 'chapter', text: 't', vecInt8B64: Buffer.alloc(384).toString('base64') }] });
  check('C vecInt8B64 of wrong dimension -> 400', badVec.status === 400, String(badVec.status));
  const ftsOps = await call('POST', '/search', { query: 'NEAR( "quantum" OR * ) AND -', queryVector: qv });
  check('C FTS operator soup does not error', ftsOps.status === 200, String(ftsOps.status));

  // re-index replaces atomically
  const re = await call('POST', '/index', {
    videoId: A, title: 'Alpha tech talk v2', contentHash: 'a2',
    chunks: [chunk(A, 0, 'Rewritten overview mentioning zeppelins.'), chunk(A, 5, 'A new chapter about gliders.')],
  });
  const gone = await call('POST', '/search', { query: 'lattice', queryVector: KW, topK: 5 });
  const zep = await call('POST', '/search', { query: 'zeppelins', queryVector: KW });
  check('C re-index replaces chunks (old FTS terms gone, new ones found)',
    re.json?.chunkCount === 2 && gone.json?.hits?.length === 0 && zep.json?.hits?.[0]?.chunk?.id === `${A}:0`,
    `old=${gone.json?.hits?.length} new=${zep.json?.hits?.[0]?.chunk?.id}`);

  // The chunk-id prefix collision that used to be reachable through the API (video "vidAlpha01:x"
  // owning "vidAlpha01:x:0") is closed: VIDEO_ID_RE rejects ':' (and '.', '/', spaces) in videoId.
  const X = `${A}:x`;
  const idxX = await call('POST', '/index', { videoId: X, contentHash: 'x1', chunks: [chunk(X, 0, 'Prefix collision owner.')] });
  const badIds = await Promise.all(['../etc', 'a.b.c.d', 'abc'].map((v) => call('POST', '/index', { videoId: v, contentHash: 'z', chunks: [chunk(v, 0, 'no')] })));
  check('C videoId outside [A-Za-z0-9_-]{4,32} (":", "..", ".", too short) -> 400 on /index',
    idxX.status === 400 && badIds.every((r) => r.status === 400), `${idxX.status} ${badIds.map((r) => r.status).join(',')}`);
  // atomicity: make the batch fail on its 2nd insert. A row owned by another video but carrying the
  // id "vidAlpha01:7" is written straight into D1 (no API path can create it any more); re-indexing
  // vidAlpha01 with that chunk id then hits UNIQUE(id) after the DELETE already ran inside the batch.
  const O = 'vidOther01';
  await d1Exec(persist,
    `INSERT INTO video_meta (video_id, content_hash, embedding_model, chunk_count, updated_at) VALUES ('${O}', 'o1', '${MODEL}', 1, 1); ` +
    `INSERT INTO chunks (id, video_id, title, kind, text, embed_text, vec_int8, content_hash, updated_at) VALUES ('${A}:7', '${O}', 'Other', 'chapter', 'collision owner row', 'x', X'${vecHex('o')}', 'o1', 1);`);
  const fail = await call('POST', '/index', {
    videoId: A, contentHash: 'a3',
    chunks: [chunk(A, 6, 'Should never become visible kumquat.'), chunk(A, 7, 'collides')],
  });
  const afterFail = await call('POST', '/search', { query: 'zeppelins gliders kumquat', topK: 10, queryVector: KW });
  const ids = (afterFail.json?.hits ?? []).map((h) => h.chunk.id).sort();
  check('C re-index that fails mid-batch rolls back (old chunks intact, nothing partial)',
    fail.status === 500 && ids.join(',') === `${A}:0,${A}:5`,
    `collision=${fail.status} ${fail.json?.error ?? ''} visible=${ids.join(',')}`);
  const hAfterFail = await call('GET', '/health');
  check('C counts unchanged by failed re-index', hAfterFail.json?.chunkCount === 5, String(hAfterFail.json?.chunkCount)); // A:2 + B:2 + O:1

  // delete
  const del = await call('DELETE', `/video/${B}`);
  const afterDel = await call('POST', '/search', { query: 'gremolata salt braising', topK: 10, queryVector: KW });
  const h2 = await call('GET', '/health');
  check('C DELETE /video removes chunks (search + health)', del.json?.ok && afterDel.json?.hits?.length === 0 && h2.json?.chunkCount === 3 && h2.json?.videoCount === 2, `hits=${afterDel.json?.hits?.length} chunks=${h2.json?.chunkCount}`);

  // caps
  const bigSearch = await call('POST', '/search', { query: 'a'.repeat(70 * 1024) });
  check('C /search body > 64 KB -> 413', bigSearch.status === 413, String(bigSearch.status));
  const tooMany = await call('POST', '/index', { videoId: 'vidMany001', contentHash: 'm', chunks: Array.from({ length: 1001 }, (_, i) => ({ id: `vidMany001:${i}`, kind: 'chapter', text: 't' })) });
  check('C /index with 1001 chunks -> 413', tooMany.status === 413, String(tooMany.status));
  const bigBody = await call('POST', '/index', `{"videoId":"vidBig0001","contentHash":"h","chunks":[],"pad":"${'p'.repeat(MAX_WRITE_BODY)}"}`);
  check('C /index body > 10 MB -> 413', bigBody.status === 413, String(bigBody.status));
  const pushMany = await call('POST', '/sync/push', { entries: Array.from({ length: 26 }, (_, i) => ({ videoId: `v${i}`, contentHash: 'h', entry: {} })) });
  check('C /sync/push with 26 entries -> 413', pushMany.status === 413, String(pushMany.status));
  const badJson = await call('POST', '/index', '{not json');
  check('C invalid JSON -> 400', badJson.status === 400, String(badJson.status));

  // sync push/pull round trip with indexing
  const push = await call('POST', '/sync/push', {
    entries: [{ videoId: 'vidSync001', contentHash: 's1', entry: { videoId: 'vidSync001', title: 'Synced', updatedAt: 1000 }, chunks: [chunk('vidSync001', 0, 'Synced chunk about armadillos.')] }],
    profile: { a: 1 }, backupToGithub: false,
  });
  const pull = await call('GET', '/sync/pull?limit=10');
  const arm = await call('POST', '/search', { query: 'armadillos', queryVector: KW });
  check('C /sync/push indexes + /sync/pull pages', push.json?.indexedCount === 1 && pull.json?.entries?.length === 1 && pull.json.nextCursor === null && arm.json?.hits?.[0]?.chunk?.id === 'vidSync001:0',
    `indexed=${push.json?.indexedCount} pulled=${pull.json?.entries?.length}`);

  return { call };
}

async function scenarioD(call) {
  console.log('\n== Scenario D: 1,000-chunk video in one db.batch ==');
  const D = 'vidDelta01';
  const vec = vecB64('d-shared');
  const build = (n, chars, hash, withEmbed = false) => {
    const filler = 'lorem ipsum dolor sit amet consectetur '.repeat(Math.ceil(chars / 39) + 1);
    return JSON.stringify({
      videoId: D, title: 'Delta big video', channelName: 'Chan D', contentHash: hash,
      chunks: Array.from({ length: n }, (_, i) => {
        const marker = `deltamarker${i} `;
        const text = (marker + filler).slice(0, chars);
        return { id: `${D}:${i}`, kind: 'transcript', startSec: i, endSec: i + 1, category: 'Big', tags: ['bulk'], text, ...(withEmbed ? { embedText: text } : {}), vecInt8B64: vec };
      }),
    });
  };
  const attempt = async (label, n, chars, opts = {}) => {
    const body = build(n, chars, `${label}-${n}-${chars}`, opts.withEmbed);
    const bytes = Buffer.byteLength(body);
    const r = await call('POST', '/index', body);
    const ok = r.status === 200 && r.json?.chunkCount === n;
    const line = `${label}: ${n} chunks x ${chars} chars${opts.withEmbed ? ' (+embedText)' : ''}, body ${(bytes / 1048576).toFixed(2)} MiB -> HTTP ${r.status} in ${r.ms} ms${ok ? '' : ` ${r.text.slice(0, 200)}`}`;
    note(line);
    return { ok, status: r.status, ms: r.ms, bytes, error: r.json?.error };
  };

  const small = await attempt('D1 small', 1000, 200);
  check('D 1,000 small chunks (200 chars) in one batch', small.ok, `${small.ms} ms`);

  const capBytes = Buffer.byteLength(build(1000, 16000, 'probe'));
  const full = await attempt('D2 caps', 1000, 16000);
  check('D 1,000 x 16,000 chars is impossible through /index: body exceeds the 10 MiB cap -> 413', full.status === 413, `${(capBytes / 1048576).toFixed(2)} MiB`);

  // largest text per chunk that still fits 1,000 chunks under the cap
  const per = (chars) => Buffer.byteLength(build(1000, chars, 'probe'));
  let lo = 200;
  let hi = 16000;
  while (hi - lo > 50) {
    const mid = Math.floor((lo + hi) / 2);
    if (per(mid) <= MAX_WRITE_BODY) lo = mid;
    else hi = mid;
  }
  const maxChars1000 = lo;
  const big = await attempt('D3 max-body 1000', 1000, maxChars1000);
  check(`D 1,000 chunks x ${maxChars1000} chars (largest under the body cap) in one batch`, big.ok, `${big.ms} ms, ${(big.bytes / 1048576).toFixed(2)} MiB`);

  // largest count of full-size (16,000 char) chunks under the cap
  let nLo = 1;
  let nHi = 1000;
  while (nLo < nHi) {
    const mid = Math.ceil((nLo + nHi) / 2);
    if (Buffer.byteLength(build(mid, 16000, 'probe')) <= MAX_WRITE_BODY) nLo = mid;
    else nHi = mid - 1;
  }
  const maxN16k = nLo;
  const big16 = await attempt('D4 max-body 16k', maxN16k, 16000);
  check(`D ${maxN16k} chunks x 16,000 chars (largest count under the body cap) in one batch`, big16.ok, `${big16.ms} ms`);

  // embedText supplied separately halves what fits; stored size per row doubles either way
  const nEmbed = Math.floor(maxN16k / 2) - 5;
  const bigE = await attempt('D5 text+embedText', nEmbed, 16000, { withEmbed: true });
  check(`D ${nEmbed} chunks x (16,000 text + 16,000 embedText) in one batch`, bigE.ok, `${bigE.ms} ms`);

  // whatever survived last must be searchable and countable
  const h = await call('GET', '/health');
  const s = await call('POST', '/search', { query: `deltamarker${nEmbed - 1}`, topK: 3, queryVector: KW });
  check('D last big video is fully searchable after the batch', s.json?.hits?.[0]?.chunk?.id === `${D}:${nEmbed - 1}` && h.json?.chunkCount >= nEmbed, `chunkCount=${h.json?.chunkCount}`);
  const del = await call('DELETE', `/video/${D}`);
  note(`D delete of the ${nEmbed}-chunk video: HTTP ${del.status} in ${del.ms} ms`);
  return { maxChars1000, maxN16k };
}

// ---------------------------------------------------------------------------------------------
async function postStopChecks(persist) {
  console.log('\n== After wrangler dev stopped: direct D1 checks on the Worker DB ==');
  const bravo = await scalar(persist, "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'gremolata OR braising'");
  const bravoChunks = await scalar(persist, "SELECT COUNT(*) AS n FROM chunks WHERE video_id = 'vidBravo02'");
  check('C/D deleted video has no FTS rows and no chunks left', bravo === 0 && bravoChunks === 0, `fts=${bravo} chunks=${bravoChunks}`);
  const delta = await scalar(persist, "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'deltamarker0'");
  check('D deleted big video has no FTS rows', delta === 0, String(delta));
  const counts = (await q(persist, 'SELECT COUNT(*) AS n, COUNT(DISTINCT seq) AS s FROM chunks'))[0];
  const ftsAll = await scalar(persist, "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'chunk OR overview OR chapter OR zeppelins OR gliders OR collision'");
  note(`remaining chunks=${counts.n}, FTS rows matching their words=${ftsAll}`);
  const integ = await runWrangler(['d1', 'execute', DB_NAME, ...d1Args(persist), '-y', "--command=INSERT INTO chunks_fts(chunks_fts, rank) VALUES('integrity-check', 0)"]);
  check('C/D FTS5 integrity-check passes after all Worker writes', integ.code === 0, integ.code === 0 ? '' : (integ.stderr || integ.stdout).slice(-300));
  const keys = await scalar(persist, 'SELECT COUNT(*) AS n FROM chunks WHERE embed_key IS NOT NULL');
  check('C client-supplied vectors stored with embed_key NULL (never reused)', keys === 0, String(keys));
}

// ---------------------------------------------------------------------------------------------
async function main() {
  const t0 = Date.now();
  const w = resolveWrangler();
  console.log(`wrangler ${w.version} (${w.bin})`);
  rmSync(VERIFY_DIR, { recursive: true, force: true });
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeConfig();
  if (!existsSync(FIXTURE_SCHEMA)) throw new Error(`missing fixture ${FIXTURE_SCHEMA}`);

  try {
    await scenarioA();
  } catch (err) {
    check('Scenario A ran to completion', false, String(err.message || err).slice(0, 500));
  }
  try {
    await scenarioE();
  } catch (err) {
    check('Scenario E ran to completion', false, String(err.message || err).slice(0, 500));
  }
  let persistB = null;
  try {
    persistB = await scenarioB();
  } catch (err) {
    check('Scenario B ran to completion', false, String(err.message || err).slice(0, 500));
  }
  if (persistB) {
    try {
      const { call } = await scenarioC(persistB);
      if (!SKIP_LARGE) await scenarioD(call);
    } catch (err) {
      check('Scenario C/D ran to completion', false, String(err.message || err).slice(0, 800));
    } finally {
      stopDev();
      await new Promise((r) => setTimeout(r, 1500));
    }
    const pid = devChild?.pid;
    if (pid) {
      const stillThere = (() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })();
      check('wrangler dev process stopped', !stillThere, `PID ${pid}`);
    }
    try {
      await postStopChecks(persistB);
    } catch (err) {
      check('post-stop checks ran', false, String(err.message || err).slice(0, 500));
    }
  }
  if (/error/i.test(devLog)) {
    const errLines = devLog.split('\n').filter((l) => /error|exception/i.test(l)).slice(0, 8);
    if (errLines.length) note(`wrangler dev log error lines (expected for the deliberate 500):\n      ${errLines.join('\n      ')}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n================ SUMMARY ================');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `  (${r.detail})`}`);
  console.log(`\n${results.length - failed.length}/${results.length} passed in ${Math.round((Date.now() - t0) / 1000)} s`);
  process.exitCode = failed.length ? 1 : 0;
}

process.on('SIGINT', () => {
  stopDev();
  process.exit(130);
});
main().catch((err) => {
  stopDev();
  console.error(err);
  process.exit(1);
});
