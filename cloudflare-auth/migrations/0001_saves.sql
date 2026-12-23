CREATE TABLE saves (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  timestamp_seconds INTEGER NOT NULL CHECK (timestamp_seconds >= 0),
  note TEXT,
  space_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id)
);
CREATE INDEX saves_recent ON saves(owner_id, created_at DESC, id DESC);
