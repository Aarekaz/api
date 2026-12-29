-- Private semantic index for notes, writing, journal, highlights, bookmarks,
-- saved links, and books. Quantized 1024-dim vectors (qwen3-embedding-0.6b)
-- and optional CLEF trait probabilities. Additive only.
CREATE TABLE IF NOT EXISTS semantic_embeddings (
  item_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('note', 'writing', 'journal', 'link', 'highlight', 'bookmark', 'book')),
  source_id TEXT NOT NULL,
  document_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  vector TEXT NOT NULL,
  traits_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS semantic_embeddings_kind ON semantic_embeddings (kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS semantic_embeddings_doc ON semantic_embeddings (document_id);
