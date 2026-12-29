-- One opaque assignment on events from the lead story. No new device or user identifiers.
ALTER TABLE discover_feedback ADD COLUMN trial TEXT;
CREATE INDEX IF NOT EXISTS discover_trial ON discover_feedback(trial,created_at) WHERE trial IS NOT NULL;

-- Independent denominator. Visibility alone is never a taste or seen signal.
CREATE TABLE discover_impressions (
  trial TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  shown_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX discover_shown ON discover_impressions(shown_at);
