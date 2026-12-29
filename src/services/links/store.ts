import type { Env } from "../../types/env";
import { DocumentError, type DocumentRow } from "../documents";
import { linkKind, normalizeUrl } from "./urls";

// A private Reader copy is addressable for progress and highlights. It only
// joins the user's collection when saved (receipt removed) or finished.
export const IN_READING_LIST = "(d.source IS NULL OR d.source NOT GLOB 'trail:*' OR l.read_at IS NOT NULL)";

// A saved link's row (documents + links + link_reading), how replies show it, and the reads.

export interface LinkRow extends DocumentRow {
  url: string; site: string | null; excerpt: string | null; reading_minutes: number | null;
  read_at: string | null; fetched_at: string | null; fetch_error: string | null;
  // From link_reading (null until the link is first opened or noted).
  progress: number | null; progress_anchor: string | null; progress_updated_at: string | null;
  progress_device: string | null; opened_at: string | null; note: string | null; note_updated_at: string | null;
  // On anuragd.me (0065): absent while the migration isn't applied.
  published?: number | null; public_caption?: string | null;
  // Featured (0066): absent while the migration isn't applied.
  share_notes?: number | null; share_new_highlights?: number | null;
}

function meta(row: { frontmatter_json: string | null }): { image?: string; icon?: string; starred_at?: string; tags?: string[]; found_via_url?: string } {
  try { return row.frontmatter_json ? JSON.parse(row.frontmatter_json) : {}; } catch { return {}; }
}

export function presentLink(row: LinkRow, includeBody = false) {
  return {
    id: row.id, title: row.title, url: row.url, site: row.site, excerpt: row.excerpt,
    reading_minutes: row.reading_minutes, read_at: row.read_at, fetched_at: row.fetched_at,
    image_url: meta(row).image ?? null, icon_url: meta(row).icon ?? null,
    starred_at: meta(row).starred_at ?? null, tags: meta(row).tags ?? [],
    ...(meta(row).found_via_url ? { found_via_url: meta(row).found_via_url } : {}),
    fetch_error: row.fetch_error, visibility: row.visibility, created_at: row.created_at,
    updated_at: row.updated_at, version: row.version,
    // Added with link_reading (0036). Archived is read_at, under its plan name.
    state: row.read_at ? "archived" as const : "inbox" as const, archived_at: row.read_at,
    ...(!row.read_at && row.source?.startsWith("trail:") ? { trail_only: true } : {}),
    kind: linkKind(row.url, row.fetch_error),
    progress: row.progress ?? 0, progress_anchor: row.progress_anchor ?? null,
    progress_updated_at: row.progress_updated_at ?? null, progress_device: row.progress_device ?? null,
    opened_at: row.opened_at ?? null, note: row.note ?? null, note_updated_at: row.note_updated_at ?? null,
    published: row.published === 1, public_caption: row.public_caption ?? null,
    share_notes: row.share_notes === 1, share_new_highlights: row.share_new_highlights === 1,
    ...(includeBody ? { body: row.body } : {}),
  };
}

// l.published and l.public_caption arrive with 0065, the featured columns with 0066; until
// they are applied the reads drop them (withPublic).
const PUBLIC_COLUMNS = ", l.published, l.public_caption";
const FEATURED_COLUMNS = ", l.share_notes, l.share_new_highlights";
const SELECT = `SELECT d.*${PUBLIC_COLUMNS}${FEATURED_COLUMNS}, l.url, l.site, l.excerpt, l.reading_minutes, l.read_at, l.fetched_at, l.fetch_error,
  r.progress, r.progress_anchor, r.progress_updated_at, r.progress_device, r.opened_at, r.note, r.note_updated_at
  FROM links l JOIN documents d ON d.id = l.document_id
  LEFT JOIN link_reading r ON r.document_id = l.document_id`;

/** The same, without the article body: lists never show it, and bodies are most of the bytes. */
const LIST_SELECT = `SELECT d.id${PUBLIC_COLUMNS}${FEATURED_COLUMNS}, d.kind, d.folder, d.title, d.slug, d.frontmatter_json, d.visibility, d.status, d.post_id,
  d.source, d.created_at, d.updated_at, d.version, d.deleted_at,
  l.url, l.site, l.excerpt, l.reading_minutes, l.read_at, l.fetched_at, l.fetch_error,
  r.progress, r.progress_anchor, r.progress_updated_at, r.progress_device, r.opened_at, r.note, r.note_updated_at
  FROM links l JOIN documents d ON d.id = l.document_id
  LEFT JOIN link_reading r ON r.document_id = l.document_id`;

const beforeSiteReading = (error: unknown) => error instanceof Error && /no such column: l\.(published|public_caption)/i.test(error.message);
const beforeFeatured = (error: unknown) => error instanceof Error && /no such column: l\.(share_notes|share_new_highlights)/i.test(error.message);

/** Runs a read with the 0065 and 0066 columns, or without the ones whose migration isn't applied. */
async function withPublic<T>(sql: string, run: (sql: string) => Promise<T>): Promise<T> {
  try {
    return await run(sql);
  } catch (error) {
    if (beforeFeatured(error)) return withPublic(sql.replace(FEATURED_COLUMNS, ""), run);
    if (!beforeSiteReading(error)) throw error;
    return run(sql.replace(FEATURED_COLUMNS, "").replace(PUBLIC_COLUMNS, ""));
  }
}

export async function getLink(env: Env, id: string): Promise<LinkRow> {
  const row = await withPublic(SELECT, (select) => env.DB.prepare(`${select} WHERE d.id = ? AND d.deleted_at IS NULL`).bind(id).first<LinkRow>());
  if (!row) throw new DocumentError("Link not found", 404);
  return row;
}

/** Read-only URL lookup (never inserts or promotes). Matches exact normalized URL or trailing-slash variant. */
export async function findLinkByUrl(env: Env, rawUrl: string): Promise<LinkRow | null> {
  const normalized = normalizeUrl(rawUrl);
  const alt = normalized.endsWith("/") ? normalized.slice(0, -1) : `${normalized}/`;
  return withPublic(LIST_SELECT, (select) =>
    env.DB.prepare(`${select} WHERE d.deleted_at IS NULL AND l.url IN (?, ?) ORDER BY d.updated_at DESC LIMIT 1`)
      .bind(normalized, alt)
      .first<LinkRow>(),
  );
}

export type LinkListState = "unread" | "read" | "starred" | "all" | "inbox" | "archived" | "featured";

/**
 * Saved links, newest first: `limit + 1` of them, so the caller can tell another page follows.
 * `inbox` is `unread` and `archived` is `read` under their plan names. `after` is the last page's [created_at, id].
 */
export async function listLinks(env: Env, state: LinkListState = "all", limit = 500, tag?: string, after?: [string, string] | null): Promise<LinkRow[]> {
  const filter = state === "unread" || state === "inbox" ? " AND l.read_at IS NULL"
    : state === "read" || state === "archived" ? " AND l.read_at IS NOT NULL"
    : state === "starred" ? " AND json_extract(d.frontmatter_json, '$.starred_at') IS NOT NULL"
    : state === "featured" ? " AND l.published = 1" : "";
  const tagFilter = tag ? " AND EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(d.frontmatter_json, '$.tags'), '[]')) t WHERE t.value = ?)" : "";
  const binds: unknown[] = tag ? [tag.trim().toLowerCase()] : [];
  const afterFilter = after ? " AND (d.created_at < ? OR (d.created_at = ? AND d.id < ?))" : "";
  if (after) binds.push(after[0], after[0], after[1]);
  const { results } = await withPublic(LIST_SELECT, (select) => env.DB.prepare(
    `${select} WHERE d.deleted_at IS NULL AND ${IN_READING_LIST}${filter}${tagFilter}${afterFilter} ORDER BY d.created_at DESC, d.id DESC LIMIT ?`,
  ).bind(...binds, Math.min(Math.max(limit, 1), 2000) + 1).all<LinkRow>());
  return results;
}

/** Every tag on a saved link, with how many links carry it (most used first). */
export async function linkTags(env: Env): Promise<Array<{ tag: string; count: number; inbox: number }>> {
  const { results } = await env.DB.prepare(
    `SELECT t.value AS tag, COUNT(*) AS count, SUM(CASE WHEN l.read_at IS NULL THEN 1 ELSE 0 END) AS inbox
     FROM links l JOIN documents d ON d.id = l.document_id,
       json_each(COALESCE(json_extract(d.frontmatter_json, '$.tags'), '[]')) t
     WHERE d.deleted_at IS NULL AND ${IN_READING_LIST} AND d.kind = 'link' AND t.type = 'text'
     GROUP BY t.value ORDER BY count DESC, tag ASC`,
  ).all<{ tag: string; count: number; inbox: number }>();
  return results.map((r) => ({ tag: r.tag, count: Number(r.count), inbox: Number(r.inbox) }));
}

/**
 * Put a link on anuragd.me or take it off, and its caption there. Only the
 * fields sent change; a caption of null or "" clears it. The app asks twice
 * before it sends `published: true`.
 */
export async function setLinkPublic(env: Env, id: string, input: {
  published?: boolean; public_caption?: string | null; share_notes?: boolean; share_new_highlights?: boolean;
}) {
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (input.published !== undefined) { sets.push("published = ?"); binds.push(input.published ? 1 : 0); }
  if (input.public_caption !== undefined) { sets.push("public_caption = ?"); binds.push(input.public_caption?.trim() || null); }
  if (input.share_notes !== undefined) { sets.push("share_notes = ?"); binds.push(input.share_notes ? 1 : 0); }
  if (input.share_new_highlights !== undefined) { sets.push("share_new_highlights = ?"); binds.push(input.share_new_highlights ? 1 : 0); }
  if (!sets.length) return;
  await env.DB.prepare(`UPDATE links SET ${sets.join(", ")} WHERE document_id = ?`).bind(...binds, id).run();
}
