// The shelf, never the reader's private file or its metadata, identifies a public book.
export const publicBook = `FROM books b
  JOIN shelf_items s ON s.id = b.shelf_item_id AND s.type = 'book' AND s.published = 1`;

export const publicBookPassages = `FROM highlights h
  LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
  JOIN shelf_items s ON s.type = 'book' AND s.published = 1
    AND (s.id = b.shelf_item_id OR h.document_id = 'shelf:' || s.id)
  WHERE h.deleted_at IS NULL AND h.published = 1
    AND COALESCE(h.kind, 'highlight') = 'highlight' AND trim(h.text) <> ''`;
