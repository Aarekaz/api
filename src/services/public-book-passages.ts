// The shelf, never the reader's private file or its metadata, identifies a public book.
export const publicBook = `FROM books b
  JOIN shelf_items s ON s.id = b.shelf_item_id AND s.type = 'book' AND s.published = 1`;

export const publicBookPassages = `${publicBook}
  JOIN highlights h ON h.document_id = 'book:' || b.id
  WHERE b.deleted_at IS NULL AND h.deleted_at IS NULL AND h.published = 1
    AND COALESCE(h.kind, 'highlight') = 'highlight' AND trim(h.text) <> ''`;
