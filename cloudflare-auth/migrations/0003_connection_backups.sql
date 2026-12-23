-- One encrypted snapshot per account. No plaintext credentials or recovery keys.
CREATE TABLE connection_backups (
  owner_id TEXT NOT NULL PRIMARY KEY,
  iv TEXT NOT NULL CHECK (length(iv) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 24 AND 49152),
  created_at INTEGER NOT NULL
);
