-- Owner-only shared settings and active tasks. Keep deletion timestamps so an
-- older device coming back online cannot resurrect a removed grocery or timer.
CREATE TABLE IF NOT EXISTS continuity (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL CHECK(json_valid(value)),
  updated_at INTEGER NOT NULL CHECK(updated_at > 0)
) WITHOUT ROWID;
