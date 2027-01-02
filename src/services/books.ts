import type { Env } from "../types/env";
import { HttpError, shortHash } from "../lib/http";
import { ulid } from "./documents-core";
import { shiftDay } from "../utils/date";
import { normalizeShelfItem } from "../utils/normalizers";

// Books: EPUBs and PDFs read in the app. The files are in the private bucket
// (R2_PRIVATE, books/...) and are only ever read through /v1/books, behind the
// bearer token; nothing here touches the public bucket or the website.

export const BOOK_FORMATS = { epub: "application/epub+zip", pdf: "application/pdf" } as const;
export type BookFormat = keyof typeof BOOK_FORMATS;
export const BOOK_STATUSES = ["unread", "reading", "finished"] as const;
export type BookStatus = typeof BOOK_STATUSES[number];
export const READING_FORMATS = ["physical", "file"] as const;
export type ReadingFormat = typeof READING_FORMATS[number];
export const READING_KINDS = ["book", "document"] as const;
export type ReadingKind = typeof READING_KINDS[number];

const beforeBooksUnification = (error: unknown) =>
  error instanceof Error && /no such column: (reading_format|reading_kind)/i.test(error.message);

/** Normalizes a date or ISO timestamp string to full ISO-8601 UTC format. */
export function toIsoInstant(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const JUNK_OR_DOC_TITLE_PATTERNS = [
  /^(contents?|content list|table of contents|index|cover|layer\s+\d+|acknowledg(e)?ments?)$/i,
  /^\d+\s+index$/i,
  /^_[a-z0-9]{6,}$/i,
  /\b(whitepaper|compact guide|practical guide|data management 101|big book of|big archive|dmv\d*)\b/i,
  /\bpaper$/i,
  /\bebook$/i,
];

/** Classifies obvious loose guides, papers, manuals, or junk metadata titles as 'document'. */
export function inferReadingKind(title: string): ReadingKind {
  const trimmed = title.trim();
  if (!trimmed) return "document";
  return JUNK_OR_DOC_TITLE_PATTERNS.some((re) => re.test(trimmed)) ? "document" : "book";
}

/**
 * Produces atomic D1 UPDATE statements keeping linked `books` rows in sync with
 * their canonical `shelf_items` row status and reading dates.
 */
export function syncShelfToBooksStatements(
  db: D1Database,
  shelfId: number,
  status: string | null | undefined,
  dates: { startedAt?: string | null; completedAt?: string | null; explicitCompletedAt?: boolean },
  updatedAt: string,
): D1PreparedStatement[] {
  if (status === undefined) return [];
  const startedIso = toIsoInstant(dates.startedAt) ?? updatedAt;
  if (status === "completed") {
    if (dates.explicitCompletedAt) {
      const completedIso = toIsoInstant(dates.completedAt) ?? updatedAt;
      return [
        db.prepare(
          `UPDATE books
           SET status = 'finished',
               finished_at = ?,
               started_at = COALESCE(started_at, ?),
               updated_at = ?
           WHERE shelf_item_id = ? AND deleted_at IS NULL`,
        ).bind(completedIso, startedIso, updatedAt, shelfId),
      ];
    }
    const completedIso = toIsoInstant(dates.completedAt);
    return [
      db.prepare(
        `UPDATE books
         SET status = 'finished',
             finished_at = COALESCE(?, finished_at, ?),
             started_at = COALESCE(started_at, ?),
             updated_at = ?
         WHERE shelf_item_id = ? AND deleted_at IS NULL`,
      ).bind(completedIso, updatedAt, startedIso, updatedAt, shelfId),
    ];
  }
  if (status === "reading") {
    return [
      db.prepare(
        `UPDATE books
         SET status = 'reading',
             started_at = COALESCE(started_at, ?),
             finished_at = NULL,
             updated_at = ?
         WHERE shelf_item_id = ? AND deleted_at IS NULL`,
      ).bind(startedIso, updatedAt, shelfId),
    ];
  }
  return [
    db.prepare(
      `UPDATE books
       SET status = 'unread',
           finished_at = NULL,
           updated_at = ?
       WHERE shelf_item_id = ? AND deleted_at IS NULL`,
    ).bind(updatedAt, shelfId),
  ];
}

/** The largest book file: 1 GB. */
export const MAX_BOOK = 1024 * 1024 * 1024;
/** Each multipart part but the last is exactly this long (R2 wants equal parts of 5 MiB or more; a Worker takes ~100 MB a request). */
export const PART_SIZE = 16 * 1024 * 1024;
/** An unfinished upload is offered again for this long; R2 drops unfinished multipart uploads after about a week. */
const RESUME_FOR_MS = 6 * 86_400_000;

export interface BookRow {
  id: string; title: string; author: string | null; format: BookFormat; file_key: string; file_size: number; sha256: string;
  cover_key: string | null; language: string | null; publisher: string | null; published: string | null;
  description: string | null; page_count: number | null; shelf_item_id: number | null; collections_json: string | null;
  status: BookStatus; progress: number; locator: string | null; position_at: string | null; position_device: string | null;
  started_at: string | null; finished_at: string | null; last_opened_at: string | null;
  added_at: string; updated_at: string; deleted_at: string | null;
}

export interface UploadRow {
  id: string; r2_upload_id: string; file_key: string; filename: string; format: BookFormat; content_type: string;
  size: number; sha256: string; part_size: number; created_at: string; completed_at: string | null; book_id: string | null;
}

export function privateBucket(env: Env): R2Bucket {
  if (!env.R2_PRIVATE) throw new HttpError(503, "Private storage is not configured", "unavailable");
  return env.R2_PRIVATE;
}

const apiBase = (env: Env) => env.API_BASE_URL?.replace(/\/$/, "") || "https://api.anuragd.me";

function parseJsonText(raw: string | null): unknown {
  if (raw === null) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

function collectionsOf(raw: string | null): string[] {
  const value = parseJsonText(raw);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function presentBook(env: Env, row: BookRow) {
  const base = `${apiBase(env)}/v1/books/${row.id}`;
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    format: row.format,
    content_type: BOOK_FORMATS[row.format],
    file_key: row.file_key,
    file_size: row.file_size,
    file_url: `${base}/file`,
    sha256: row.sha256,
    cover_key: row.cover_key,
    // ?v= changes with the cover, so a client may keep an image by its url.
    cover_url: row.cover_key ? `${base}/cover?v=${shortHash(row.cover_key)}` : null,
    language: row.language,
    publisher: row.publisher,
    published: row.published,
    description: row.description,
    page_count: row.page_count,
    shelf_item_id: row.shelf_item_id,
    collections: collectionsOf(row.collections_json),
    status: row.status,
    progress: row.progress,
    locator: parseJsonText(row.locator),
    position_at: row.position_at,
    position_device: row.position_device,
    started_at: row.started_at,
    finished_at: row.finished_at,
    last_opened_at: row.last_opened_at,
    added_at: row.added_at,
    updated_at: row.updated_at,
  };
}

export type Book = ReturnType<typeof presentBook>;

// MARK: Reads

export async function listBooks(env: Env, options: { limit: number; after: [string, string] | null; status?: BookStatus }) {
  const where = ["deleted_at IS NULL"];
  const binds: unknown[] = [];
  if (options.status) { where.push("status = ?"); binds.push(options.status); }
  if (options.after) {
    where.push("(added_at < ? OR (added_at = ? AND id < ?))");
    binds.push(options.after[0], options.after[0], options.after[1]);
  }
  const { results } = await env.DB.prepare(
    `SELECT * FROM books WHERE ${where.join(" AND ")} ORDER BY added_at DESC, id DESC LIMIT ?`,
  ).bind(...binds, options.limit + 1).all<BookRow>();
  return results;
}

export async function getBook(env: Env, id: string): Promise<BookRow> {
  const row = await env.DB.prepare("SELECT * FROM books WHERE id = ? AND deleted_at IS NULL").bind(id).first<BookRow>();
  if (!row) throw new HttpError(404, "Book not found");
  return row;
}

// MARK: Uploads

export function formatOf(filename: string, contentType?: string | null): BookFormat | null {
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (ext === "epub" || ext === "pdf") return ext;
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (type === BOOK_FORMATS.epub) return "epub";
  if (type === BOOK_FORMATS.pdf) return "pdf";
  return null;
}

export const partCount = (size: number, partSize: number) => Math.max(1, Math.ceil(size / partSize));

/** How long part `n` (1-based) of an upload must be. */
export const partLength = (upload: Pick<UploadRow, "size" | "part_size">, n: number) =>
  n < partCount(upload.size, upload.part_size) ? upload.part_size : upload.size - upload.part_size * (partCount(upload.size, upload.part_size) - 1);

export function presentUpload(upload: UploadRow, uploaded: number[]) {
  return {
    upload_id: upload.id,
    key: upload.file_key,
    part_size: upload.part_size,
    part_count: partCount(upload.size, upload.part_size),
    uploaded_parts: uploaded,
    size: upload.size,
    sha256: upload.sha256,
    format: upload.format,
    content_type: upload.content_type,
  };
}

export async function findBySha(env: Env, sha256: string) {
  return env.DB.prepare("SELECT * FROM books WHERE sha256 = ?").bind(sha256).first<BookRow>();
}

/** The book with this file, brought back if it had been deleted (its file was never removed). */
export async function existingBook(env: Env, sha256: string, now = new Date()): Promise<{ book: BookRow; restored: boolean } | null> {
  const row = await findBySha(env, sha256);
  if (!row) return null;
  if (row.deleted_at === null) return { book: row, restored: false };
  await env.DB.prepare("UPDATE books SET deleted_at = NULL, updated_at = ? WHERE id = ?").bind(now.toISOString(), row.id).run();
  return { book: await getBook(env, row.id), restored: true };
}

export async function uploadedParts(env: Env, uploadId: string) {
  const { results } = await env.DB.prepare(
    "SELECT part_number, etag, size FROM book_upload_parts WHERE upload_id = ? ORDER BY part_number",
  ).bind(uploadId).all<{ part_number: number; etag: string; size: number }>();
  return results;
}

/** An unfinished upload of the same file, recent enough for R2 to still hold its parts. */
export async function resumableUpload(env: Env, sha256: string, size: number, now = new Date()) {
  return env.DB.prepare(
    `SELECT * FROM book_uploads WHERE sha256 = ? AND size = ? AND completed_at IS NULL AND created_at > ?
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(sha256, size, new Date(now.getTime() - RESUME_FOR_MS).toISOString()).first<UploadRow>();
}

export async function startUpload(env: Env, input: { filename: string; size: number; sha256: string; format: BookFormat }, now = new Date()) {
  const id = ulid(now.getTime());
  const key = `books/${id}.${input.format}`;
  const contentType = BOOK_FORMATS[input.format];
  const multipart = await privateBucket(env).createMultipartUpload(key, {
    httpMetadata: { contentType, cacheControl: "private, max-age=31536000, immutable" },
    customMetadata: { sha256: input.sha256 },
  });
  await env.DB.prepare(
    `INSERT INTO book_uploads (id, r2_upload_id, file_key, filename, format, content_type, size, sha256, part_size, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, multipart.uploadId, key, input.filename, input.format, contentType, input.size, input.sha256, PART_SIZE, now.toISOString()).run();
  return (await getUpload(env, id))!;
}

export async function getUpload(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM book_uploads WHERE id = ?").bind(id).first<UploadRow>();
}

export async function storePart(env: Env, upload: UploadRow, n: number, data: ArrayBuffer, now = new Date()) {
  const part = await privateBucket(env).resumeMultipartUpload(upload.file_key, upload.r2_upload_id).uploadPart(n, data);
  await env.DB.prepare(
    `INSERT INTO book_upload_parts (upload_id, part_number, etag, size, uploaded_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (upload_id, part_number) DO UPDATE SET etag = excluded.etag, size = excluded.size, uploaded_at = excluded.uploaded_at`,
  ).bind(upload.id, n, part.etag, data.byteLength, now.toISOString()).run();
  return part;
}

export interface BookMetadata {
  title?: string | null; author?: string | null; format?: BookFormat | null; language?: string | null; publisher?: string | null;
  published?: string | null; description?: string | null; page_count?: number | null;
}

const titleFromFilename = (filename: string) => filename.replace(/\.(epub|pdf)$/i, "").replace(/[_]+/g, " ").trim() || "Untitled";

export async function insertBook(env: Env, upload: UploadRow, size: number, meta: BookMetadata, now = new Date()): Promise<{ book: BookRow; shelfCreated: boolean }> {
  const title = meta.title?.trim() || titleFromFilename(upload.filename);
  const author = meta.author?.trim() || null;
  const stamp = now.toISOString();
  let shelfItemId = await matchShelfItem(env, title, author);
  let shelfCreated = false;
  if (shelfItemId === null) {
    const totalPages = meta.page_count && meta.page_count > 0 ? meta.page_count : null;
    const readingKind = inferReadingKind(title);
    try {
      const insertShelf = await env.DB.prepare(
        `INSERT INTO shelf_items (
           type, title, author, image_url, tags_json, date_added, published,
           status, progress_current, progress_total, progress_unit,
           showcase, reading_format, reading_kind, metadata_json, created_at, updated_at
         ) VALUES ('book', ?, ?, NULL, '[]', ?, 0, 'library', NULL, ?, ?, 0, 'file', ?, ?, ?, ?)`,
      ).bind(
        title,
        author,
        stamp,
        totalPages,
        totalPages !== null ? "page" : null,
        readingKind,
        JSON.stringify({ reading_format: "file" }),
        stamp,
        stamp,
      ).run();
      const insertedId = Number((insertShelf as { meta?: { last_row_id?: number } }).meta?.last_row_id);
      if (Number.isInteger(insertedId) && insertedId > 0) {
        shelfItemId = insertedId;
        shelfCreated = true;
      }
    } catch (error) {
      if (beforeBooksUnification(error)) {
        try {
          const fallbackShelf = await env.DB.prepare(
            `INSERT INTO shelf_items (
               type, title, author, image_url, tags_json, date_added, published,
               status, progress_current, progress_total, progress_unit,
               showcase, metadata_json, created_at, updated_at
             ) VALUES ('book', ?, ?, NULL, '[]', ?, 0, 'library', NULL, ?, ?, 0, ?, ?, ?)`,
          ).bind(
            title,
            author,
            stamp,
            totalPages,
            totalPages !== null ? "page" : null,
            JSON.stringify({ reading_format: "file" }),
            stamp,
            stamp,
          ).run();
          const insertedId = Number((fallbackShelf as { meta?: { last_row_id?: number } }).meta?.last_row_id);
          if (Number.isInteger(insertedId) && insertedId > 0) {
            shelfItemId = insertedId;
            shelfCreated = true;
          }
        } catch {
          shelfItemId = null;
        }
      } else {
        shelfItemId = null;
      }
    }
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO books (id, title, author, format, file_key, file_size, sha256, language, publisher, published, description,
        page_count, shelf_item_id, collections_json, status, progress, added_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'unread', 0, ?, ?)`,
    ).bind(upload.id, title, author, upload.format, upload.file_key, size, upload.sha256, meta.language?.trim() || null,
      meta.publisher?.trim() || null, meta.published?.trim() || null, meta.description?.trim() || null, meta.page_count ?? null,
      shelfItemId, stamp, stamp),
    env.DB.prepare("UPDATE book_uploads SET completed_at = ?, book_id = ? WHERE id = ?").bind(stamp, upload.id, upload.id),
  ]);
  return { book: await getBook(env, upload.id), shelfCreated };
}

// MARK: Shelf

/** A title compared loosely: lower case, no subtitle, letters and digits only. */
export function looseTitle(title: string): string {
  return title.toLowerCase().split(/:| - | — /)[0].normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");
}

const surname = (author: string) => author.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]+/gu, " ").trim().split(/\s+/).pop() ?? "";

/**
 * The shelf's book (shelf_items, type 'book') this is, when that is obvious:
 * exactly one with the same title (subtitles aside) whose author, when both
 * have one, shares the surname. Otherwise none; the app can link it by hand.
 */
export async function matchShelfItem(env: Env, title: string, author: string | null): Promise<number | null> {
  const want = looseTitle(title);
  if (!want) return null;
  let rows: Array<{ id: number; title: string | null; author: string | null }>;
  try {
    rows = (await env.DB.prepare("SELECT id, title, author FROM shelf_items WHERE type = 'book' AND title IS NOT NULL")
      .all<{ id: number; title: string | null; author: string | null }>()).results;
  } catch {
    return null;
  }
  const sameTitle = rows.filter((r) => r.title && looseTitle(r.title) === want);
  if (author) {
    const wantSurname = surname(author.split(/,|&| and /)[0]);
    const authorMatches = sameTitle.filter((r) =>
      r.author && r.author.split(/,|&| and /).some((a) => surname(a) === wantSurname),
    );
    if (authorMatches.length === 1) return authorMatches[0].id;
    if (authorMatches.length > 1) return null;
    const untitledAuthor = sameTitle.filter((r) => !r.author);
    return untitledAuthor.length === 1 ? untitledAuthor[0].id : null;
  }
  return sameTitle.length === 1 ? sameTitle[0].id : null;
}

export async function requireShelfBook(env: Env, id: number) {
  const row = await env.DB.prepare("SELECT id FROM shelf_items WHERE id = ? AND type = 'book'").bind(id).first();
  if (!row) throw new HttpError(404, "Shelf book not found");
}

/**
 * Extracts a 1-based page number from a ReadingLocator (either a parsed object
 * or a JSON string, as sent by the native apps).
 */
export function extractLocatorPage(locator: unknown): number | null {
  let value: unknown = locator;
  for (let i = 0; i < 2 && typeof value === "string"; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const record = value as { href?: unknown; locations?: { position?: unknown; anchor?: unknown } };
  const position = record.locations?.position;
  if (typeof position === "number" && Number.isInteger(position) && position >= 0) {
    return position + 1;
  }
  const anchor = record.locations?.anchor;
  if (typeof anchor === "string") {
    const match = anchor.match(/^page:(\d+)$/);
    if (match) return Number(match[1]) + 1;
  }
  if (typeof record.href === "string") {
    const match = record.href.match(/^#page=(\d+)$/);
    if (match) {
      const page = Number(match[1]);
      return Number.isInteger(page) && page >= 1 ? page : null;
    }
  }
  return null;
}

/** Maps a book file's format, page count, locator and progress (0–1) onto shelf_items progress fields. */
export function bookShelfProgress(
  book: Pick<BookRow, "format" | "page_count">,
  locator: unknown,
  progress: number,
): { progress_current: number | null; progress_total: number | null; progress_unit: string | null } {
  const totalPages = book.page_count && book.page_count > 0 ? book.page_count : null;
  if (book.format === "pdf") {
    const page = extractLocatorPage(locator);
    if (page !== null) {
      return { progress_current: page, progress_total: totalPages, progress_unit: "page" };
    }
    if (totalPages !== null) {
      return { progress_current: null, progress_total: totalPages, progress_unit: "page" };
    }
  }
  if (progress > 0) {
    const pct = progress >= 0.995 ? 100 : Math.max(1, Math.min(99, Math.round(progress * 100)));
    return { progress_current: pct, progress_total: 100, progress_unit: "percent" };
  }
  return {
    progress_current: null,
    progress_total: totalPages,
    progress_unit: totalPages !== null ? "page" : null,
  };
}

/**
 * Syncs a newly accepted book reading position onto its linked shelf_items row
 * without ever flipping `published` or regressing a `completed` book.
 * Returns the updated normalized shelf item when changed, or null.
 */
export async function syncBookPositionToShelf(
  env: Env,
  book: BookRow,
  locator: unknown,
  progress: number,
  at: string,
  now = new Date(),
): Promise<Record<string, unknown> | null> {
  if (book.shelf_item_id == null) return null;
  const derived = bookShelfProgress(book, locator, progress);
  if (progress <= 0 && derived.progress_current == null) return null;

  type ShelfPosRow = {
    id: number; type: string; status: string | null; started_at: string | null;
    progress_total: number | null; metadata_json: string | null; reading_format?: string | null;
  };
  let shelf: ShelfPosRow | null;
  try {
    shelf = await env.DB.prepare(
      "SELECT id, type, status, started_at, progress_total, metadata_json, reading_format FROM shelf_items WHERE id = ? AND type = 'book'",
    ).bind(book.shelf_item_id).first<ShelfPosRow>();
  } catch (error) {
    if (!beforeBooksUnification(error)) throw error;
    shelf = await env.DB.prepare(
      "SELECT id, type, status, started_at, progress_total, metadata_json FROM shelf_items WHERE id = ? AND type = 'book'",
    ).bind(book.shelf_item_id).first<ShelfPosRow>();
  }
  if (!shelf || shelf.status === "completed") return null;
  const meta = parseJsonText(shelf.metadata_json);
  const readingFormat = shelf.reading_format
    ?? (meta && typeof meta === "object" ? (meta as { reading_format?: unknown }).reading_format : null);
  if (readingFormat === "physical") {
    return null;
  }

  const stamp = now.toISOString();
  const nextTotal = derived.progress_unit === "percent"
    ? 100
    : (derived.progress_total ?? shelf.progress_total);
  const wasReading = shelf.status === "reading";

  await env.DB.prepare(
    `UPDATE shelf_items
     SET status = 'reading',
         started_at = COALESCE(started_at, ?),
         progress_current = ?,
         progress_total = ?,
         progress_unit = ?,
         updated_at = ?
     WHERE id = ? AND type = 'book' AND COALESCE(status, '') <> 'completed'`,
  ).bind(at, derived.progress_current, nextTotal, derived.progress_unit, stamp, shelf.id).run();

  if (!wasReading) {
    const existingStart = await env.DB.prepare(
      "SELECT 1 FROM shelf_log WHERE item_id = ? AND kind = 'started' LIMIT 1",
    ).bind(shelf.id).first();
    if (!existingStart) {
      await env.DB.prepare(
        `INSERT INTO shelf_log (item_id, kind, logged_at, status, progress_current, progress_total, progress_unit, rewatch, created_at)
         VALUES (?, 'started', ?, 'reading', ?, ?, ?, 0, ?)`,
      ).bind(shelf.id, at, derived.progress_current, nextTotal, derived.progress_unit, stamp).run();
    }
  }

  const updated = await env.DB.prepare("SELECT * FROM shelf_items WHERE id = ?").bind(shelf.id).first<Record<string, unknown>>();
  return updated ? normalizeShelfItem(updated) : null;
}

/**
 * Ensures a book file has a linked shelf_items row (always private: published = 0,
 * image_url = NULL so private cover keys never leak onto the public site).
 */
export async function ensureShelfForBook(
  env: Env,
  book: BookRow,
  options: { status?: string; readingFormat?: ReadingFormat; readingKind?: ReadingKind } = {},
  now = new Date(),
): Promise<{ book: BookRow; shelf_item: Record<string, unknown>; created: boolean }> {
  if (book.shelf_item_id != null) {
    const existing = await env.DB.prepare("SELECT * FROM shelf_items WHERE id = ? AND type = 'book'")
      .bind(book.shelf_item_id).first<Record<string, unknown>>();
    if (existing) {
      return { book, shelf_item: normalizeShelfItem(existing), created: false };
    }
  }

  const stamp = now.toISOString();
  const status = options.status
    ?? (book.status === "finished" || book.progress >= 0.995
      ? "completed"
      : book.status === "reading" || book.progress > 0
        ? "reading"
        : "want_to_read");
  const derived = bookShelfProgress(book, parseJsonText(book.locator), book.progress);
  const startedAt = book.started_at ?? (status === "reading" ? (book.position_at ?? book.last_opened_at ?? stamp) : null);
  const completedAt = status === "completed" ? (book.finished_at ?? stamp) : null;
  const readingFormat = options.readingFormat ?? "file";
  const readingKind = options.readingKind ?? inferReadingKind(book.title);
  const metadataJson = JSON.stringify({ reading_format: readingFormat });

  let insert: D1Result;
  try {
    insert = await env.DB.prepare(
      `INSERT INTO shelf_items (
         type, title, author, image_url, tags_json, date_added, published,
         status, started_at, completed_at, progress_current, progress_total, progress_unit,
         showcase, reading_format, reading_kind, metadata_json, created_at, updated_at
       ) VALUES ('book', ?, ?, NULL, '[]', ?, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    ).bind(
      book.title,
      book.author,
      stamp,
      status,
      startedAt,
      completedAt,
      derived.progress_current,
      derived.progress_total,
      derived.progress_unit,
      readingFormat,
      readingKind,
      metadataJson,
      stamp,
      stamp,
    ).run();
  } catch (error) {
    if (!beforeBooksUnification(error)) throw error;
    insert = await env.DB.prepare(
      `INSERT INTO shelf_items (
         type, title, author, image_url, tags_json, date_added, published,
         status, started_at, completed_at, progress_current, progress_total, progress_unit,
         showcase, metadata_json, created_at, updated_at
       ) VALUES ('book', ?, ?, NULL, '[]', ?, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).bind(
      book.title,
      book.author,
      stamp,
      status,
      startedAt,
      completedAt,
      derived.progress_current,
      derived.progress_total,
      derived.progress_unit,
      metadataJson,
      stamp,
      stamp,
    ).run();
  }

  const shelfId = Number((insert as { meta?: { last_row_id?: number } }).meta?.last_row_id);
  await env.DB.prepare("UPDATE books SET shelf_item_id = ?, updated_at = ? WHERE id = ?")
    .bind(shelfId, stamp, book.id).run();

  const [updatedBook, shelfRow] = await Promise.all([
    getBook(env, book.id),
    env.DB.prepare("SELECT * FROM shelf_items WHERE id = ?").bind(shelfId).first<Record<string, unknown>>(),
  ]);
  return {
    book: updatedBook,
    shelf_item: normalizeShelfItem(shelfRow!),
    created: true,
  };
}

/**
 * Links existing active unlinked books to obvious shelf matches or creates private
 * canonical shelf_items rows (published = 0, image_url = NULL, reading_format = "file").
 */
export async function backfillUnlinkedBooks(
  env: Env,
  now = new Date(),
): Promise<{ matched: number; created: number; total_processed: number; remaining_unlinked: number }> {
  const stamp = now.toISOString();
  const [unlinkedRes, takenRes] = await Promise.all([
    env.DB.prepare("SELECT * FROM books WHERE deleted_at IS NULL AND shelf_item_id IS NULL ORDER BY added_at ASC").all<BookRow>(),
    env.DB.prepare("SELECT DISTINCT shelf_item_id FROM books WHERE deleted_at IS NULL AND shelf_item_id IS NOT NULL").all<{ shelf_item_id: number }>(),
  ]);
  const taken = new Set<number>(takenRes.results.map((r) => r.shelf_item_id));
  let matched = 0;
  let created = 0;

  for (const book of unlinkedRes.results) {
    const matchedId = await matchShelfItem(env, book.title, book.author);
    if (matchedId !== null && !taken.has(matchedId)) {
      await env.DB.prepare("UPDATE books SET shelf_item_id = ?, updated_at = ? WHERE id = ?")
        .bind(matchedId, stamp, book.id).run();
      taken.add(matchedId);
      matched += 1;
    } else {
      const status = book.status === "finished" || book.progress >= 0.995
        ? "completed"
        : book.status === "reading" || book.progress > 0
          ? "reading"
          : "library";
      const result = await ensureShelfForBook(env, book, { status, readingFormat: "file" }, now);
      if (result.book.shelf_item_id != null) taken.add(result.book.shelf_item_id);
      created += 1;
    }
  }

  const remaining = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM books WHERE deleted_at IS NULL AND shelf_item_id IS NULL",
  ).first<{ n: number }>();

  return {
    matched,
    created,
    total_processed: matched + created,
    remaining_unlinked: remaining?.n ?? 0,
  };
}

// MARK: Stats

/** One sitting's minutes, rounded, never negative. */
export const sessionMinutes = (startedAt: string, endedAt: string) =>
  Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 60_000));

/**
 * Reading stats for a year: minutes per local day (a sitting counts on the day
 * it started), the books finished in it, and streaks. The current streak runs
 * to today, or to yesterday while today has no reading yet.
 */
export function readingStats(
  sessions: Array<{ started_at: string; ended_at: string }>,
  finished: Array<{ id: string; title: string; author: string | null; finished_at: string }>,
  year: number, dayOf: (at: string) => string, today: string,
) {
  const perDay = new Map<string, { minutes: number; sessions: number }>();
  for (const s of sessions) {
    const day = dayOf(s.started_at);
    const entry = perDay.get(day) ?? { minutes: 0, sessions: 0 };
    entry.minutes += sessionMinutes(s.started_at, s.ended_at);
    entry.sessions += 1;
    perDay.set(day, entry);
  }
  const read = (day: string) => (perDay.get(day)?.sessions ?? 0) > 0;
  const prefix = `${year}-`;
  const days = [...perDay.entries()].filter(([day]) => day.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, minutes: v.minutes, sessions: v.sessions }));

  let current = 0;
  let cursor = read(today) ? today : shiftDay(today, -1);
  while (read(cursor)) { current += 1; cursor = shiftDay(cursor, -1); }

  let longest = 0;
  let run = 0;
  let last: string | null = null;
  for (const { date } of days) {
    run = last && shiftDay(last, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    last = date;
  }

  const finishedInYear = finished.filter((b) => dayOf(b.finished_at).startsWith(prefix))
    .sort((a, b) => a.finished_at.localeCompare(b.finished_at));
  return {
    year,
    total_minutes: days.reduce((sum, d) => sum + d.minutes, 0),
    reading_days: days.length,
    days,
    books_finished: finishedInYear.length,
    finished: finishedInYear,
    streak: { current, longest, today: read(today) },
  };
}
