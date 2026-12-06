-- Migration 0001: initial ChapterMind D1 schema (Hybrid FTS5 + int8 Vector Store).
-- Identical in SQL to the schema.sql that shipped before migrations existed. A database created
-- from that file already has these tables: mark this migration as applied instead of re-running it
-- (see README.md, "Upgrading an existing database").
-- Apply all migrations with: npm run db:migrate:remote (wrangler d1 migrations apply ... --remote)

CREATE TABLE IF NOT EXISTS video_meta (
  video_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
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
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_video ON chunks(video_id);
CREATE INDEX IF NOT EXISTS idx_chunks_category ON chunks(category);

-- Standalone FTS5 table kept in sync on /index and /video/:id delete
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED,
  video_id UNINDEXED,
  title,
  category,
  tags,
  text,
  tokenize = 'porter unicode61'
);

-- Unified Cloud Sync tables (instant cross-browser KB + Profile sync)
CREATE TABLE IF NOT EXISTS kb_entries (
  video_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  trashed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kb_entries_updated ON kb_entries(updated_at);

CREATE TABLE IF NOT EXISTS kb_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  profile_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
