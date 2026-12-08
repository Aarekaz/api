-- Featured: when each thing went on anuragd.me, and what a featured article shares.
--
-- * featured (kind, ref, featured_at): one row per public thing, written by the
--   triggers below the moment `published` turns on (or a row is added already
--   published) and deleted when it turns off or the row goes. Its own table, so
--   no reply the website reads changes shape. Things public before this
--   migration have no row; GET /v1/featured sorts them by when they were added.
-- * links.share_notes: the owner's note on a featured article and the notes on
--   its published passages may go on anuragd.me. Off (0) by default. Stored
--   only: no site read sends notes until the website's contract adds them.
-- * links.share_new_highlights: a passage added later to a featured article
--   goes up with it, without asking again. Off (0) by default.
--
-- Additive only. Nothing becomes public here.

CREATE TABLE IF NOT EXISTS featured (
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  featured_at TEXT NOT NULL,
  PRIMARY KEY (kind, ref)
);
CREATE INDEX IF NOT EXISTS featured_recent ON featured (featured_at DESC);

ALTER TABLE links ADD COLUMN share_notes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE links ADD COLUMN share_new_highlights INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER IF NOT EXISTS links_featured_new AFTER INSERT ON links
WHEN NEW.published = 1
BEGIN INSERT OR IGNORE INTO featured (kind, ref, featured_at) VALUES ('link', CAST(NEW.document_id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS links_featured_on AFTER UPDATE OF published ON links
WHEN NEW.published = 1 AND OLD.published = 0
BEGIN INSERT OR REPLACE INTO featured (kind, ref, featured_at) VALUES ('link', CAST(NEW.document_id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS links_featured_off AFTER UPDATE OF published ON links
WHEN NEW.published = 0 AND OLD.published = 1
BEGIN DELETE FROM featured WHERE kind = 'link' AND ref = CAST(NEW.document_id AS TEXT); END;
CREATE TRIGGER IF NOT EXISTS links_featured_gone AFTER DELETE ON links
BEGIN DELETE FROM featured WHERE kind = 'link' AND ref = CAST(OLD.document_id AS TEXT); END;

CREATE TRIGGER IF NOT EXISTS highlights_featured_new AFTER INSERT ON highlights
WHEN NEW.published = 1
BEGIN INSERT OR IGNORE INTO featured (kind, ref, featured_at) VALUES ('passage', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS highlights_featured_on AFTER UPDATE OF published ON highlights
WHEN NEW.published = 1 AND OLD.published = 0
BEGIN INSERT OR REPLACE INTO featured (kind, ref, featured_at) VALUES ('passage', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS highlights_featured_off AFTER UPDATE OF published ON highlights
WHEN NEW.published = 0 AND OLD.published = 1
BEGIN DELETE FROM featured WHERE kind = 'passage' AND ref = CAST(NEW.id AS TEXT); END;
CREATE TRIGGER IF NOT EXISTS highlights_featured_gone AFTER DELETE ON highlights
BEGIN DELETE FROM featured WHERE kind = 'passage' AND ref = CAST(OLD.id AS TEXT); END;

CREATE TRIGGER IF NOT EXISTS shelf_items_featured_new AFTER INSERT ON shelf_items
WHEN NEW.published = 1
BEGIN INSERT OR IGNORE INTO featured (kind, ref, featured_at) VALUES ('shelf', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS shelf_items_featured_on AFTER UPDATE OF published ON shelf_items
WHEN NEW.published = 1 AND OLD.published = 0
BEGIN INSERT OR REPLACE INTO featured (kind, ref, featured_at) VALUES ('shelf', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS shelf_items_featured_off AFTER UPDATE OF published ON shelf_items
WHEN NEW.published = 0 AND OLD.published = 1
BEGIN DELETE FROM featured WHERE kind = 'shelf' AND ref = CAST(NEW.id AS TEXT); END;
CREATE TRIGGER IF NOT EXISTS shelf_items_featured_gone AFTER DELETE ON shelf_items
BEGIN DELETE FROM featured WHERE kind = 'shelf' AND ref = CAST(OLD.id AS TEXT); END;

CREATE TRIGGER IF NOT EXISTS photos_featured_new AFTER INSERT ON photos
WHEN NEW.published = 1
BEGIN INSERT OR IGNORE INTO featured (kind, ref, featured_at) VALUES ('photo', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS photos_featured_on AFTER UPDATE OF published ON photos
WHEN NEW.published = 1 AND OLD.published = 0
BEGIN INSERT OR REPLACE INTO featured (kind, ref, featured_at) VALUES ('photo', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS photos_featured_off AFTER UPDATE OF published ON photos
WHEN NEW.published = 0 AND OLD.published = 1
BEGIN DELETE FROM featured WHERE kind = 'photo' AND ref = CAST(NEW.id AS TEXT); END;
CREATE TRIGGER IF NOT EXISTS photos_featured_gone AFTER DELETE ON photos
BEGIN DELETE FROM featured WHERE kind = 'photo' AND ref = CAST(OLD.id AS TEXT); END;

CREATE TRIGGER IF NOT EXISTS projects_featured_new AFTER INSERT ON projects
WHEN NEW.published = 1
BEGIN INSERT OR IGNORE INTO featured (kind, ref, featured_at) VALUES ('project', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS projects_featured_on AFTER UPDATE OF published ON projects
WHEN NEW.published = 1 AND OLD.published = 0
BEGIN INSERT OR REPLACE INTO featured (kind, ref, featured_at) VALUES ('project', CAST(NEW.id AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')); END;
CREATE TRIGGER IF NOT EXISTS projects_featured_off AFTER UPDATE OF published ON projects
WHEN NEW.published = 0 AND OLD.published = 1
BEGIN DELETE FROM featured WHERE kind = 'project' AND ref = CAST(NEW.id AS TEXT); END;
CREATE TRIGGER IF NOT EXISTS projects_featured_gone AFTER DELETE ON projects
BEGIN DELETE FROM featured WHERE kind = 'project' AND ref = CAST(OLD.id AS TEXT); END;
