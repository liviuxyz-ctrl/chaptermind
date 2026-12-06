-- Migration 0004: worker_state, a small key/value table for Worker bookkeeping.
--
-- Key in use: 'vectorize_last_write_at' = time (ms since epoch) of the last upsert or delete this
-- Worker sent to the optional Vectorize index (index, re-index, delete, backfill). Vectorize applies
-- mutations asynchronously, minutes later; while that write is settling, /search uses the D1 dense
-- scan (see README.md, "Vectorize (optional)"). Without a VECTORIZE binding the table stays empty.

CREATE TABLE IF NOT EXISTS worker_state (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
