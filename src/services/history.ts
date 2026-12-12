import type { Env } from "../types/env";

/** Time overlap only. The interval does not prove where an entry was made.
 * No upload timestamps, journal creation fallbacks, or date-only camera metadata.
 * Bound candidate rows before the joins. The extra date on either side allows
 * for zone offsets. Compare exact UTC milliseconds for clipping and paging. */
export async function historyEvents(env: Env, start: string, end: string, limit: number, after: (string | number)[] | null) {
  const sql = `WITH events(kind, id, stamp, finish, title, book_id, link_id) AS (
    SELECT 'journal', id, json_extract(frontmatter_json, '$.happened_at'), NULL,
      substr(trim(body), 1, 120), NULL, NULL
    FROM documents WHERE kind = 'journal' AND deleted_at IS NULL
    UNION ALL
    SELECT 'photo', CAST(id AS TEXT), shot_at, NULL, coalesce(title, ''), NULL, NULL
    FROM photos WHERE shot_at >= date(?1, '-1 day') AND shot_at < date(?2, '+2 days')
    UNION ALL
    SELECT 'book', s.id, s.started_at, s.ended_at, b.title, b.id, NULL
    FROM book_sessions s JOIN books b ON b.id = s.book_id WHERE b.deleted_at IS NULL
      AND s.started_at < date(?2, '+2 days') AND s.ended_at >= date(?1, '-1 day')
    UNION ALL
    SELECT 'highlight', h.id, h.created_at, NULL, substr(trim(h.text), 1, 160), b.id, l.document_id
    FROM highlights h
    LEFT JOIN documents d ON d.id = h.document_id AND d.kind = 'link' AND d.deleted_at IS NULL
    LEFT JOIN links l ON l.document_id = d.id
    LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
    WHERE h.deleted_at IS NULL AND h.kind = 'highlight' AND trim(h.text) != ''
      AND h.created_at >= date(?1, '-1 day') AND h.created_at < date(?2, '+2 days')
      AND (b.id IS NOT NULL OR l.document_id IS NOT NULL)
  ), timed AS (
    SELECT kind, id, strftime('%Y-%m-%dT%H:%M:%fZ', stamp) AS at,
      strftime('%Y-%m-%dT%H:%M:%fZ', finish) AS ended_at, title, book_id, link_id
    FROM events WHERE stamp LIKE '____-__-__T__:__%' AND (stamp LIKE '%Z' OR stamp GLOB '*[+-]??:??')
      AND (finish IS NULL OR finish LIKE '%Z' OR finish GLOB '*[+-]??:??')
  ), matched AS (
    SELECT kind, id, max(at, ?1) AS at, min(ended_at, ?2) AS ended_at, title, book_id, link_id
    FROM timed WHERE at < ?2 AND
      ((kind != 'book' AND at >= ?1) OR (kind = 'book' AND ended_at > ?1 AND ended_at > at))
  )
  SELECT * FROM matched WHERE (at, kind, id) > (?3, ?4, ?5) ORDER BY at, kind, id LIMIT ?6`;
  const { results } = await env.DB.prepare(sql).bind(start, end, ...(after ?? ["", "", ""]), limit + 1)
    .all<{ kind: string; id: string; at: string; ended_at: string | null; title: string; book_id: string | null; link_id: string | null }>();
  return results;
}
