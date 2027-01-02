import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { HttpError, appErrors, body, cursorFrom, fail, later, limitFrom, list, notModified, objectBody, ok, page, parse } from "../lib/http";
import { normalizeShelfItem } from "../utils/normalizers";
import { normalizeLogRow } from "./shelf-diary";
import type { JsonRecord } from "../types/common";
import { receivePhoto } from "../lib/private-photos";
import { fillBookCatalog } from "../services/book-catalog";
import {
  apiTags,
  authSecurity,
  cursorQuery,
  openApiJsonRequestBody,
  openApiRegistry,
  openApiResponse,
  pageFields,
  structuredCreatedResponses,
  structuredErrorSchema,
  structuredOkResponses,
} from "../schemas/openapi";
import {
  BOOK_FORMATS,
  BOOK_STATUSES,
  MAX_BOOK,
  type BookRow,
  type UploadRow,
  backfillUnlinkedBooks,
  ensureShelfForBook,
  existingBook,
  findBySha,
  formatOf,
  getBook,
  getUpload,
  insertBook,
  listBooks,
  partCount,
  partLength,
  presentBook,
  presentUpload,
  privateBucket,
  readingStats,
  requireShelfBook,
  resumableUpload,
  startUpload,
  storePart,
  syncBookPositionToShelf,
  uploadedParts,
} from "../services/books";
import { dayIn } from "./journal";
import { ulid } from "../services/documents-core";

// /v1/books: the library read in the app. Files and covers are in the private
// bucket and come back only through these authenticated routes.
const app = appErrors(new Hono<{ Bindings: Env }>(), "Books request");

const TAG = "Books";

apiTags.push({
  name: TAG,
  description: `Books read in the app: EPUBs and PDFs, kept in the private bucket (never the public media bucket, never \
the website), with the reading position, reading time and status synced between devices.

**Adding a book.** POST /v1/books/uploads with the file's name, size and SHA-256. A file already in the library answers \
{duplicate: book} and nothing is uploaded. Otherwise the answer has an upload_id and part_size: PUT each part \
(1-based, every part exactly part_size bytes but the last) to /v1/books/uploads/{upload_id}/parts/{n}, then POST \
/complete with the metadata read from the file. An unfinished upload of the same file is offered again with the parts \
already stored (uploaded_parts), so a big file resumes. Files up to 1 GB. Then POST the cover image the app extracted \
to /v1/books/{id}/cover.

**Reading.** GET /v1/books/{id}/file streams the file with Range requests and a strong ETag. PUT /position whenever \
the place changes; the newest \`at\` wins, so an older device can't move you back. POST /sessions for each sitting; \
GET /v1/books/stats?year= adds them up by day. Highlights, notes and bookmarks are ordinary highlights with \
document_id book:<id> (/v1/highlights), so they sit in the same list as articles'.`,
});

/* ── Schemas ─────────────────────────────────────────────────────────── */

const isoInstant = z.string().trim().refine((v) => !Number.isNaN(Date.parse(v)), "must be an ISO date-time")
  .transform((v) => new Date(v).toISOString());
const shortText = (max: number) => z.string().trim().max(max);
const Collections = z.array(z.string().trim().min(1).max(100)).max(50)
  .transform((names) => [...new Set(names)]);

const formatSchema = z.enum(["epub", "pdf"]);
const statusSchema = z.enum(BOOK_STATUSES);

const bookSchema = z.object({
  id: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  format: formatSchema,
  content_type: z.string().openapi({ description: "application/epub+zip or application/pdf" }),
  file_key: z.string().openapi({ description: "Where the file is in the private bucket" }),
  file_size: z.number().int(),
  file_url: z.string().openapi({ description: "GET it (with the bearer token) for the file; Range requests work" }),
  sha256: z.string(),
  cover_key: z.string().nullable(),
  cover_url: z.string().nullable().openapi({ description: "Our own authenticated route; ?v= changes with the cover" }),
  language: z.string().nullable(),
  publisher: z.string().nullable(),
  published: z.string().nullable(),
  description: z.string().nullable(),
  page_count: z.number().int().nullable(),
  shelf_item_id: z.number().int().nullable().openapi({ description: "The shelf's book (shelf_items, type book) this is" }),
  collections: z.array(z.string()),
  status: statusSchema,
  progress: z.number().openapi({ description: "0 to 1" }),
  locator: z.object({}).passthrough().nullable().openapi({ description: "The reading position, as the app wrote it (opaque JSON, answered as sent)" }),
  position_at: z.string().nullable().openapi({ description: "When that position was read" }),
  position_device: z.string().nullable(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  last_opened_at: z.string().nullable(),
  added_at: z.string(),
  updated_at: z.string(),
}).openapi("Book");

const idParams = z.object({ id: z.string() });

const CreateUpload = z.object({
  filename: z.string().trim().min(1).max(500),
  size: z.number().int().min(1).max(MAX_BOOK).openapi({ description: "Bytes, up to 1 GB" }),
  sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters").transform((v) => v.toLowerCase()),
  content_type: z.string().max(200).nullish(),
});

const uploadSchema = z.object({
  upload_id: z.string(),
  key: z.string(),
  part_size: z.number().int(),
  part_count: z.number().int(),
  uploaded_parts: z.array(z.number().int()).openapi({ description: "Parts already stored (resuming an upload)" }),
  size: z.number().int(),
  sha256: z.string(),
  format: formatSchema,
  content_type: z.string(),
});

const PartRef = z.object({
  part_number: z.number().int().min(1).optional(),
  partNumber: z.number().int().min(1).optional(),
  etag: z.string().min(1),
}).refine((p) => p.part_number !== undefined || p.partNumber !== undefined, "part_number is required");

const Metadata = z.object({
  title: shortText(1000).nullish(),
  author: shortText(1000).nullish(),
  format: formatSchema.nullish().openapi({ description: "Informational; the format is the file's (from its name)" }),
  language: shortText(50).nullish(),
  publisher: shortText(500).nullish(),
  published: shortText(100).nullish(),
  description: z.string().max(20_000).nullish(),
  page_count: z.number().int().min(0).max(1_000_000).nullish(),
});

const CompleteUpload = z.object({
  parts: z.array(PartRef).max(10_000).optional().openapi({
    description: "Each part's {part_number, etag}; left out, the parts the API stored are used",
  }),
  metadata: Metadata.default({}),
});

const UpdateBook = z.object({
  title: z.string().trim().min(1).max(1000),
  author: shortText(1000).nullable(),
  collections: Collections,
  status: statusSchema,
  finished_at: isoInstant.nullable(),
  shelf_item_id: z.number().int().positive().nullable(),
}).partial().strict();

const SHELF_BOOK_STATUSES = ["library", "reading", "completed", "want_to_read", "paused", "dnf"] as const;
const EnsureShelf = z.object({
  status: z.enum(SHELF_BOOK_STATUSES).optional(),
});

const Position = z.object({
  locator: z.unknown().refine((v) => v !== undefined, "locator is required").openapi({ description: "Opaque JSON the app writes" }),
  progress: z.number().min(0).max(1),
  at: isoInstant.openapi({ description: "When the app read this position; the newest wins" }),
  device: shortText(100).nullish(),
});

const Session = z.object({
  started_at: isoInstant,
  ended_at: isoInstant,
  start_progress: z.number().min(0).max(1).nullish(),
  end_progress: z.number().min(0).max(1).nullish(),
  device: shortText(100).nullish(),
}).refine((s) => s.ended_at >= s.started_at, { message: "ended_at must not be before started_at", path: ["ended_at"] })
  .refine((s) => Date.parse(s.ended_at) - Date.parse(s.started_at) <= 24 * 3_600_000, { message: "a session is at most 24 hours", path: ["ended_at"] });

const sessionSchema = z.object({
  id: z.string(), book_id: z.string(), started_at: z.string(), ended_at: z.string(),
  start_progress: z.number().nullable(), end_progress: z.number().nullable(), device: z.string().nullable(),
  minutes: z.number().int(), created_at: z.string(),
});

const statsSchema = z.object({
  year: z.number().int(),
  tz: z.string(),
  total_minutes: z.number().int(),
  reading_days: z.number().int(),
  days: z.array(z.object({ date: z.string(), minutes: z.number().int(), sessions: z.number().int() })),
  books_finished: z.number().int(),
  finished: z.array(z.object({ id: z.string(), title: z.string(), author: z.string().nullable(), finished_at: z.string() })),
  streak: z.object({ current: z.number().int(), longest: z.number().int(), today: z.boolean() }),
});

/* ── OpenAPI ─────────────────────────────────────────────────────────── */

const fileResponses = (what: string) => ({
  200: { description: what },
  206: { description: "The requested byte range (Content-Range)" },
  304: { description: "Not modified (If-None-Match)" },
  404: openApiResponse(structuredErrorSchema, "Not found"),
  416: { description: "Range not satisfiable" },
});

openApiRegistry.registerPath({
  method: "get", path: "/v1/books", tags: [TAG], summary: "List books, newest added first", security: authSecurity,
  description: "Strong ETag from the body; send If-None-Match for a 304. Deleted books are left out.",
  request: { query: z.object({
    status: statusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(2000).optional().openapi({ description: "Default 500" }),
    cursor: cursorQuery,
  }) },
  responses: structuredOkResponses(z.object(pageFields(bookSchema))),
});
const MergeBooks = z.object({
  source_id: z.number().int().positive(),
  target_id: z.number().int().positive(),
}).refine((m) => m.source_id !== m.target_id, { message: "source_id and target_id must differ" });

openApiRegistry.registerPath({
  method: "get", path: "/v1/books/library", tags: [TAG], summary: "Unified Books snapshot (items, files, diary, highlight counts)", security: authSecurity,
  description: "Single D1 batch with a strong SHA-256 ETag; send If-None-Match for a 304.",
  responses: {
    ...structuredOkResponses(z.object({
      items: z.array(z.object({}).passthrough()),
      books: z.array(bookSchema),
      diary: z.array(z.object({}).passthrough()),
      highlight_counts: z.record(z.number().int()),
    })),
    304: { description: "Not modified (If-None-Match)" },
  },
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/merge", tags: [TAG], summary: "Merge a duplicate shelf book into a canonical target", security: authSecurity,
  description: "Atomically repoints book files, diary entries, and shelf:<id> highlights from source_id into target_id, fills missing metadata fields, and deletes source_id.",
  request: { body: openApiJsonRequestBody(MergeBooks) },
  responses: structuredOkResponses(z.object({
    ok: z.boolean(),
    merged_from: z.number().int(),
    item: z.object({}).passthrough(),
    books: z.array(bookSchema),
  })),
});
openApiRegistry.registerPath({
  method: "get", path: "/v1/books/stats", tags: [TAG], summary: "Reading time by day, books finished and streaks", security: authSecurity,
  description: "A sitting counts on the local day it started (tz, IANA; default UTC).",
  request: { query: z.object({ year: z.coerce.number().int().optional(), tz: z.string().optional() }) },
  responses: structuredOkResponses(statsSchema),
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/backfill-shelf", tags: [TAG], summary: "Link or create private shelf entries for unlinked books", security: authSecurity,
  description: "Idempotently matches active unlinked books to obvious shelf entries or creates private canonical shelf_items rows (published: false, image_url: null, reading_format: file).",
  responses: structuredOkResponses(z.object({
    matched: z.number().int(),
    created: z.number().int(),
    total_processed: z.number().int(),
    remaining_unlinked: z.number().int(),
  })),
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/uploads", tags: [TAG], summary: "Start uploading a book (or find it already there)", security: authSecurity,
  description: "201 with the upload; 200 with {duplicate: book} when a book with this SHA-256 exists (a deleted one is brought back, "
    + "restored: true). An unfinished upload of the same file is answered again with its uploaded_parts.",
  request: { body: openApiJsonRequestBody(CreateUpload) },
  responses: {
    ...structuredCreatedResponses(uploadSchema),
    200: openApiResponse(z.object({ duplicate: bookSchema, restored: z.boolean() }), "Already in the library"),
    413: openApiResponse(structuredErrorSchema, "Over 1 GB"),
    415: openApiResponse(structuredErrorSchema, "Not an EPUB or PDF"),
  },
});
openApiRegistry.registerPath({
  method: "put", path: "/v1/books/uploads/{upload_id}/parts/{n}", tags: [TAG], summary: "Upload one part (raw bytes)", security: authSecurity,
  description: "n is 1-based. Every part is exactly part_size bytes but the last, which is the rest. Sending a part again replaces it.",
  request: {
    params: z.object({ upload_id: z.string(), n: z.string() }),
    body: { content: { "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) } } },
  },
  responses: structuredOkResponses(z.object({ etag: z.string(), part_number: z.number().int(), size: z.number().int() })),
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/uploads/{upload_id}/complete", tags: [TAG], summary: "Finish an upload: the book", security: authSecurity,
  description: "201 with the new book. Completing again answers the same book (200). The shelf's book is linked when the title "
    + "and author match one obviously.",
  request: { params: z.object({ upload_id: z.string() }), body: openApiJsonRequestBody(CompleteUpload) },
  responses: { ...structuredCreatedResponses(bookSchema), 200: openApiResponse(bookSchema, "Already completed, or the file was already a book") },
});
openApiRegistry.registerPath({
  method: "delete", path: "/v1/books/uploads/{upload_id}", tags: [TAG], summary: "Give up an unfinished upload", security: authSecurity,
  request: { params: z.object({ upload_id: z.string() }) },
  responses: structuredOkResponses(z.object({ ok: z.boolean() })),
});
openApiRegistry.registerPath({
  method: "get", path: "/v1/books/{id}", tags: [TAG], summary: "Get a book", security: authSecurity,
  request: { params: idParams }, responses: structuredOkResponses(bookSchema),
});
openApiRegistry.registerPath({
  method: "patch", path: "/v1/books/{id}", tags: [TAG], summary: "Edit a book", security: authSecurity,
  description: "Only the fields sent change. status finished sets finished_at to now unless it is sent or already set; "
    + "status reading sets started_at when it was empty.",
  request: { params: idParams, body: openApiJsonRequestBody(UpdateBook) }, responses: structuredOkResponses(bookSchema),
});
openApiRegistry.registerPath({
  method: "delete", path: "/v1/books/{id}", tags: [TAG], summary: "Delete a book (soft: the file is kept)", security: authSecurity,
  description: "Uploading the same file again brings it back with its position and highlights.",
  request: { params: idParams }, responses: structuredOkResponses(z.object({ ok: z.boolean() })),
});
openApiRegistry.registerPath({
  method: "get", path: "/v1/books/{id}/file", tags: [TAG], summary: "The book's file", security: authSecurity,
  description: "Streams from the private bucket with its Content-Type, a strong ETag (the SHA-256) and Range support (one range).",
  request: { params: idParams }, responses: fileResponses("The file"),
});
openApiRegistry.registerPath({
  method: "get", path: "/v1/books/{id}/cover", tags: [TAG], summary: "The book's cover image", security: authSecurity,
  request: { params: idParams }, responses: fileResponses("The image"),
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/{id}/cover", tags: [TAG], summary: "Store the cover the app extracted", security: authSecurity,
  description: "The raw image as the body (JPEG, PNG, HEIC or WebP, up to 15 MB). Answers the book.",
  request: {
    params: idParams,
    body: { content: Object.fromEntries(["image/jpeg", "image/png", "image/heic", "image/webp"].map((t) => [t, { schema: z.string().openapi({ format: "binary" }) }])) },
  },
  responses: structuredOkResponses(bookSchema),
});
openApiRegistry.registerPath({
  method: "put", path: "/v1/books/{id}/position", tags: [TAG], summary: "Save the reading position (newest wins)", security: authSecurity,
  description: "Ignored when the book has a position read at or after `at` (applied: false; the book shows the newer one). "
    + "Otherwise also sets last_opened_at, started_at when empty, status reading unless the book is finished, and syncs "
    + "linked shelf_items progress (without changing published or regressing a completed book).",
  request: { params: idParams, body: openApiJsonRequestBody(Position) },
  responses: structuredOkResponses(bookSchema.extend({ applied: z.boolean() })),
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/{id}/shelf", tags: [TAG], summary: "Ensure a private shelf entry exists for this book", security: authSecurity,
  description: "Creates a private shelf_items row (published: false, image_url: null) linked to this book, or returns the existing one (200).",
  request: { params: idParams, body: openApiJsonRequestBody(EnsureShelf) },
  responses: {
    ...structuredCreatedResponses(z.object({ book: bookSchema, shelf_item: z.object({}).passthrough(), created: z.boolean() })),
    200: openApiResponse(z.object({ book: bookSchema, shelf_item: z.object({}).passthrough(), created: z.boolean() }), "Already linked to a shelf book"),
  },
});
openApiRegistry.registerPath({
  method: "post", path: "/v1/books/{id}/sessions", tags: [TAG], summary: "Record a reading sitting", security: authSecurity,
  description: "Sending the same sitting again (same start and device) answers the stored one (200) instead of counting it twice.",
  request: { params: idParams, body: openApiJsonRequestBody(Session) },
  responses: { ...structuredCreatedResponses(sessionSchema), 200: openApiResponse(sessionSchema, "Already recorded") },
});
openApiRegistry.registerPath({
  method: "get", path: "/v1/books/{id}/sessions", tags: [TAG], summary: "A book's sittings, newest first", security: authSecurity,
  request: { params: idParams }, responses: structuredOkResponses(z.object({ items: z.array(sessionSchema), next_cursor: z.null() })),
});

/* ── Routes ──────────────────────────────────────────────────────────── */

app.get("/", async (c) => {
  const limit = limitFrom(c, 500, 2000);
  const status = c.req.query("status");
  const rows = await listBooks(c.env, {
    limit,
    after: cursorFrom(c, 2) as [string, string] | null,
    status: status ? parse(statusSchema, status) : undefined,
  });
  const { items, next_cursor } = page(rows, limit, (row) => [row.added_at, row.id]);
  return list(c, items.map((row) => presentBook(c.env, row)), next_cursor);
});

app.get("/library", async (c) => {
  const [itemsRes, booksRes, diaryRes, countsRes] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT * FROM shelf_items WHERE type IN ('book', 'manga') ORDER BY date_added DESC, id DESC"),
    c.env.DB.prepare("SELECT * FROM books WHERE deleted_at IS NULL ORDER BY added_at DESC, id DESC"),
    c.env.DB.prepare(
      `SELECT l.*, s.type AS type, s.title AS title, s.author AS author, s.image_url AS image_url,
         s.cover_override_url AS cover_override_url, s.status AS item_status, s.published AS published
       FROM shelf_log l
       JOIN shelf_items s ON s.id = l.item_id
       WHERE s.type IN ('book', 'manga')
       ORDER BY l.logged_at DESC, l.id DESC
       LIMIT 200`,
    ),
    c.env.DB.prepare(
      `SELECT shelf_item_id, COUNT(*) AS n
       FROM (
         SELECT CASE
           WHEN h.document_id LIKE 'shelf:%' THEN CAST(substr(h.document_id, 7) AS INTEGER)
           ELSE b.shelf_item_id
         END AS shelf_item_id
         FROM highlights h
         LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
         WHERE h.deleted_at IS NULL
           AND COALESCE(h.kind, 'highlight') IN ('highlight', 'note')
           AND (
             (h.document_id LIKE 'shelf:%' AND CAST(substr(h.document_id, 7) AS INTEGER) > 0 AND h.document_id = 'shelf:' || CAST(substr(h.document_id, 7) AS INTEGER))
             OR (b.id IS NOT NULL AND b.shelf_item_id IS NOT NULL)
           )
       )
       WHERE shelf_item_id IS NOT NULL AND shelf_item_id > 0
       GROUP BY shelf_item_id`,
    ),
  ]);

  const items = ((itemsRes?.results ?? []) as JsonRecord[]).map(normalizeShelfItem);
  const books = ((booksRes?.results ?? []) as BookRow[]).map((row) => presentBook(c.env, row));
  const diary = ((diaryRes?.results ?? []) as JsonRecord[]).map(normalizeLogRow);
  const highlight_counts: Record<string, number> = {};
  for (const row of (countsRes?.results ?? []) as Array<{ shelf_item_id: number; n: number }>) {
    highlight_counts[String(row.shelf_item_id)] = Number(row.n);
  }

  const payload = JSON.stringify({ items, books, diary, highlight_counts });
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)));
  const etag = `"${Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const cached = notModified(c, etag);
  if (cached) return cached;
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ETag: etag, "Cache-Control": "private, no-cache" },
  });
});

app.post("/merge", async (c) => {
  const input = await body(c, MergeBooks);
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM shelf_items WHERE id IN (?, ?) AND type IN ('book', 'manga')",
  ).bind(input.source_id, input.target_id).all<JsonRecord>();
  const source = results.find((r) => Number(r.id) === input.source_id);
  const target = results.find((r) => Number(r.id) === input.target_id);
  if (!source || !target) return fail(c, 404, "Shelf book not found");

  const statusRank = (s: unknown) => {
    switch (s) {
      case "completed": return 4;
      case "reading": return 3;
      case "paused": return 2;
      case "dnf": return 2;
      case "want_to_read": return 1;
      default: return 0;
    }
  };
  const nextStatus = statusRank(source.status) > statusRank(target.status) ? source.status : target.status;
  const pickText = (a: unknown, b: unknown) =>
    typeof a === "string" && a.trim() ? a : (typeof b === "string" && b.trim() ? b : null);
  const targetNote = typeof target.note === "string" ? target.note.trim() : "";
  const sourceNote = typeof source.note === "string" ? source.note.trim() : "";
  const mergedNote = targetNote && sourceNote && targetNote !== sourceNote
    ? `${targetNote}\n\n${sourceNote}`
    : (targetNote || sourceNote || null);
  const startedCandidates = [target.started_at, source.started_at].filter((v): v is string => typeof v === "string" && v.length > 0).sort();
  const nextStarted = startedCandidates[0] ?? null;
  const updatedAt = new Date().toISOString();

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE shelf_items SET
         author = ?, image_url = ?, cover_override_url = ?, isbn = ?, goodreads_id = ?, apple_books_id = ?,
         progress_total = COALESCE(progress_total, ?),
         progress_unit = COALESCE(progress_unit, ?),
         rating = COALESCE(rating, ?),
         rating_scale = COALESCE(rating_scale, ?),
         note = ?,
         public_caption = ?,
         started_at = ?,
         completed_at = COALESCE(completed_at, ?),
         published = ?,
         status = ?,
         reading_format = COALESCE(reading_format, ?),
         updated_at = ?
       WHERE id = ?`,
    ).bind(
      pickText(target.author, source.author),
      pickText(target.image_url, source.image_url),
      pickText(target.cover_override_url, source.cover_override_url),
      pickText(target.isbn, source.isbn),
      pickText(target.goodreads_id, source.goodreads_id),
      pickText(target.apple_books_id, source.apple_books_id),
      source.progress_total ?? null,
      source.progress_unit ?? null,
      source.rating ?? null,
      source.rating_scale ?? null,
      mergedNote,
      pickText(target.public_caption, source.public_caption),
      nextStarted,
      source.completed_at ?? null,
      Number(target.published) === 1 || Number(source.published) === 1 ? 1 : 0,
      nextStatus ?? null,
      source.reading_format ?? null,
      updatedAt,
      input.target_id,
    ),
    c.env.DB.prepare("UPDATE books SET shelf_item_id = ?, updated_at = ? WHERE shelf_item_id = ?")
      .bind(input.target_id, updatedAt, input.source_id),
    c.env.DB.prepare("UPDATE shelf_log SET item_id = ? WHERE item_id = ?")
      .bind(input.target_id, input.source_id),
    c.env.DB.prepare("UPDATE highlights SET document_id = ?, updated_at = ? WHERE document_id = ?")
      .bind(`shelf:${input.target_id}`, updatedAt, `shelf:${input.source_id}`),
    c.env.DB.prepare("DELETE FROM shelf_items WHERE id = ?").bind(input.source_id),
  ]);

  const [itemRes, booksRes] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT * FROM shelf_items WHERE id = ?").bind(input.target_id),
    c.env.DB.prepare("SELECT * FROM books WHERE shelf_item_id = ? AND deleted_at IS NULL").bind(input.target_id),
  ]);
  const itemRow = (itemRes?.results?.[0] ?? null) as JsonRecord | null;
  const linkedBooks = (booksRes?.results ?? []) as BookRow[];
  return ok(c, {
    ok: true,
    merged_from: input.source_id,
    item: itemRow ? normalizeShelfItem(itemRow) : null,
    books: linkedBooks.map((book) => presentBook(c.env, book)),
  });
});

app.get("/stats", async (c) => {
  const nowYear = new Date().getUTCFullYear();
  const yearText = c.req.query("year");
  const year = yearText ? parse(z.coerce.number().int().min(2000).max(2100), yearText) : nowYear;
  const tz = c.req.query("tz") || "UTC";
  const dayOf = dayIn(tz);
  const [sessions, finished] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT started_at, ended_at FROM book_sessions ORDER BY started_at"),
    c.env.DB.prepare("SELECT id, title, author, finished_at FROM books WHERE deleted_at IS NULL AND finished_at IS NOT NULL"),
  ]);
  const stats = readingStats(
    sessions.results as Array<{ started_at: string; ended_at: string }>,
    finished.results as Array<{ id: string; title: string; author: string | null; finished_at: string }>,
    year, dayOf, dayOf(new Date().toISOString()),
  );
  const { year: _year, ...rest } = stats;
  return ok(c, { year, tz, ...rest });
});

app.post("/backfill-shelf", async (c) => {
  const result = await backfillUnlinkedBooks(c.env);
  return ok(c, result);
});

// MARK: Uploads

app.post("/uploads", async (c) => {
  const input = await body(c, CreateUpload);
  const format = formatOf(input.filename, input.content_type);
  if (!format) return fail(c, 415, "Send an EPUB or a PDF", { code: "unsupported" });
  privateBucket(c.env);
  const existing = await existingBook(c.env, input.sha256);
  if (existing) {
    let book = existing.book;
    if (existing.restored && book.shelf_item_id == null) {
      const status = book.status === "finished" || book.progress >= 0.995
        ? "completed"
        : book.status === "reading" || book.progress > 0
          ? "reading"
          : "library";
      const ensured = await ensureShelfForBook(c.env, book, { status, readingFormat: "file" });
      book = ensured.book;
      if (ensured.created && book.shelf_item_id != null) {
        later(c)?.(fillBookCatalog(c.env.DB, book.shelf_item_id).catch(() => undefined));
      }
    }
    return ok(c, { duplicate: presentBook(c.env, book), restored: existing.restored });
  }
  const resumable = await resumableUpload(c.env, input.sha256, input.size);
  if (resumable) {
    const parts = await uploadedParts(c.env, resumable.id);
    return ok(c, presentUpload(resumable, parts.map((p) => p.part_number)), 201);
  }
  const upload = await startUpload(c.env, { filename: input.filename, size: input.size, sha256: input.sha256, format });
  return ok(c, presentUpload(upload, []), 201);
});

async function openUpload(env: Env, id: string): Promise<UploadRow> {
  const upload = await getUpload(env, id);
  if (!upload) throw new HttpError(404, "Upload not found");
  return upload;
}

app.put("/uploads/:upload_id/parts/:n", async (c) => {
  const upload = await openUpload(c.env, c.req.param("upload_id"));
  if (upload.completed_at) return fail(c, 409, "This upload is already complete");
  const n = Number(c.req.param("n"));
  const count = partCount(upload.size, upload.part_size);
  if (!Number.isInteger(n) || n < 1 || n > count) return fail(c, 400, `Part numbers run from 1 to ${count}`);
  const expected = partLength(upload, n);
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > expected) return fail(c, 413, `Part ${n} is ${expected} bytes`);
  const data = await c.req.arrayBuffer();
  if (data.byteLength !== expected) return fail(c, 400, `Part ${n} is ${expected} bytes; got ${data.byteLength}`);
  const part = await storePart(c.env, upload, n, data);
  return ok(c, { etag: part.etag, part_number: n, size: data.byteLength });
});

app.post("/uploads/:upload_id/complete", async (c) => {
  const upload = await openUpload(c.env, c.req.param("upload_id"));
  const input = await body(c, CompleteUpload);
  if (upload.completed_at && upload.book_id) return ok(c, presentBook(c.env, await getBook(c.env, upload.book_id)));

  const bucket = privateBucket(c.env);
  const multipart = bucket.resumeMultipartUpload(upload.file_key, upload.r2_upload_id);
  // The same file finished as a book through another upload meanwhile: that book, and this one is dropped.
  const already = await findBySha(c.env, upload.sha256);
  if (already) {
    await multipart.abort().catch(() => undefined);
    const existing = await existingBook(c.env, upload.sha256);
    return ok(c, presentBook(c.env, existing!.book));
  }

  const count = partCount(upload.size, upload.part_size);
  const sent = input.parts?.map((p) => ({ partNumber: (p.part_number ?? p.partNumber)!, etag: p.etag }));
  const parts = sent ?? (await uploadedParts(c.env, upload.id)).map((p) => ({ partNumber: p.part_number, etag: p.etag }));
  parts.sort((a, b) => a.partNumber - b.partNumber);
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !parts.some((p) => p.partNumber === n));
  if (missing.length) return fail(c, 400, `Missing parts: ${missing.slice(0, 20).join(", ")}`, { details: { missing } });
  if (parts.length !== count) return fail(c, 400, `This upload has ${count} parts`);

  const object = await multipart.complete(parts);
  if (object.size !== upload.size) {
    // Not the file that was announced; nothing points at it, so it goes.
    await bucket.delete(upload.file_key);
    return fail(c, 400, `The parts add up to ${object.size} bytes, not ${upload.size}`);
  }
  const { book, shelfCreated } = await insertBook(c.env, upload, object.size, input.metadata);
  if (shelfCreated && book.shelf_item_id != null) {
    later(c)?.(fillBookCatalog(c.env.DB, book.shelf_item_id).catch(() => undefined));
  }
  return ok(c, presentBook(c.env, book), 201);
});

app.delete("/uploads/:upload_id", async (c) => {
  const upload = await openUpload(c.env, c.req.param("upload_id"));
  if (upload.completed_at) return fail(c, 409, "This upload is already complete");
  await privateBucket(c.env).resumeMultipartUpload(upload.file_key, upload.r2_upload_id).abort().catch(() => undefined);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM book_upload_parts WHERE upload_id = ?").bind(upload.id),
    c.env.DB.prepare("DELETE FROM book_uploads WHERE id = ?").bind(upload.id),
  ]);
  return ok(c, { ok: true });
});

// MARK: One book

app.get("/:id", async (c) => ok(c, presentBook(c.env, await getBook(c.env, c.req.param("id")))));

app.patch("/:id", async (c) => {
  const raw = await objectBody(c);
  const input = parse(UpdateBook, raw);
  const current = await getBook(c.env, c.req.param("id"));
  if (input.shelf_item_id) await requireShelfBook(c.env, input.shelf_item_id);
  const now = new Date().toISOString();
  const set: Record<string, unknown> = {};
  if (input.title !== undefined) set.title = input.title;
  if (input.author !== undefined) set.author = input.author || null;
  if (input.collections !== undefined) set.collections_json = JSON.stringify(input.collections);
  if (input.shelf_item_id !== undefined) set.shelf_item_id = input.shelf_item_id;
  if (input.finished_at !== undefined) set.finished_at = input.finished_at;
  if (input.status !== undefined) {
    set.status = input.status;
    if (input.status === "finished" && input.finished_at === undefined && !current.finished_at) set.finished_at = now;
    if (input.status !== "unread" && !current.started_at) set.started_at = now;
  }
  if (!Object.keys(set).length) return ok(c, presentBook(c.env, current));
  set.updated_at = now;
  const columns = Object.keys(set);
  await c.env.DB.prepare(`UPDATE books SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
    .bind(...columns.map((k) => set[k]), current.id).run();
  return ok(c, presentBook(c.env, await getBook(c.env, current.id)));
});

app.delete("/:id", async (c) => {
  const now = new Date().toISOString();
  const result = await c.env.DB.prepare("UPDATE books SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
    .bind(now, now, c.req.param("id")).run();
  if ((result.meta?.changes ?? 0) !== 1) return fail(c, 404, "Book not found");
  return ok(c, { ok: true });
});

// MARK: Files

/** One `bytes=` range of a file of `size` bytes: the range, "unsatisfiable", or null to send it all. */
export function byteRange(header: string | undefined, size: number): { offset: number; length: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = header.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match || (!match[1] && !match[2])) return null; // several ranges or a malformed one: the whole file
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || end < start) return "unsatisfiable";
  return { offset: start, length: end - start + 1 };
}

const sameTag = (sent: string | undefined, etag: string) => {
  if (!sent) return false;
  if (sent.trim() === "*") return true;
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  return sent.split(",").some((tag) => bare(tag) === bare(etag));
};

const asciiName = (name: string) => name.replace(/[^\x20-\x7e]+/g, "").replace(/["\\]/g, "").trim() || "book";

app.get("/:id/file", async (c) => {
  const book = await getBook(c.env, c.req.param("id"));
  const bucket = privateBucket(c.env);
  const etag = `"${book.sha256}"`;
  const headers: Record<string, string> = {
    ETag: etag,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Content-Type": BOOK_FORMATS[book.format],
    "Content-Disposition": `inline; filename="${asciiName(book.title)}.${book.format}"; filename*=UTF-8''${encodeURIComponent(`${book.title}.${book.format}`)}`,
  };
  if (sameTag(c.req.header("If-None-Match"), etag)) return new Response(null, { status: 304, headers });

  const ifRange = c.req.header("If-Range");
  const wanted = ifRange && !sameTag(ifRange, etag) ? null : byteRange(c.req.header("Range"), book.file_size);
  if (wanted === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${book.file_size}` } });
  }
  const object = await bucket.get(book.file_key, wanted ? { range: wanted } : undefined);
  if (!object) return fail(c, 404, "Book file not found");
  if (wanted) {
    return new Response(object.body, {
      status: 206,
      headers: {
        ...headers,
        "Content-Length": String(wanted.length),
        "Content-Range": `bytes ${wanted.offset}-${wanted.offset + wanted.length - 1}/${book.file_size}`,
      },
    });
  }
  return new Response(object.body, { status: 200, headers: { ...headers, "Content-Length": String(book.file_size) } });
});

app.get("/:id/cover", async (c) => {
  const book = await getBook(c.env, c.req.param("id"));
  if (!book.cover_key) return fail(c, 404, "This book has no cover");
  const object = await privateBucket(c.env).get(book.cover_key);
  if (!object) return fail(c, 404, "Cover not found");
  const etag = object.httpEtag ?? `"${object.etag}"`;
  const headers = { ETag: etag, "Cache-Control": "private, no-cache" };
  if (sameTag(c.req.header("If-None-Match"), etag)) return new Response(null, { status: 304, headers });
  return new Response(object.body, {
    headers: { ...headers, "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream" },
  });
});

app.post("/:id/cover", async (c) => {
  const book = await getBook(c.env, c.req.param("id"));
  const stored = await receivePhoto(c, "books/covers", privateBucket(c.env));
  if (stored instanceof Response) return stored;
  // The old cover stays in the bucket; nothing points at it any more.
  await c.env.DB.prepare("UPDATE books SET cover_key = ?, updated_at = ? WHERE id = ?")
    .bind(stored.ref, new Date().toISOString(), book.id).run();
  return ok(c, presentBook(c.env, await getBook(c.env, book.id)));
});

// MARK: Reading

app.put("/:id/position", async (c) => {
  const input = await body(c, Position);
  const book = await getBook(c.env, c.req.param("id"));
  // Last write wins by when the position was read, not when it arrived.
  const result = await c.env.DB.prepare(
    `UPDATE books SET locator = ?1, progress = ?2, position_at = ?3, position_device = ?4,
       last_opened_at = CASE WHEN last_opened_at IS NULL OR last_opened_at < ?3 THEN ?3 ELSE last_opened_at END,
       started_at = COALESCE(started_at, ?3),
       status = CASE WHEN status = 'finished' THEN status ELSE 'reading' END,
       updated_at = ?5
     WHERE id = ?6 AND deleted_at IS NULL AND (position_at IS NULL OR position_at < ?3)`,
  ).bind(JSON.stringify(input.locator), input.progress, input.at, input.device || null, new Date().toISOString(), book.id).run();
  const applied = (result.meta?.changes ?? 0) === 1;
  const updated = await getBook(c.env, book.id);
  const shelf_item = applied
    ? await syncBookPositionToShelf(c.env, updated, input.locator, input.progress, input.at).catch(() => null)
    : null;
  return ok(c, { ...presentBook(c.env, updated), applied, shelf_item });
});

app.post("/:id/shelf", async (c) => {
  const raw = await c.req.text();
  let parsed: unknown = {};
  if (raw.trim()) {
    try { parsed = JSON.parse(raw); }
    catch { return fail(c, 400, "Invalid JSON"); }
  }
  const input = parse(EnsureShelf, parsed);
  const current = await getBook(c.env, c.req.param("id"));
  const result = await ensureShelfForBook(c.env, current, input);
  if (result.created && result.book.shelf_item_id != null) {
    later(c)?.(fillBookCatalog(c.env.DB, result.book.shelf_item_id).catch(() => undefined));
  }
  return ok(
    c,
    { book: presentBook(c.env, result.book), shelf_item: result.shelf_item, created: result.created },
    result.created ? 201 : 200,
  );
});

type SessionRow = {
  id: string; book_id: string; started_at: string; ended_at: string; start_progress: number | null;
  end_progress: number | null; device: string; created_at: string;
};
const presentSession = (row: SessionRow) => ({
  ...row,
  device: row.device || null,
  minutes: Math.max(0, Math.round((Date.parse(row.ended_at) - Date.parse(row.started_at)) / 60_000)),
});

app.post("/:id/sessions", async (c) => {
  const input = await body(c, Session);
  const book: BookRow = await getBook(c.env, c.req.param("id"));
  const device = input.device || "";
  const now = new Date();
  const result = await c.env.DB.prepare(
    `INSERT INTO book_sessions (id, book_id, started_at, ended_at, start_progress, end_progress, device, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (book_id, started_at, device) DO NOTHING`,
  ).bind(ulid(now.getTime()), book.id, input.started_at, input.ended_at, input.start_progress ?? null, input.end_progress ?? null,
    device, now.toISOString()).run();
  const row = await c.env.DB.prepare("SELECT * FROM book_sessions WHERE book_id = ? AND started_at = ? AND device = ?")
    .bind(book.id, input.started_at, device).first<SessionRow>();
  return ok(c, presentSession(row!), (result.meta?.changes ?? 0) === 1 ? 201 : 200);
});

app.get("/:id/sessions", async (c) => {
  const book = await getBook(c.env, c.req.param("id"));
  const { results } = await c.env.DB.prepare("SELECT * FROM book_sessions WHERE book_id = ? ORDER BY started_at DESC")
    .bind(book.id).all<SessionRow>();
  return list(c, results.map(presentSession), null);
});

export default app;
