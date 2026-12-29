import type { Env } from "../../types/env";
import { HttpError } from "../../lib/http";
import { ulid } from "../documents-core";
import { getLink } from "../links/store";
import { findItem } from "./index";
import { keyOf, readArticle, trailTitle, trusted } from "./sources";
import { PENDING } from "../links/archive";

function unavailable() {
  return new HttpError(502, "Open the original article");
}

async function readable(env: Env, documentId: string) {
  const row = await getLink(env, documentId);
  const retained = trailTitle(row.frontmatter_json) &&
    (row.fetch_error === PENDING || row.fetch_error === "Saved copy kept");
  if (row.visibility === "locked" || !row.body.trim() || !row.fetched_at || (row.fetch_error && !retained)) throw unavailable();
  return row;
}

export async function openTrail(env: Env, id: string) {
  const { DB } = env;
  const item = await findItem(env, id);
  if (!item) throw new HttpError(404, "Article not found");
  const url = trusted(item.url, item.site);
  if (!url || url !== item.url) throw unavailable();

  // Resolve stale recommendations by the same canonical key as ranking. A
  // previous save wins, even when a feed changed its www or trailing slash.
  const sameSite = await DB.prepare(`SELECT document_id,url FROM links
    WHERE url LIKE ? OR url LIKE ? OR url LIKE ? OR url LIKE ? ORDER BY url=? DESC`)
    .bind(...["https://", "https://www.", "http://", "http://www."].map(prefix => prefix + item.site + "/%"), url)
    .all<{ document_id: string; url: string }>();
  const key = keyOf(url);
  const existing = sameSite.results.find(row => keyOf(row.url) === key);
  if (existing) return readable(env, existing.document_id);

  const fresh = await readArticle(item).catch(() => null);
  if (!fresh || fresh.article.markdown.length > 950_000) throw unavailable();
  const { article } = fresh;
  const stamp = new Date().toISOString();
  const document = ulid();
  const metadata = JSON.stringify({ url, image: item.image_url ?? undefined, trail_title: item.title });
  // Fetch first, then check ownership and the feed identity again inside one
  // D1 transaction. Parallel opens use the same link without orphan documents.
  const [, , winner] = await DB.batch([
    DB.prepare(`INSERT INTO documents (id,kind,folder,title,slug,body,frontmatter_json,visibility,source,created_at,updated_at)
      SELECT ?, 'link','Links',?,?,?,?,'private',?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM links WHERE url=?)
        AND EXISTS (SELECT 1 FROM discover_items WHERE id=? AND url=?)
      ON CONFLICT(source) DO NOTHING`)
      .bind(document, item.title, "trail-" + document.toLowerCase(), article.markdown, metadata, "trail:" + id,
        stamp, stamp, url, id, url),
    DB.prepare(`INSERT INTO links (document_id,url,site,excerpt,reading_minutes,fetched_at)
      SELECT id,?,?,?,?,? FROM documents WHERE id=?`)
      .bind(url, item.site, article.excerpt, fresh.minutes, stamp, document),
    DB.prepare("SELECT document_id FROM links WHERE url=?").bind(url),
  ]);
  const row = winner.results[0] as { document_id: string } | undefined;
  if (!row) throw unavailable();
  return readable(env, row.document_id);
}

// Undo only the automatic finish of this exact unsaved article. An explicit
// save or manual move to Inbox permanently removes the receipt and wins a race.
export async function undoTrail(env: Env, id: string, documentId: string) {
  const { DB } = env;
  const source = "trail:" + id;
  const [update] = await DB.batch([
    DB.prepare(`UPDATE links SET read_at=NULL WHERE document_id=? AND EXISTS
      (SELECT 1 FROM documents WHERE id=? AND source=? AND deleted_at IS NULL AND visibility='private')`)
      .bind(documentId, documentId, source),
    DB.prepare(`UPDATE documents SET updated_at=? WHERE id=? AND source=?
      AND deleted_at IS NULL AND visibility='private'`).bind(new Date().toISOString(), documentId, source),
  ]);
  if (!update.meta.changes) throw new HttpError(409, "This article is no longer in Discover");
  return getLink(env, documentId);
}
