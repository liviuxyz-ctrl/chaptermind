-- Migration 0002
--
-- 1. chunks gets a stable INTEGER PRIMARY KEY (`seq`). The implicit rowid of a table with a TEXT
--    primary key may change on VACUUM, so it cannot key an FTS index. `id` stays unique.
-- 2. chunks.embed_key = sha256(model + "\n" + exact text sent to Workers AI), hex. Re-indexing a
--    video reuses the stored vector of any chunk whose embed_key is unchanged (R-10). NULL for rows
--    written before this migration and for client-supplied vectors: those are never reused.
-- 3. chunks_fts becomes a contentless FTS5 table keyed by chunks.seq and maintained by triggers,
--    so it can no longer drift from chunks (R-20). Deletes go through the FTS5 'delete' command
--    (rowid lookup) instead of a full scan on an UNINDEXED column.
--
-- Rebuilding chunks keeps every row; chunks_fts is repopulated from chunks at the end.

CREATE TABLE chunks_v2 (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  video_id TEXT NOT NULL,
  title TEXT NOT NULL,
  channel_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  start_sec INTEGER NOT NULL DEFAULT 0,
  end_sec INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  entity_types_json TEXT NOT NULL DEFAULT '[]',
  text TEXT NOT NULL,
  embed_text TEXT NOT NULL,
  vec_int8 BLOB NOT NULL,
  dims INTEGER NOT NULL DEFAULT 768,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  embed_key TEXT
);

INSERT INTO chunks_v2 (
  id, video_id, title, channel_name, kind, start_sec, end_sec, category, tags_json,
  entity_types_json, text, embed_text, vec_int8, dims, content_hash, updated_at
)
SELECT
  id, video_id, title, channel_name, kind, start_sec, end_sec, category, tags_json,
  entity_types_json, text, embed_text, vec_int8, dims, content_hash, updated_at
FROM chunks;

DROP TABLE chunks;
ALTER TABLE chunks_v2 RENAME TO chunks;

CREATE INDEX IF NOT EXISTS idx_chunks_video ON chunks(video_id);
CREATE INDEX IF NOT EXISTS idx_chunks_category ON chunks(category);

DROP TABLE IF EXISTS chunks_fts;

CREATE VIRTUAL TABLE chunks_fts USING fts5(
  title,
  category,
  tags,
  text,
  content = '',
  tokenize = 'porter unicode61'
);

-- The tags column is the space-joined tags_json array. The same expression is used for insert and
-- delete, so the FTS5 'delete' command always receives exactly the values that were indexed.
CREATE TRIGGER chunks_fts_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts (rowid, title, category, tags, text)
  VALUES (
    NEW.seq, NEW.title, NEW.category,
    coalesce((SELECT group_concat(value, ' ') FROM json_each(CASE WHEN json_valid(NEW.tags_json) THEN NEW.tags_json ELSE '[]' END)), ''),
    NEW.text
  );
END;

CREATE TRIGGER chunks_fts_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts (chunks_fts, rowid, title, category, tags, text)
  VALUES (
    'delete', OLD.seq, OLD.title, OLD.category,
    coalesce((SELECT group_concat(value, ' ') FROM json_each(CASE WHEN json_valid(OLD.tags_json) THEN OLD.tags_json ELSE '[]' END)), ''),
    OLD.text
  );
END;

CREATE TRIGGER chunks_fts_au AFTER UPDATE OF seq, title, category, tags_json, text ON chunks BEGIN
  INSERT INTO chunks_fts (chunks_fts, rowid, title, category, tags, text)
  VALUES (
    'delete', OLD.seq, OLD.title, OLD.category,
    coalesce((SELECT group_concat(value, ' ') FROM json_each(CASE WHEN json_valid(OLD.tags_json) THEN OLD.tags_json ELSE '[]' END)), ''),
    OLD.text
  );
  INSERT INTO chunks_fts (rowid, title, category, tags, text)
  VALUES (
    NEW.seq, NEW.title, NEW.category,
    coalesce((SELECT group_concat(value, ' ') FROM json_each(CASE WHEN json_valid(NEW.tags_json) THEN NEW.tags_json ELSE '[]' END)), ''),
    NEW.text
  );
END;

INSERT INTO chunks_fts (rowid, title, category, tags, text)
SELECT
  seq, title, category,
  coalesce((SELECT group_concat(value, ' ') FROM json_each(CASE WHEN json_valid(tags_json) THEN tags_json ELSE '[]' END)), ''),
  text
FROM chunks;
