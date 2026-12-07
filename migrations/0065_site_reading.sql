-- What the website may show of reading: a caption the owner writes for the
-- site, and an explicit public flag on links and on single highlights.
--
-- * shelf_items.public_caption: the only words of the owner's that the site
--   shows on a shelf item. `note` stays private (the site token never gets it).
-- * links.published, links.public_caption: a saved link is private (0) until
--   the owner puts it on the site from the app, after a two-step confirm.
-- * highlights.published: one passage at a time, private (0) by default. The
--   site reads a highlight only when it is published AND its link is.
--
-- The site reads these through GET /v1/site/links and /v1/site/highlights
-- (routes/site-reading.ts), fixed SELECTs of whitelisted columns.
-- Additive only: four nullable or defaulted columns and two partial indexes.

ALTER TABLE shelf_items ADD COLUMN public_caption TEXT;

ALTER TABLE links ADD COLUMN published INTEGER NOT NULL DEFAULT 0;
ALTER TABLE links ADD COLUMN public_caption TEXT;
CREATE INDEX IF NOT EXISTS links_published ON links (document_id) WHERE published = 1;

ALTER TABLE highlights ADD COLUMN published INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS highlights_published ON highlights (created_at DESC, id DESC) WHERE published = 1;
