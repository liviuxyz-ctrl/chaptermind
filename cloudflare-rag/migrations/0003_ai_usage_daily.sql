-- Migration 0003: per-day counter of Workers AI calls made by this Worker (GET /limits).
-- One row per UTC day. The Worker adds the number of env.AI.run calls of a request with a single
-- upsert after the response; a failed write is logged and never fails the request.
-- Workers AI does not report neurons used to the binding, so only calls are counted here.

CREATE TABLE IF NOT EXISTS ai_usage_daily (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
