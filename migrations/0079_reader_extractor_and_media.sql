-- Reader extractor v2 (Defuddle + linkedom + recursive CommonMark serializer)
-- and private content-addressed media mirroring (R2_PRIVATE reader-media/).
ALTER TABLE article_imports ADD COLUMN extractor_version INTEGER NOT NULL DEFAULT 1;

-- Re-queue existing managed article rows for safe extractor v2 upgrade + media mirror.
-- Their previous bodies are preserved in document_versions before any update.
UPDATE article_imports
SET next_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE extractor_version < 2;

-- Enqueue active (non-deleted) article links missing from article_imports so cron
-- archives their raw HTML in R2_PRIVATE, upgrades extraction, and mirrors images.
-- Excludes PDFs, videos, X posts, and private file URLs.
INSERT OR IGNORE INTO article_imports (document_id, state, attempts, next_at, extractor_version)
SELECT d.id, 'pending', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1
FROM links l
JOIN documents d ON d.id = l.document_id
WHERE d.deleted_at IS NULL
  AND l.url NOT LIKE 'https://api.anuragd.me/v1/links/files/%'
  AND lower(l.url) NOT LIKE '%.pdf'
  AND lower(l.url) NOT LIKE '%.pdf?%'
  AND lower(l.url) NOT LIKE '%arxiv.org/%'
  AND lower(l.url) NOT LIKE '%alphaxiv.org/%'
  AND lower(l.url) NOT LIKE '%youtube.com/%'
  AND lower(l.url) NOT LIKE '%youtu.be/%'
  AND lower(l.url) NOT LIKE '%vimeo.com/%'
  AND lower(l.url) NOT LIKE '%tiktok.com/%'
  AND lower(l.url) NOT LIKE '%x.com/%'
  AND lower(l.url) NOT LIKE '%twitter.com/%'
  AND lower(l.url) NOT LIKE '%threads.net/%'
  AND lower(l.url) NOT LIKE '%bsky.app/%'
  AND lower(l.url) NOT LIKE '%instagram.com/%';
