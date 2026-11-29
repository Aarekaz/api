-- Your answers to the stays Places only guesses at ("Were you at the Studio?").
-- A guess is often not a visit row at all (asleep, a photo, the same place
-- either side of a hole), so an answer names the place and the time, not a row.
--   answer = 'yes': you were there; the app treats the stay as recorded.
--   answer = 'no':  you weren't; the app leaves that time unknown.
-- Nothing else is changed: visits stay exactly as recorded. Changing your mind
-- updates the answer in place (one per place and start).
-- Additive only: one new table and its index.
CREATE TABLE IF NOT EXISTS place_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- printf('%.3f,%.3f', lat, lng), the same key the map uses.
  place_key TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  -- The guessed stay, as the app showed it (ISO, UTC).
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('yes', 'no')),
  -- What the guess was from (photo, asleep, bridged, held, estimate), for the record.
  evidence TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (place_key, started_at)
);
CREATE INDEX IF NOT EXISTS idx_place_answers_started ON place_answers (started_at);
