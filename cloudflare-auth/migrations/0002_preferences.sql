-- One shared database. No free-form settings blob, provider keys or session tokens.
CREATE TABLE preferences (
  owner_id TEXT NOT NULL PRIMARY KEY,
  theme TEXT NOT NULL CHECK (theme IN ('system', 'dark', 'light')),
  target_wpm INTEGER NOT NULL CHECK (typeof(target_wpm) = 'integer' AND target_wpm BETWEEN 120 AND 280)
);
