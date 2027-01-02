import type { Env } from "../types/env";
import { DocumentError } from "./documents";
import { ulid } from "./documents-core";
import { publicBook } from "./public-book-passages";

// Highlights: passages you mark while reading, with an optional note. They
// belong to a document (a saved link or a page) or to a book (document_id
// 'book:<id>', services/books.ts) and collect into one list.

export const HIGHLIGHT_KINDS = ["highlight", "note", "bookmark"] as const;
export type HighlightKind = typeof HIGHLIGHT_KINDS[number];

export const HIGHLIGHT_STANCES = ["agree", "disagree", "question", "evidence"] as const;
export type HighlightStance = typeof HIGHLIGHT_STANCES[number];

/** A book's highlights are filed under `book:<file_id>` or canonically `shelf:<shelf_item_id>`. */
export const BOOK_DOCUMENT_PREFIX = "book:";
export const SHELF_DOCUMENT_PREFIX = "shelf:";

export function shelfIdFromDocumentId(documentId: string): number | null {
  const match = documentId.match(/^shelf:([1-9]\d*)$/);
  return match ? Number(match[1]) : null;
}

export interface HighlightRow {
  id: string; document_id: string; text: string; prefix: string | null; suffix: string | null;
  note: string | null; color: string | null; created_at: string; updated_at: string; deleted_at: string | null;
  title?: string; kind?: string; url?: string | null; site?: string | null;
  // Present once migration 0064 is applied.
  locator?: string | null; highlight_kind?: string | null;
  // Present once migration 0065 is applied: 1 when the owner put it on anuragd.me.
  published?: number | null;
  // Present once migration 0076 is applied: strictly private reading stance.
  stance?: string | null;
}

function parseLocator(raw: string | null | undefined): unknown {
  if (raw === null || raw === undefined) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

export function presentHighlight(row: HighlightRow) {
  return {
    id: row.id, document_id: row.document_id, text: row.text, prefix: row.prefix, suffix: row.suffix,
    note: row.note, color: row.color, created_at: row.created_at, updated_at: row.updated_at,
    ...(row.title !== undefined ? { title: row.title, kind: row.kind, url: row.url ?? null, site: row.site ?? null } : {}),
    ...("highlight_kind" in row ? { locator: parseLocator(row.locator), highlight_kind: row.highlight_kind ?? "highlight" } : {}),
    ...("published" in row ? { published: row.published === 1 } : {}),
    ...("stance" in row ? { stance: row.stance ?? null } : {}),
  };
}

// Before 0064 there is no books table and no locator/kind; the old read keeps
// articles working if the Worker ships before the migration is applied.
const LEGACY_SELECT = `SELECT h.*, d.title, d.kind, l.url, l.site FROM highlights h
  JOIN documents d ON d.id = h.document_id
  LEFT JOIN links l ON l.document_id = h.document_id`;
const LEGACY_VISIBLE = "h.deleted_at IS NULL AND d.deleted_at IS NULL";

// A highlight's own `kind` column is answered as `highlight_kind`: `kind` in a
// highlight reply has always been the kind of document it is in (link, note…),
// and a book's highlights say "book" there.
const PUBLISHED_COLUMN = ", h.published";
const STANCE_COLUMN = ", h.stance";
const SELECT = `SELECT h.id, h.document_id, h.text, h.prefix, h.suffix, h.note, h.color, h.created_at, h.updated_at, h.deleted_at,
  h.locator, h.kind AS highlight_kind${PUBLISHED_COLUMN}${STANCE_COLUMN},
  COALESCE(d.title, b.title, s.title) AS title,
  CASE WHEN b.id IS NOT NULL OR s.id IS NOT NULL THEN 'book' ELSE d.kind END AS kind,
  l.url, l.site
  FROM highlights h
  LEFT JOIN documents d ON d.id = h.document_id
  LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6)
  LEFT JOIN shelf_items s ON h.document_id LIKE 'shelf:%' AND s.id = CAST(substr(h.document_id, 7) AS INTEGER) AND h.document_id = 'shelf:' || s.id AND s.type IN ('book', 'manga')
  LEFT JOIN links l ON l.document_id = h.document_id`;
const VISIBLE = "h.deleted_at IS NULL AND ((d.id IS NOT NULL AND d.deleted_at IS NULL) OR (b.id IS NOT NULL AND b.deleted_at IS NULL) OR s.id IS NOT NULL)";

const beforeBooks = (error: unknown) => error instanceof Error && /no such (table: books|column: (h\.)?(locator|kind))/i.test(error.message);

const beforeSiteReading = (error: unknown) => error instanceof Error && /no such column: (h\.)?published/i.test(error.message);

const beforeStance = (error: unknown) => error instanceof Error && /no such column: (h\.)?stance/i.test(error.message);

/** Runs the read with stance (0076), published (0065), books (0064), or legacy schema. */
async function read<T>(run: (select: string, visible: string) => Promise<T>): Promise<T> {
  try {
    return await run(SELECT, VISIBLE);
  } catch (error) {
    if (beforeStance(error)) return read076(run);
    if (beforeSiteReading(error)) return read065(run);
    if (!beforeBooks(error)) throw error;
    return run(LEGACY_SELECT, LEGACY_VISIBLE);
  }
}

async function read076<T>(run: (select: string, visible: string) => Promise<T>): Promise<T> {
  try {
    return await run(SELECT.replace(STANCE_COLUMN, ""), VISIBLE);
  } catch (error) {
    if (beforeSiteReading(error)) return read065(run);
    if (!beforeBooks(error)) throw error;
    return run(LEGACY_SELECT, LEGACY_VISIBLE);
  }
}

async function read065<T>(run: (select: string, visible: string) => Promise<T>): Promise<T> {
  try {
    return await run(SELECT.replace(PUBLISHED_COLUMN, "").replace(STANCE_COLUMN, ""), VISIBLE);
  } catch (error) {
    if (!beforeBooks(error)) throw error;
    return run(LEGACY_SELECT, LEGACY_VISIBLE);
  }
}

function text(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null) {
    if (required) throw new DocumentError(`${field} is required`, 400);
    return null;
  }
  if (typeof value !== "string" || value.length > max) throw new DocumentError(`${field} must be a string under ${max} characters`, 400);
  const trimmed = value.trim();
  if (required && !trimmed) throw new DocumentError(`${field} is required`, 400);
  return trimmed || null;
}

const MAX_LOCATOR = 20_000;

/** The locator as stored: any JSON value the app sends, kept as JSON text. */
function locatorText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const json = JSON.stringify(value);
  if (json.length > MAX_LOCATOR) throw new DocumentError(`locator must be under ${MAX_LOCATOR} characters of JSON`, 400);
  return json;
}

function kindOf(value: unknown): HighlightKind | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !(HIGHLIGHT_KINDS as readonly string[]).includes(value)) {
    throw new DocumentError("kind must be highlight, note or bookmark", 400);
  }
  return value as HighlightKind;
}

export function stanceOf(value: unknown, locator?: unknown): HighlightStance | null {
  if (value !== undefined) {
    if (value === null) return null;
    if (typeof value !== "string" || !(HIGHLIGHT_STANCES as readonly string[]).includes(value)) {
      throw new DocumentError("stance must be agree, disagree, question or evidence", 400);
    }
    return value as HighlightStance;
  }
  if (locator && typeof locator === "object" && !Array.isArray(locator)) {
    const raw = (locator as Record<string, unknown>).stance;
    if (raw === "pushback") return "disagree";
    if (raw === "evidence") return "evidence";
    if (typeof raw === "string" && (HIGHLIGHT_STANCES as readonly string[]).includes(raw)) {
      return raw as HighlightStance;
    }
  }
  return null;
}

/** Highlights newest first: `limit + 1` of them, so the caller can tell another page follows. `after` is the last page's [created_at, id]. */
export async function listHighlights(
  env: Env,
  documentId?: string,
  limit = 500,
  after?: [string, string] | null,
  shelfItemId?: number | null,
) {
  const parts: string[] = [];
  const binds: unknown[] = [];
  if (documentId) {
    parts.push("h.document_id = ?");
    binds.push(documentId);
  }
  if (shelfItemId) {
    parts.push("(h.document_id = ? OR (b.id IS NOT NULL AND b.shelf_item_id = ? AND b.deleted_at IS NULL))");
    binds.push(`${SHELF_DOCUMENT_PREFIX}${shelfItemId}`, shelfItemId);
  }
  if (after) {
    parts.push("(h.created_at < ? OR (h.created_at = ? AND h.id < ?))");
    binds.push(after[0], after[0], after[1]);
  }
  const where = parts.length ? `${parts.join(" AND ")} AND ` : "";
  return read(async (select, visible) => {
    const { results } = await env.DB.prepare(
      `${select} WHERE ${where}${visible} ORDER BY h.created_at DESC, h.id DESC LIMIT ?`,
    ).bind(...binds, Math.min(Math.max(limit, 1), 2000) + 1).all<HighlightRow>();
    return results;
  });
}

export async function getHighlight(env: Env, id: string): Promise<HighlightRow> {
  const row = await read((select) => env.DB.prepare(`${select} WHERE h.id = ? AND h.deleted_at IS NULL`).bind(id).first<HighlightRow>());
  if (!row) throw new DocumentError("Highlight not found", 404);
  return row;
}

async function requireTarget(env: Env, documentId: string) {
  if (documentId.startsWith(BOOK_DOCUMENT_PREFIX)) {
    const book = await env.DB.prepare("SELECT id FROM books WHERE id = ? AND deleted_at IS NULL")
      .bind(documentId.slice(BOOK_DOCUMENT_PREFIX.length)).first().catch(() => null);
    if (!book) throw new DocumentError("Book not found", 404);
    return;
  }
  if (documentId.startsWith(SHELF_DOCUMENT_PREFIX)) {
    const shelfId = shelfIdFromDocumentId(documentId);
    if (!shelfId) throw new DocumentError("Book not found", 404);
    const shelf = await env.DB.prepare("SELECT id FROM shelf_items WHERE id = ? AND type IN ('book', 'manga')")
      .bind(shelfId).first().catch(() => null);
    if (!shelf) throw new DocumentError("Book not found", 404);
    return;
  }
  const doc = await env.DB.prepare("SELECT id FROM documents WHERE id = ? AND deleted_at IS NULL").bind(documentId).first();
  if (!doc) throw new DocumentError("Document not found", 404);
}

export async function createHighlight(env: Env, input: Record<string, unknown>, now = new Date()): Promise<HighlightRow> {
  const documentId = text(input.document_id, "document_id", 64, true)!;
  const kind = kindOf(input.kind);
  const locator = locatorText(input.locator);
  const stance = stanceOf(input.stance, input.locator);
  // A bookmark marks a place; it may carry no passage.
  const passage = kind === "bookmark" ? text(input.text, "text", 5_000) ?? "" : text(input.text, "text", 5_000, true);
  await requireTarget(env, documentId);
  // An import keeps when the mark was made (never later than now).
  const made = typeof input.created_at === "string" && !Number.isNaN(Date.parse(input.created_at))
    ? new Date(Math.min(Date.parse(input.created_at), now.getTime())) : now;
  const id = ulid(made.getTime());
  const stamp = now.toISOString();
  const values = [id, documentId, passage, text(input.prefix, "prefix", 200), text(input.suffix, "suffix", 200),
    text(input.note, "note", 5_000), text(input.color, "color", 20), made.toISOString(), stamp];
  if (kind === null && locator === null && stance === null) {
    // What an article's highlight has always written (kind takes its default).
    await env.DB.prepare(
      `INSERT INTO highlights (id, document_id, text, prefix, suffix, note, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(...values).run();
  } else {
    try {
      await env.DB.prepare(
        `INSERT INTO highlights (id, document_id, text, prefix, suffix, note, color, created_at, updated_at, locator, kind, stance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(...values, locator, kind ?? "highlight", stance).run();
    } catch (error) {
      if (!beforeStance(error)) throw error;
      await env.DB.prepare(
        `INSERT INTO highlights (id, document_id, text, prefix, suffix, note, color, created_at, updated_at, locator, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(...values, locator, kind ?? "highlight").run();
    }
  }
  // Imports (a `created_at` from elsewhere) never follow: the switch is for passages marked from now on.
  const imported = typeof input.created_at === "string";
  if (!imported && (kind ?? "highlight") === "highlight" && passage?.trim()) await followFeaturedLink(env, id, documentId);
  return getHighlight(env, id);
}

/**
 * A passage marked in an article that's on anuragd.me goes up with it when the
 * owner said so in the review ("Share new highlights as I add them"): that one
 * confirm covers it. Nothing happens before 0066, or when the switch is off.
 */
async function followFeaturedLink(env: Env, id: string, documentId: string) {
  try {
    await env.DB.prepare(
      `UPDATE highlights SET published = 1 WHERE id = ?
         AND EXISTS (SELECT 1 FROM links WHERE document_id = ? AND published = 1 AND share_new_highlights = 1)`,
    ).bind(id, documentId).run();
  } catch (error) {
    // The highlight is saved either way; failing here would 500 after the row exists and a
    // retry would duplicate it. Staying private is the safe side, so it's only logged.
    if (!(error instanceof Error && /no such column: (published|share_new_highlights)/i.test(error.message))) {
      console.error("featured: couldn't follow a featured link", error);
    }
  }
}

export async function updateHighlight(env: Env, id: string, input: Record<string, unknown>, now = new Date()): Promise<HighlightRow> {
  const current = await getHighlight(env, id);
  const note = "note" in input ? text(input.note, "note", 5_000) : current.note;
  const color = "color" in input ? text(input.color, "color", 20) : current.color;
  const kind = "kind" in input ? kindOf(input.kind) ?? "highlight" : current.highlight_kind ?? "highlight";
  const locator = "locator" in input ? locatorText(input.locator) : current.locator ?? null;
  const stance = "stance" in input ? stanceOf(input.stance) : current.stance ?? null;
  if ("published" in input) {
    // Only the owner, from the app, after a two-step confirm. Bookmarks and note-only marks never go on the site.
    if (typeof input.published !== "boolean") throw new DocumentError("published must be true or false", 400);
    if (input.published && (kind !== "highlight" || !(current.text ?? "").trim())) {
      throw new DocumentError("Only a highlighted passage can go on the site", 400);
    }
    if (input.published && current.document_id.startsWith(BOOK_DOCUMENT_PREFIX)) {
      const shelfBook = await env.DB.prepare(`SELECT s.id ${publicBook} WHERE b.id = ? AND b.deleted_at IS NULL`)
        .bind(current.document_id.slice(BOOK_DOCUMENT_PREFIX.length)).first();
      if (!shelfBook) throw new DocumentError("Link the book to a published shelf book first", 400);
    }
    if (input.published && current.document_id.startsWith(SHELF_DOCUMENT_PREFIX)) {
      const shelfId = shelfIdFromDocumentId(current.document_id);
      const shelfBook = shelfId
        ? await env.DB.prepare("SELECT id FROM shelf_items WHERE id = ? AND type = 'book' AND published = 1").bind(shelfId).first()
        : null;
      if (!shelfBook) throw new DocumentError("Publish this book on your shelf first", 400);
    }
  }
  // Write only the supplied fields together. A failed edit must never publish a mark.
  const updates: Record<string, string | number | null> = { updated_at: now.toISOString() };
  if ("note" in input) updates.note = note;
  if ("color" in input) updates.color = color;
  if ("locator" in input) updates.locator = locator;
  if ("kind" in input) updates.kind = kind;
  if ("stance" in input) updates.stance = stance;
  if ("published" in input || ("kind" in input && kind !== "highlight" && "published" in current)) {
    updates.published = input.published ? 1 : 0;
  }
  const fields = Object.keys(updates).map(key => `${key} = ?`).join(", ");
  await env.DB.prepare(`UPDATE highlights SET ${fields} WHERE id = ? AND deleted_at IS NULL`)
    .bind(...Object.values(updates), id).run();
  return getHighlight(env, id);
}

export async function deleteHighlight(env: Env, id: string, now = new Date()) {
  const result = await env.DB.prepare("UPDATE highlights SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
    .bind(now.toISOString(), now.toISOString(), id).run();
  if ((result.meta?.changes ?? 0) !== 1) throw new DocumentError("Highlight not found", 404);
}
