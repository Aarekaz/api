-- Private owner settings. Practice never changes a photo's public visibility.
CREATE TABLE IF NOT EXISTS practice_goals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  minutes INTEGER NOT NULL CHECK (minutes BETWEEN 1 AND 120),
  reading INTEGER NOT NULL CHECK (reading BETWEEN 0 AND 7),
  writing INTEGER NOT NULL CHECK (writing BETWEEN 0 AND 7),
  speaking INTEGER NOT NULL CHECK (speaking BETWEEN 0 AND 7),
  reflection INTEGER NOT NULL CHECK (reflection BETWEEN 0 AND 7),
  publishing INTEGER NOT NULL CHECK (publishing BETWEEN 0 AND 12)
);

CREATE TABLE IF NOT EXISTS practice_picks (
  photo_id INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE
);

-- A completed practice is a day and a flag only. Recordings stay on the device.
CREATE TABLE IF NOT EXISTS practice_marks (
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('spoken','written','reflected')),
  PRIMARY KEY (day, kind)
) WITHOUT ROWID;

-- A successful writing save and its credit commit together. Keep only the UTC
-- minute, so autosaves coalesce and the reader can supply its own time zone.
-- No backfill from updated_at, which also changes on moves and publication.
CREATE TABLE IF NOT EXISTS practice_writing (
  at TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;

-- The native editor sends "# Title" even for an empty draft. Ignore that
-- first heading and surrounding whitespace. Sourced imports don't count.
CREATE TRIGGER IF NOT EXISTS practice_new_writing AFTER INSERT ON documents
WHEN (NEW.kind = 'writing' OR (NEW.kind = 'note' AND NEW.folder = 'Writing')) AND NEW.source IS NULL AND NEW.deleted_at IS NULL
  AND trim(CASE WHEN substr(NEW.body, 1, 2) = '# '
      THEN substr(NEW.body, instr(NEW.body || char(10), char(10)) + 1)
      ELSE NEW.body END, char(9,10,13,32)) <> ''
BEGIN
  INSERT OR IGNORE INTO practice_writing(at) VALUES (strftime('%Y-%m-%dT%H:%M:00Z', NEW.updated_at));
END;

-- Editing an imported draft later does count. A versioned body change,
-- including a shorter revision, is distinct from a title or metadata change.
CREATE TRIGGER IF NOT EXISTS practice_revised_writing AFTER UPDATE OF body ON documents
WHEN (NEW.kind = 'writing' OR (NEW.kind = 'note' AND NEW.folder = 'Writing')) AND NEW.deleted_at IS NULL AND NEW.version > OLD.version
  AND NEW.body <> OLD.body
  AND trim(CASE WHEN substr(NEW.body, 1, 2) = '# '
      THEN substr(NEW.body, instr(NEW.body || char(10), char(10)) + 1)
      ELSE NEW.body END, char(9,10,13,32)) NOT IN ('',
    trim(CASE WHEN substr(OLD.body, 1, 2) = '# '
      THEN substr(OLD.body, instr(OLD.body || char(10), char(10)) + 1)
      ELSE OLD.body END, char(9,10,13,32)))
BEGIN
  INSERT OR IGNORE INTO practice_writing(at) VALUES (strftime('%Y-%m-%dT%H:%M:00Z', NEW.updated_at));
END;
