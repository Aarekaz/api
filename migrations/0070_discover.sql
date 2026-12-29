-- Candidates are public metadata. Only a deliberate open or save can create
-- a private document. Impressions never add anything to a reading list.
CREATE TABLE IF NOT EXISTS discover_items (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  site TEXT NOT NULL,
  title TEXT NOT NULL,
  topic TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  minutes INTEGER,
  published_at INTEGER,
  imported_at INTEGER NOT NULL,
  author TEXT,
  image_url TEXT
);
CREATE INDEX IF NOT EXISTS discover_site ON discover_items(site, imported_at DESC);

CREATE TABLE IF NOT EXISTS discover_sources (
  url TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  etag TEXT,
  modified TEXT
);

-- No raw scroll trail, user text, device IDs or external analytics.
CREATE TABLE IF NOT EXISTS discover_feedback (
  event_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES discover_items(id),
  action TEXT NOT NULL CHECK(action IN ('view','more','less','save')),
  dwell_ms INTEGER,
  depth REAL,
  opened INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS discover_item_feedback ON discover_feedback(item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS discover_recent ON discover_feedback(created_at DESC);
