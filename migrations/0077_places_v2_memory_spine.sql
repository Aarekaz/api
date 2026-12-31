-- Places v2: Living Memory Spine, Ghost Places, Companions, Audio Notes, and 13-Year Atmosphere

CREATE TABLE IF NOT EXISTS day_atmosphere (
  city_key TEXT NOT NULL,
  day TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  elevation_m REAL,
  weather_code INTEGER,
  temp_max_c REAL,
  temp_min_c REAL,
  precip_mm REAL,
  sunrise_utc TEXT,
  sunset_utc TEXT,
  source TEXT NOT NULL DEFAULT 'open-meteo-era5',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (city_key, day)
);
CREATE INDEX IF NOT EXISTS idx_day_atmosphere_day ON day_atmosphere (day);

CREATE TABLE IF NOT EXISTS place_eras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  place_key TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','moved','demolished')),
  valid_from TEXT,
  valid_to TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_place_eras_key ON place_eras (place_key, valid_from);

CREATE TABLE IF NOT EXISTS visit_companions (
  visit_id INTEGER NOT NULL,
  person_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  PRIMARY KEY (visit_id, person_name)
);

CREATE TABLE IF NOT EXISTS place_audio_notes (
  id TEXT PRIMARY KEY,
  place_key TEXT,
  visit_id INTEGER,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  recorded_at TEXT NOT NULL,
  duration_s REAL NOT NULL,
  r2_key TEXT NOT NULL,
  transcript TEXT,
  ambient_tags_json TEXT,
  kind TEXT NOT NULL DEFAULT 'postcard' CHECK(kind IN ('postcard','whisper')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_place_audio_key ON place_audio_notes (place_key, recorded_at DESC);
