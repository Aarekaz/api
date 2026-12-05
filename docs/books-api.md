# Books API

The library read in the app (iPhone and Mac), replacing Apple Books. EPUBs and
PDFs live in the private bucket (`R2_PRIVATE`, keys `books/<id>.<epub|pdf>`,
covers `books/covers/...`). Nothing here is in the public bucket, on
media.anuragd.me, in `lib/site-reads.ts` or reachable with `SITE_TOKEN`. Every
route is under `/v1/*` and needs the owner's bearer token.

Migration: `migrations/0064_books.sql` (tables `books`, `book_uploads`,
`book_upload_parts`, `book_sessions`; columns `highlights.locator`,
`highlights.kind`). Additive only.

Errors use the app's one shape: `{ "error": { "code", "message", "details"? } }`.

## The book

```jsonc
{
  "id": "01M92J27SFWQ55NY5S9JE90924",        // ULID
  "title": "Keep Going",
  "author": "Austin Kleon",                   // null when unknown
  "format": "epub",                           // "epub" | "pdf"
  "content_type": "application/epub+zip",     // or "application/pdf"
  "file_key": "books/01M92J27SFWQ55NY5S9JE90924.epub",
  "file_size": 28523218,
  "file_url": "https://api.anuragd.me/v1/books/01M9.../file",
  "sha256": "cee8a105...",                    // lower-case hex, unique in the library
  "cover_key": "books/covers/....jpg",        // null without a cover
  "cover_url": "https://api.anuragd.me/v1/books/01M9.../cover?v=16axind", // null without one; ?v= changes with the cover
  "language": "en-US",
  "publisher": "Workman Publishing Company",
  "published": "2019",                        // text as the file gives it
  "description": "…",
  "page_count": 224,                          // null when unknown
  "shelf_item_id": 41,                        // shelf_items row (type book), null when not linked
  "collections": ["Design"],                  // array of strings (column collections_json)
  "status": "reading",                        // "unread" | "reading" | "finished"
  "progress": 0.42,                           // 0..1
  "locator": { "href": "ch3.xhtml", "locations": { "progression": 0.4 } }, // opaque JSON the app wrote, answered as sent; null before any
  "position_at": "2026-12-05T10:00:00.000Z",  // when that position was read (client clock)
  "position_device": "iPhone",
  "started_at": "2026-12-01T09:00:00.000Z",
  "finished_at": null,
  "last_opened_at": "2026-12-05T10:00:00.000Z",
  "added_at": "2026-12-05T07:35:00.000Z",
  "updated_at": "2026-12-05T10:00:01.000Z"
}
```

Table columns not in the reply: `collections_json` (answered as `collections`)
and `deleted_at` (deleted books are never answered).

## Library

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/v1/books` | `?status=&limit=` (default 500, max 2000) `&cursor=` | `{ items: Book[], next_cursor }`, newest added first, deleted left out. Strong `ETag` from the body (`middleware/body-etag.ts`); `If-None-Match` gets a 304. |
| GET | `/v1/books/:id` | | `Book` (404 when missing or deleted) |
| PATCH | `/v1/books/:id` | any of `title`, `author` (null clears), `collections` (string[], deduped), `status`, `finished_at` (ISO or null), `shelf_item_id` (int or null) | `Book`. Unknown keys are a 400. `status: "finished"` sets `finished_at` to now unless it is sent or already set; any status but unread sets `started_at` when empty. A `shelf_item_id` that isn't a shelf book is a 404. |
| DELETE | `/v1/books/:id` | | `{ ok: true }`. Soft: `deleted_at` is set; the file, position, sittings and highlights stay. Uploading the same file again brings it back. |

## Upload (R2 multipart through the Worker, files up to 1 GB)

1. `POST /v1/books/uploads`

   ```json
   { "filename": "Keep Going.epub", "size": 28523218, "sha256": "cee8a105...", "content_type": "application/epub+zip" }
   ```

   - **201** `{ upload_id, key, part_size, part_count, uploaded_parts, size, sha256, format, content_type }`.
     `part_size` is 16 MiB (16777216). `uploaded_parts` lists the parts already
     stored: an unfinished upload of the same file (same sha256 and size, under
     six days old) is answered again, so a big file resumes where it stopped.
   - **200** `{ duplicate: Book, restored: false }` when a book with this
     sha256 exists; nothing to upload. A deleted one is brought back
     (`restored: true`).
   - 415 when the name isn't `.epub`/`.pdf` and the content type isn't one of
     theirs; 400 for a size over 1 GB or a sha256 that isn't 64 hex characters;
     503 when the private bucket isn't bound.

2. `PUT /v1/books/uploads/:upload_id/parts/:n` with the raw bytes as the body
   (any content type). `n` runs from 1 to `part_count`; every part is exactly
   `part_size` bytes except the last, which is the rest (400 otherwise).
   Sending a part again replaces it. **200** `{ etag, part_number, size }`.
   404 for an unknown upload, 409 once it is complete.

3. `POST /v1/books/uploads/:upload_id/complete`

   ```json
   {
     "parts": [{ "part_number": 1, "etag": "..." }],
     "metadata": { "title": "Keep Going", "author": "Austin Kleon", "format": "epub", "language": "en-US",
                   "publisher": "Workman", "published": "2019", "description": "…", "page_count": 224 }
   }
   ```

   `parts` is optional (the API keeps each part's etag; `partNumber` is
   accepted too). `metadata` fields are all optional; the title falls back to
   the file name. **201** `Book`. A missing part is a 400 naming it
   (`details.missing`). Completing again answers the same book (200), and so
   does completing a file that became a book through another upload meanwhile.
   The shelf's book is linked (`shelf_item_id`) when exactly one shelf book has
   the same title (subtitle aside) and, when both have one, the same author
   surname.

4. `DELETE /v1/books/uploads/:upload_id` gives up an unfinished upload (aborts
   the R2 multipart upload). `{ ok: true }`.

`POST /v1/books/:id/cover` with the image as the body (`image/jpeg`,
`image/png`, `image/heic` or `image/webp`, up to 15 MB): stores the cover the
app extracted, answers the `Book` with its new `cover_url`. 415 / 413 / 400 as
for private photos.

## Reading the file

- `GET /v1/books/:id/file`: streams from `R2_PRIVATE`.
  `Content-Type: application/epub+zip | application/pdf`, `Content-Length`,
  `Accept-Ranges: bytes`, `ETag: "<sha256>"` (strong),
  `Cache-Control: private, max-age=31536000, immutable`,
  `Content-Disposition: inline; filename=…`.
  - `Range: bytes=a-b`, `bytes=a-` or `bytes=-n` → **206** with
    `Content-Range: bytes a-b/size`. One range; several ranges or a malformed
    header get the whole file (200). A range past the end → **416** with
    `Content-Range: bytes */size`.
  - `If-None-Match: "<sha256>"` → 304. `If-Range` that doesn't match → 200.
  - HEAD works the same without the body.
- `GET /v1/books/:id/cover`: the image with its type, the object's `ETag`,
  `Cache-Control: private, no-cache`; 304 on `If-None-Match`; 404 without a cover.

## Position (last write wins)

`PUT /v1/books/:id/position`

```json
{ "locator": { "…": "opaque JSON" }, "progress": 0.42, "at": "2026-12-05T10:00:00Z", "device": "iPhone" }
```

`locator` is required (any JSON: object or string), `progress` 0..1, `at` an
ISO date-time (normalised to UTC `…Z`), `device` optional. Applied only when
the book has no position yet or `at` is later than `position_at`; then it also
sets `last_opened_at` (to `at` when later), `started_at` when empty, and
`status: "reading"` unless the book is finished. Answers the `Book` plus
`applied: true | false`; when false the book shows the newer position the API
already has.

## Reading time

- `POST /v1/books/:id/sessions`

  ```json
  { "started_at": "…Z", "ended_at": "…Z", "start_progress": 0.1, "end_progress": 0.2, "device": "iPhone" }
  ```

  **201** `{ id, book_id, started_at, ended_at, start_progress, end_progress, device, minutes, created_at }`.
  The same sitting again (same book, `started_at` and `device`) answers the
  stored one with 200 instead of counting twice. `ended_at` before
  `started_at`, or a sitting over 24 hours, is a 400. Table `book_sessions`.
- `GET /v1/books/:id/sessions`: `{ items, next_cursor: null }`, newest first.
- `GET /v1/books/stats?year=2026&tz=Asia/Kathmandu` (year defaults to this
  one, tz to UTC):

  ```jsonc
  {
    "year": 2026, "tz": "Asia/Kathmandu",
    "total_minutes": 110, "reading_days": 3,
    "days": [{ "date": "2026-03-01", "minutes": 45, "sessions": 2 }],   // only days with reading
    "books_finished": 1,
    "finished": [{ "id": "…", "title": "…", "author": "…", "finished_at": "…" }],
    "streak": { "current": 3, "longest": 5, "today": true }
  }
  ```

  A sitting counts on the local day it started. The current streak runs to
  today, or to yesterday while today has no sitting yet; the longest is within
  the year. Sittings of deleted books still count as time read.

## Highlights, notes and bookmarks

Books use the one highlights list (`/v1/highlights`, `routes/highlights.ts`),
so articles' and books' marks sit together. A book's marks have
`document_id: "book:<book id>"`.

`POST /v1/highlights` takes, beside the existing fields (`document_id`, `text`,
`prefix`, `suffix`, `note`, `color`):

- `locator`: JSON the app writes, kept and answered as sent. For EPUB an EPUB
  CFI or Readium-style locator (`{ "type": "epubcfi", "value": "epubcfi(…)" }`),
  for PDF `{ "page": 12, "rects": [[x, y, w, h]] }`. Column `highlights.locator`.
- `kind`: `"highlight"` (default), `"note"` or `"bookmark"`. Column
  `highlights.kind`. A bookmark may leave `text` out (stored as `""`).
- `created_at` (optional ISO date-time): when it was made, for imports; never
  later than now.

Replies carry two new fields:

- `locator` (null for an article's), and
- `highlight_kind`: the mark's own kind. **Note:** it is answered as
  `highlight_kind`, not `kind`, because `kind` in a highlight reply has always
  been the kind of document it is in (`link`, `note`, …). A book's highlights
  answer `kind: "book"`, `title` = the book's title, `url`/`site` null.

`GET /v1/highlights?document_id=book:<id>` lists one book's marks;
`GET /v1/highlights` lists everything, newest first. A deleted book's marks
leave the list with it (and come back with it). `PATCH /v1/highlights/:id`
also takes `locator` (null clears) and `kind`. A book that doesn't exist is
`404 { error: { code: "not_found", message: "Book not found" } }`.

Articles' highlights read and write exactly as before; their replies gain
`locator: null` and `highlight_kind: "highlight"`. Until 0064 is applied the
API falls back to the old query, so deploying the Worker first doesn't break them.

## Imports (not run by the API's owner yet)

- `node scripts/import-books.mjs [folder] [--dry-run] [--only <text>]`:
  every `.epub` / `.pdf` in the folder (default Apple Books' iCloud
  `Documents`). Apple Books keeps an EPUB as a folder; it is zipped the same
  way every run, so the sha256 is stable and a second run uploads nothing.
  Reads OPF metadata and the cover (EPUB), the Info dictionary, page count and
  a Quick Look first-page cover (PDF). Files iCloud hasn't downloaded are
  skipped and listed with `brctl download "<path>"`.
- `node scripts/import-apple-books-annotations.mjs [--dry-run] [--annotations <file>] [--library <file>]`:
  Apple Books' highlights and notes (copies of `AEAnnotation/*.sqlite` and
  `BKLibrary/*.sqlite`, opened read-only) as highlights with
  `locator: { type: "epubcfi", value, source: "apple-books", id }`, their
  creation time and colour (`yellow`, `green`, `blue`, `pink`, `purple`,
  `underline`). Books are matched by file hash, else title and author.

Both read the token from `../os/.env.local` (`API_TOKEN`) and never print it;
`API_BASE` and `BOOKS_API_TOKEN` point them at a local `wrangler dev`.
