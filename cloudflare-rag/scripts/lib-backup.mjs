// Backup / restore helpers for the ChapterMind D1 database.
//
// `wrangler d1 export` refuses databases that contain virtual tables ("cannot export databases with
// Virtual Tables (fts5)") - verified on local D1 with wrangler 4.171.0, and documented for remote D1.
// chunks_fts is derived data (it is rebuilt from chunks), so the backup exports the real tables with
// `--table` and keeps the rest of the schema (indexes, triggers, the FTS5 table) from sqlite_master.
// buildRestoreSql() turns both into ONE file that `wrangler d1 execute --file` can run to put the
// database back exactly as it was at backup time.

/** SQL that lists the schema objects; run with `d1 execute --json`. */
export const SCHEMA_QUERY =
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid";

const FTS = 'chunks_fts';

function isFtsObject(name) {
  return name === FTS || name.startsWith(`${FTS}_`);
}

/** Real (exportable) tables: everything except the FTS5 table and its shadow tables. */
export function exportableTables(schemaRows) {
  return schemaRows
    .filter((r) => r.type === 'table' && !isFtsObject(r.name) && !/^CREATE\s+VIRTUAL/i.test(r.sql || ''))
    .map((r) => r.name);
}

function sqlIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}
function sqlText(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * One query that returns { t, n } (table name, row count) for every table; run with `d1 execute --json`.
 * A single SELECT over a VALUES list, not a UNION ALL chain: D1 rejects a compound SELECT of six
 * terms ("too many terms in compound SELECT", seen on local D1 once migration 0003 added the sixth
 * table), and that limit does not apply to the rows of a VALUES clause.
 */
export function rowCountQuery(tables) {
  const rows = tables.map((t) => `(${sqlText(t)}, (SELECT count(*) FROM ${sqlIdent(t)}))`).join(', ');
  return `SELECT column1 AS t, column2 AS n FROM (VALUES ${rows})`;
}

/** Rows of rowCountQuery() -> Map(table -> count). */
export function rowCountsFromResults(rows) {
  const out = new Map();
  for (const r of rows ?? []) out.set(String(r.t), Number(r.n));
  return out;
}

/**
 * Split SQL text into statements on ';' outside quoted strings / identifiers and comments, and count
 * the INSERT statements per target table. A value containing "...;\nINSERT INTO ..." is inside a
 * string literal and does not count.
 */
export function countInsertsPerTable(sql) {
  const counts = new Map();
  const finish = (stmt) => {
    const body = stmt.replace(/^(?:\s*--[^\n]*(?:\n|$)|\s*\/\*[\s\S]*?\*\/)*/, '');
    const m = /^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+("(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)/i.exec(body);
    if (!m) return;
    let name = m[1];
    if (name.startsWith('"')) name = name.slice(1, -1).replace(/""/g, '"');
    else if (name.startsWith('`') || name.startsWith('[')) name = name.slice(1, -1);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  let start = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      // quoted: a doubled quote char is an escaped quote and keeps us inside
      i += 1;
      while (i < n) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) i += 2;
          else break;
        } else i += 1;
      }
      i += 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i += 1;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === ';') {
      finish(sql.slice(start, i));
      i += 1;
      start = i;
    } else i += 1;
  }
  finish(sql.slice(start));
  return counts;
}

/**
 * Compare the live row counts taken before the export with the INSERTs in the dump.
 * Returns a list of human-readable mismatches (empty = the dump holds every row).
 */
export function verifyBackupCounts(tables, liveCounts, dumpCounts) {
  const problems = [];
  for (const t of tables) {
    if (!liveCounts.has(t)) {
      problems.push(`${t}: no row count`);
      continue;
    }
    const want = liveCounts.get(t);
    const got = dumpCounts.get(t) ?? 0;
    if (want !== got) problems.push(`${t}: ${want} rows in the database, ${got} in the backup`);
  }
  return problems;
}

function tagsExpr(col) {
  return `coalesce((SELECT group_concat(value, ' ') FROM json_each(CASE WHEN json_valid(${col}) THEN ${col} ELSE '[]' END)), '')`;
}

/**
 * Build a self-contained restore script.
 * @param schemaRows rows of SCHEMA_QUERY captured at backup time
 * @param tablesDump the `wrangler d1 export --table ...` output (CREATE TABLE + INSERTs)
 */
export function buildRestoreSql(schemaRows, tablesDump) {
  const tables = exportableTables(schemaRows);
  const fts = schemaRows.find((r) => r.type === 'table' && r.name === FTS);
  const indexes = schemaRows.filter((r) => r.type === 'index' && !isFtsObject(r.tbl_name));
  const triggers = schemaRows.filter((r) => r.type === 'trigger');
  const chunksSql = schemaRows.find((r) => r.type === 'table' && r.name === 'chunks')?.sql || '';
  const hasSeq = /\bseq\s+INTEGER\s+PRIMARY\s+KEY/i.test(chunksSql);

  // Every object that exists now (possibly from a newer migration) is dropped first. The names to
  // drop include those of the current schema (known migrations) so a half-applied 0002 is cleaned too.
  const dropTriggers = new Set(['chunks_fts_ai', 'chunks_fts_ad', 'chunks_fts_au', ...triggers.map((t) => t.name)]);
  // d1_migrations is always dropped: if the backup predates it, the restored DB must not claim
  // that later migrations were applied.
  // ai_usage_daily (migration 0003) is listed so a backup taken before it does not leave it behind.
  const dropTables = new Set([...tables, 'chunks_v2', 'ai_usage_daily', 'd1_migrations']);
  const out = [
    '-- ChapterMind D1 restore script (generated by cloudflare-rag/scripts/deploy.mjs).',
    '-- Drops the current tables and recreates the database as it was at backup time.',
    ...[...dropTriggers].map((n) => `DROP TRIGGER IF EXISTS "${n}";`),
    `DROP TABLE IF EXISTS ${FTS};`,
    ...[...dropTables].map((n) => `DROP TABLE IF EXISTS "${n}";`),
    '',
    tablesDump.replace(/^PRAGMA defer_foreign_keys=TRUE;\s*/m, '').trim(),
    '',
  ];
  if (fts) {
    out.push(`${fts.sql};`);
    if (hasSeq) {
      // contentless FTS keyed by chunks.seq (migration 0002)
      out.push(`INSERT INTO ${FTS} (rowid, title, category, tags, text) SELECT seq, title, category, ${tagsExpr('tags_json')}, text FROM chunks;`);
    } else {
      // standalone FTS as the pre-migration Worker wrote it
      out.push(`INSERT INTO ${FTS} (chunk_id, video_id, title, category, tags, text) SELECT id, video_id, title, category, ${tagsExpr('tags_json')}, text FROM chunks;`);
    }
  }
  for (const i of indexes) out.push(`${i.sql};`);
  for (const t of triggers) out.push(`${t.sql};`);
  return out.join('\n') + '\n';
}
