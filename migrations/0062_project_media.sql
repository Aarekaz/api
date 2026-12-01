-- A project's pictures and film, for the app's project page. The website's
-- GET /v1/projects leaves them out, so its body stays as it is.
--   cover_json:   { url, key?, alt? } or NULL
--   gallery_json: JSON array of { url, key?, alt? } (NULL reads as [])
--   video_json:   { url, key?, poster? } or NULL
-- url is the public address (media.anuragd.me/projects/...); key is the R2 key
-- when the file was uploaded through /v1/project-media.
-- Additive only: three nullable columns.
ALTER TABLE projects ADD COLUMN cover_json TEXT;
ALTER TABLE projects ADD COLUMN gallery_json TEXT;
ALTER TABLE projects ADD COLUMN video_json TEXT;
