-- Unified Books model: typed reading_format and reading_kind columns on shelf_items,
-- fast lookup indexes for book->shelf joins and shelf filtering, and full status
-- reconciliation so canonical shelf_items and linked books rows never disagree.

ALTER TABLE shelf_items ADD COLUMN reading_format TEXT CHECK (reading_format IN ('physical', 'file'));
ALTER TABLE shelf_items ADD COLUMN reading_kind TEXT NOT NULL DEFAULT 'book' CHECK (reading_kind IN ('book', 'document'));

CREATE INDEX IF NOT EXISTS idx_books_shelf_item_id ON books (shelf_item_id);
CREATE INDEX IF NOT EXISTS idx_shelf_items_type_status ON shelf_items (type, status);

-- Backfill typed reading_format from metadata_json where valid.
UPDATE shelf_items
SET reading_format = json_extract(metadata_json, '$.reading_format')
WHERE type IN ('book', 'manga')
  AND reading_format IS NULL
  AND json_valid(metadata_json)
  AND json_extract(metadata_json, '$.reading_format') IN ('physical', 'file');

-- Default any remaining book with an active linked file to 'file' mode.
UPDATE shelf_items
SET reading_format = 'file'
WHERE type IN ('book', 'manga')
  AND reading_format IS NULL
  AND EXISTS (
    SELECT 1 FROM books b WHERE b.shelf_item_id = shelf_items.id AND b.deleted_at IS NULL
  );

-- Reconcile linked books rows from canonical shelf_items status.
UPDATE books
SET status = 'finished',
    finished_at = COALESCE(
      finished_at,
      (SELECT s.completed_at FROM shelf_items s WHERE s.id = books.shelf_item_id),
      updated_at
    ),
    started_at = COALESCE(
      started_at,
      (SELECT s.started_at FROM shelf_items s WHERE s.id = books.shelf_item_id),
      updated_at
    )
WHERE deleted_at IS NULL
  AND shelf_item_id IN (
    SELECT id FROM shelf_items WHERE type IN ('book', 'manga') AND status = 'completed'
  )
  AND status <> 'finished';

UPDATE books
SET status = 'reading',
    started_at = COALESCE(
      started_at,
      (SELECT s.started_at FROM shelf_items s WHERE s.id = books.shelf_item_id),
      updated_at
    )
WHERE deleted_at IS NULL
  AND shelf_item_id IN (
    SELECT id FROM shelf_items WHERE type IN ('book', 'manga') AND status = 'reading'
  )
  AND status <> 'reading';

UPDATE books
SET status = 'unread'
WHERE deleted_at IS NULL
  AND shelf_item_id IN (
    SELECT id FROM shelf_items
    WHERE type IN ('book', 'manga')
      AND (status IS NULL OR status IN ('library', 'want_to_read', 'paused', 'dnf'))
  )
  AND status <> 'unread';
