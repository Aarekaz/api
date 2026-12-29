-- A new save and its background job land together. Existing links are not backfilled.
-- Source objects stay in the private bucket and are never returned by a link API.
CREATE TABLE IF NOT EXISTS article_imports (
  document_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','ready','warning')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  original_key TEXT,
  source_key TEXT,
  body_hash TEXT
);
CREATE INDEX IF NOT EXISTS article_imports_due ON article_imports(next_at);
