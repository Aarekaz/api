-- Books: the EPUBs and PDFs read in the app (replacing Apple Books). The files
-- live in the private bucket (R2_PRIVATE, books/...), never the public one, and
-- are read only through the authenticated /v1/books routes.
--   collections_json: JSON array of strings (NULL reads as [])
--   locator:          opaque JSON the app writes (EPUB CFI / Readium locator or {page})
--   position_at:      when the app read that position (last write wins by it)
-- Additive only: four new tables and two nullable columns on highlights.
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  format TEXT NOT NULL CHECK (format IN ('epub', 'pdf')),
  file_key TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  cover_key TEXT,
  language TEXT,
  publisher TEXT,
  published TEXT,
  description TEXT,
  page_count INTEGER,
  shelf_item_id INTEGER,
  collections_json TEXT,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'reading', 'finished')),
  progress REAL NOT NULL DEFAULT 0,
  locator TEXT,
  position_at TEXT,
  position_device TEXT,
  started_at TEXT,
  finished_at TEXT,
  last_opened_at TEXT,
  added_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS books_added ON books (added_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS books_finished ON books (finished_at);

-- A multipart upload in progress: our id, R2's id, what the client promised.
CREATE TABLE IF NOT EXISTS book_uploads (
  id TEXT PRIMARY KEY,
  r2_upload_id TEXT NOT NULL,
  file_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  format TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  part_size INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  book_id TEXT
);

CREATE INDEX IF NOT EXISTS book_uploads_sha256 ON book_uploads (sha256);

-- Each stored part's etag, so completing needs nothing the client forgot.
CREATE TABLE IF NOT EXISTS book_upload_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  etag TEXT NOT NULL,
  size INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);

-- Time spent reading: one row per sitting. A retry of the same sitting (same
-- book, start and device) is the same row.
CREATE TABLE IF NOT EXISTS book_sessions (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  start_progress REAL,
  end_progress REAL,
  device TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (book_id, started_at, device)
);

CREATE INDEX IF NOT EXISTS book_sessions_started ON book_sessions (started_at);

-- Highlights in books share the highlights list: document_id = 'book:<id>'.
--   locator: JSON the app writes (EPUB CFI / Readium locator, or {page, rects})
--   kind:    'highlight', 'note' or 'bookmark'
ALTER TABLE highlights ADD COLUMN locator TEXT;
ALTER TABLE highlights ADD COLUMN kind TEXT DEFAULT 'highlight';
