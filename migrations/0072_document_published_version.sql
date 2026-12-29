ALTER TABLE documents ADD COLUMN published_version INTEGER;
UPDATE documents SET published_version = version WHERE status = 'published' AND published_version IS NULL;
