-- Privacy level for user-defined places: 'normal', 'sensitive' (blur/hide name), or 'hidden'.
ALTER TABLE saved_places ADD COLUMN privacy TEXT NOT NULL DEFAULT 'normal';
