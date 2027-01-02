import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { allMigrations, testD1 } from "../helpers/d1";
import booksRoute, { byteRange } from "../../routes/books";
import shelfRoute from "../../routes/shelf";
import highlightsRoute from "../../routes/highlights";
import documentsRoute from "../../routes/documents";
import siteReadingRoute from "../../routes/site-reading";
import { bodyEtag } from "../../middleware/body-etag";
import { requireAuth } from "../../middleware/auth";
import { isSitePath, isSiteRead } from "../../lib/site-reads";
import { PART_SIZE, looseTitle, readingStats } from "../../services/books";

// Books: EPUBs and PDFs in the private bucket, uploaded in parts, read with
// Range requests, with position, sittings and highlights synced.

type Stored = { data: Uint8Array; contentType?: string; etag: string };

/** An in-memory R2 bucket with the multipart API and ranged reads. */
function r2() {
  const objects = new Map<string, Stored>();
  const uploads = new Map<string, { key: string; contentType?: string; parts: Map<number, { data: Uint8Array; etag: string }> }>();
  let n = 0;
  const bytes = (value: unknown) => value instanceof Uint8Array ? value.slice() : new Uint8Array(value as ArrayBuffer);
  const objectOf = (key: string, o: Stored, range?: { offset: number; length: number }) => {
    const data = range ? o.data.slice(range.offset, range.offset + range.length) : o.data;
    return {
      key, size: o.data.byteLength, etag: o.etag, httpEtag: `"${o.etag}"`, body: data,
      httpMetadata: { contentType: o.contentType }, arrayBuffer: async () => data.slice().buffer,
    };
  };
  const bucket = {
    async put(key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }) {
      objects.set(key, { data: bytes(value), contentType: options?.httpMetadata?.contentType, etag: `e${++n}` });
      return {};
    },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const o = objects.get(key);
      return o ? objectOf(key, o, options?.range) : null;
    },
    async head(key: string) { const o = objects.get(key); return o ? objectOf(key, o) : null; },
    async delete(key: string) { objects.delete(key); },
    async createMultipartUpload(key: string, options?: { httpMetadata?: { contentType?: string } }) {
      const uploadId = `mp${++n}`;
      uploads.set(uploadId, { key, contentType: options?.httpMetadata?.contentType, parts: new Map() });
      return { key, uploadId };
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return {
        key, uploadId,
        async uploadPart(partNumber: number, value: ArrayBuffer) {
          const upload = uploads.get(uploadId);
          if (!upload) throw new Error("no such upload");
          const etag = `p${partNumber}-${++n}`;
          upload.parts.set(partNumber, { data: bytes(value), etag });
          return { partNumber, etag };
        },
        async complete(parts: Array<{ partNumber: number; etag: string }>) {
          const upload = uploads.get(uploadId);
          if (!upload) throw new Error("no such upload");
          const chunks = parts.map((p) => {
            const part = upload.parts.get(p.partNumber);
            if (!part || part.etag !== p.etag) throw new Error(`bad part ${p.partNumber}`);
            return part.data;
          });
          const data = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
          let at = 0;
          for (const c of chunks) { data.set(c, at); at += c.byteLength; }
          uploads.delete(uploadId);
          const stored = { data, contentType: upload.contentType, etag: `e${++n}` };
          objects.set(key, stored);
          return objectOf(key, stored);
        },
        async abort() { uploads.delete(uploadId); },
      };
    },
  };
  return { objects, uploads, bucket: bucket as unknown as R2Bucket };
}

function setup(options: { migrations?: string[] } = {}) {
  const { db, DB } = testD1({ migrations: options.migrations ?? "all" });
  const priv = r2();
  const pub = r2();
  const env = { DB, R2_PRIVATE: priv.bucket, R2_BUCKET: pub.bucket, API_BASE_URL: "https://api.example.test", API_TOKEN: "owner" } as Env;
  const root = new Hono<{ Bindings: Env }>();
  root.use("/v1/*", bodyEtag);
  root.route("/v1/books", booksRoute);
  root.route("/v1/shelf", shelfRoute);
  root.route("/v1/highlights", highlightsRoute);
  root.route("/v1/documents", documentsRoute);
  const send = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    root.request(path, {
      method,
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
      headers: body instanceof Uint8Array ? headers : { "Content-Type": "application/json", ...headers },
    }, env);
  return { db, env, root, send, priv, pub };
}

type Book = Record<string, unknown> & { id: string; title: string; cover_url: string | null; status: string; locator: unknown };
type Upload = { upload_id: string; key: string; part_size: number; part_count: number; uploaded_parts: number[] };

const SHA = (c: string) => c.repeat(64);
const fileOf = (size: number, seed = 7) => Uint8Array.from({ length: size }, (_, i) => (i * seed + 3) % 251);

/** Uploads a whole file through the multipart routes and answers the new book. */
async function uploadBook(send: ReturnType<typeof setup>["send"], file: Uint8Array, options: { sha?: string; filename?: string; metadata?: Record<string, unknown> } = {}) {
  const start = await send("/v1/books/uploads", "POST", { filename: options.filename ?? "book.epub", size: file.byteLength, sha256: options.sha ?? SHA("a") });
  expect(start.status).toBe(201);
  const upload = await start.json() as Upload;
  for (let n = 1; n <= upload.part_count; n++) {
    const part = file.subarray((n - 1) * upload.part_size, n * upload.part_size);
    const res = await send(`/v1/books/uploads/${upload.upload_id}/parts/${n}`, "PUT", part);
    expect(res.status).toBe(200);
  }
  const done = await send(`/v1/books/uploads/${upload.upload_id}/complete`, "POST", { metadata: options.metadata ?? { title: "A Book", author: "Someone" } });
  expect(done.status).toBe(201);
  return done.json() as Promise<Book>;
}

describe("book uploads", () => {
  it("uploads a file in parts to the private bucket and makes it a book", async () => {
    const { send, priv, pub } = setup();
    const file = fileOf(PART_SIZE + 1000);
    const start = await send("/v1/books/uploads", "POST", { filename: "Austin Kleon.epub", size: file.byteLength, sha256: SHA("A"), content_type: "application/epub+zip" });
    expect(start.status).toBe(201);
    const upload = await start.json() as Upload;
    expect(upload).toMatchObject({ part_size: PART_SIZE, part_count: 2, uploaded_parts: [], key: `books/${upload.upload_id}.epub` });

    // Parts must be exactly the right length and in range.
    expect((await send(`/v1/books/uploads/${upload.upload_id}/parts/1`, "PUT", file.subarray(0, 10))).status).toBe(400);
    expect((await send(`/v1/books/uploads/${upload.upload_id}/parts/3`, "PUT", file.subarray(0, 10))).status).toBe(400);
    expect((await send("/v1/books/uploads/nope/parts/1", "PUT", file.subarray(0, 10))).status).toBe(404);

    const p1 = await send(`/v1/books/uploads/${upload.upload_id}/parts/1`, "PUT", file.subarray(0, PART_SIZE));
    expect(p1.status).toBe(200);
    const part1 = await p1.json() as { etag: string; part_number: number };
    expect(part1.part_number).toBe(1);

    // Completing before every part is there names the missing ones.
    const early = await send(`/v1/books/uploads/${upload.upload_id}/complete`, "POST", { metadata: {} });
    expect(early.status).toBe(400);
    expect(((await early.json()) as { error: { message: string } }).error.message).toContain("Missing parts: 2");

    const part2 = await (await send(`/v1/books/uploads/${upload.upload_id}/parts/2`, "PUT", file.subarray(PART_SIZE))).json() as { etag: string };
    const done = await send(`/v1/books/uploads/${upload.upload_id}/complete`, "POST", {
      parts: [{ part_number: 2, etag: part2.etag }, { part_number: 1, etag: part1.etag }],
      metadata: { title: "Steal Like an Artist", author: "Austin Kleon", format: "epub", language: "en", publisher: "Workman", published: "2012", description: "Ten things", page_count: 160 },
    });
    expect(done.status).toBe(201);
    const book = await done.json() as Book;
    expect(book).toMatchObject({
      id: upload.upload_id, title: "Steal Like an Artist", author: "Austin Kleon", format: "epub", content_type: "application/epub+zip",
      file_size: file.byteLength, sha256: SHA("a"), language: "en", publisher: "Workman", published: "2012", page_count: 160,
      collections: [], status: "unread", progress: 0, locator: null, cover_url: null,
      file_url: `https://api.example.test/v1/books/${upload.upload_id}/file`,
    });
    expect(Buffer.compare(priv.objects.get(upload.key)?.data ?? new Uint8Array(), file)).toBe(0);
    expect(pub.objects.size).toBe(0);

    // Completing again (a retry) answers the same book.
    const again = await send(`/v1/books/uploads/${upload.upload_id}/complete`, "POST", { metadata: {} });
    expect(again.status).toBe(200);
    expect(((await again.json()) as Book).id).toBe(book.id);
    expect((await send(`/v1/books/uploads/${upload.upload_id}/parts/1`, "PUT", file.subarray(0, PART_SIZE))).status).toBe(409);
  });

  it("finds a file already in the library by its SHA-256, and brings a deleted one back", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(500));
    const dupe = await send("/v1/books/uploads", "POST", { filename: "other name.epub", size: 500, sha256: SHA("a") });
    expect(dupe.status).toBe(200);
    expect(await dupe.json()).toMatchObject({ duplicate: { id: book.id }, restored: false });

    expect((await send(`/v1/books/${book.id}`, "DELETE")).status).toBe(200);
    const back = await (await send("/v1/books/uploads", "POST", { filename: "x.epub", size: 500, sha256: SHA("A") })).json();
    expect(back).toMatchObject({ duplicate: { id: book.id }, restored: true });
    expect((await send(`/v1/books/${book.id}`)).status).toBe(200);
  });

  it("offers an unfinished upload of the same file again, with the parts already stored", async () => {
    const { send } = setup();
    const file = fileOf(PART_SIZE + 10);
    const first = await (await send("/v1/books/uploads", "POST", { filename: "big.pdf", size: file.byteLength, sha256: SHA("b") })).json() as Upload;
    await send(`/v1/books/uploads/${first.upload_id}/parts/1`, "PUT", file.subarray(0, PART_SIZE));
    const again = await send("/v1/books/uploads", "POST", { filename: "big.pdf", size: file.byteLength, sha256: SHA("b") });
    expect(again.status).toBe(201);
    expect(await again.json()).toMatchObject({ upload_id: first.upload_id, uploaded_parts: [1], key: `books/${first.upload_id}.pdf` });

    // The stored parts complete it when the client doesn't list them.
    await send(`/v1/books/uploads/${first.upload_id}/parts/2`, "PUT", file.subarray(PART_SIZE));
    const done = await send(`/v1/books/uploads/${first.upload_id}/complete`, "POST", {});
    expect(done.status).toBe(201);
    expect(await done.json()).toMatchObject({ title: "big", format: "pdf", content_type: "application/pdf" });
  });

  it("gives up an unfinished upload", async () => {
    const { send, priv } = setup();
    const up = await (await send("/v1/books/uploads", "POST", { filename: "x.pdf", size: 10, sha256: SHA("c") })).json() as Upload;
    expect((await send(`/v1/books/uploads/${up.upload_id}`, "DELETE")).status).toBe(200);
    expect(priv.uploads.size).toBe(0);
    expect((await send(`/v1/books/uploads/${up.upload_id}/parts/1`, "PUT", fileOf(10))).status).toBe(404);
  });

  it("takes only EPUBs and PDFs up to 1 GB, with a real SHA-256", async () => {
    const { send } = setup();
    const bad = await send("/v1/books/uploads", "POST", { filename: "notes.txt", size: 10, sha256: SHA("a") });
    expect(bad.status).toBe(415);
    expect(await bad.json()).toEqual({ error: { code: "unsupported", message: "Send an EPUB or a PDF" } });
    expect((await send("/v1/books/uploads", "POST", { filename: "a.pdf", size: 1024 ** 3 + 1, sha256: SHA("a") })).status).toBe(400);
    expect((await send("/v1/books/uploads", "POST", { filename: "a.pdf", size: 10, sha256: "abc" })).status).toBe(400);
    // A name without an extension goes by its content type.
    expect((await send("/v1/books/uploads", "POST", { filename: "scan", size: 10, sha256: SHA("d"), content_type: "application/pdf" })).status).toBe(201);
  });

  it("refuses when the private bucket isn't there", async () => {
    const { send, env } = setup();
    delete (env as { R2_PRIVATE?: R2Bucket }).R2_PRIVATE;
    const res = await send("/v1/books/uploads", "POST", { filename: "a.pdf", size: 10, sha256: SHA("a") });
    expect(res.status).toBe(503);
  });

  it("links the shelf's book when the title and author obviously match, otherwise creates a private canonical shelf entry", async () => {
    const { send, db } = setup();
    db.exec(`INSERT INTO shelf_items (id, type, title, author) VALUES (41, 'book', 'Steal Like An Artist', 'Austin Kleon'),
      (42, 'book', 'Show Your Work!', 'Austin Kleon'), (43, 'book', 'Dune', 'Frank Herbert'), (44, 'book', 'Dune', 'Someone Else'),
      (45, 'movie', 'Show Your Work', NULL)`);
    const steal = await uploadBook(send, fileOf(10, 1), { sha: SHA("1"), metadata: { title: "Steal Like an Artist: 10 Things Nobody Told You", author: "Austin Kleon" } });
    expect(steal.shelf_item_id).toBe(41);
    const show = await uploadBook(send, fileOf(10, 2), { sha: SHA("2"), metadata: { title: "Show Your Work", author: null } });
    expect(show.shelf_item_id).toBe(42);
    const dune = await uploadBook(send, fileOf(10, 3), { sha: SHA("3"), metadata: { title: "Dune" } });
    expect(dune.shelf_item_id).not.toBeNull();
    expect(dune.shelf_item_id).not.toBe(43);
    expect(dune.shelf_item_id).not.toBe(44);
    const duneShelf = db.prepare("SELECT published, image_url, status, metadata_json FROM shelf_items WHERE id = ?").get(dune.shelf_item_id) as Record<string, unknown>;
    expect(duneShelf).toMatchObject({
      published: 0,
      image_url: null,
      status: "library",
    });
    expect(JSON.parse(String(duneShelf.metadata_json))).toEqual({ reading_format: "file" });
    const herbert = await uploadBook(send, fileOf(10, 4), { sha: SHA("4"), metadata: { title: "Dune", author: "Herbert, Frank" } });
    expect(herbert.shelf_item_id).toBe(43); // "Herbert, Frank" is Frank Herbert's surname first
    expect(looseTitle("Steal Like an Artist: 10 Things")).toBe(looseTitle("steal like an artist"));
  });
});

describe("reading a book's file", () => {
  it("streams the file with its type, a strong ETag and Range requests", async () => {
    const { send } = setup();
    const file = fileOf(1000);
    const book = await uploadBook(send, file, { filename: "x.pdf", metadata: { title: "Thinking, Fast and Slow" } });

    const full = await send(`/v1/books/${book.id}/file`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("application/pdf");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("etag")).toBe(`"${SHA("a")}"`);
    expect(full.headers.get("content-length")).toBe("1000");
    expect(full.headers.get("cache-control")).toContain("private");
    expect(full.headers.get("content-disposition")).toContain("Thinking%2C%20Fast%20and%20Slow.pdf");
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(file);

    const probe = await send(`/v1/books/${book.id}/file`, "HEAD");
    expect(probe.status).toBe(200);
    expect(probe.headers.get("content-length")).toBe("1000");
    expect((await probe.arrayBuffer()).byteLength).toBe(0);

    const head = await send(`/v1/books/${book.id}/file`, "GET", undefined, { Range: "bytes=0-9" });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe("bytes 0-9/1000");
    expect(head.headers.get("content-length")).toBe("10");
    expect(new Uint8Array(await head.arrayBuffer())).toEqual(file.subarray(0, 10));

    const tail = await send(`/v1/books/${book.id}/file`, "GET", undefined, { Range: "bytes=-5" });
    expect(tail.headers.get("content-range")).toBe("bytes 995-999/1000");
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(file.subarray(995));

    const open = await send(`/v1/books/${book.id}/file`, "GET", undefined, { Range: "bytes=990-" });
    expect(open.headers.get("content-range")).toBe("bytes 990-999/1000");

    const past = await send(`/v1/books/${book.id}/file`, "GET", undefined, { Range: "bytes=1000-" });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */1000");

    expect((await send(`/v1/books/${book.id}/file`, "GET", undefined, { "If-None-Match": `"${SHA("a")}"` })).status).toBe(304);
    // A range of an older copy (If-Range doesn't match) gets the whole file.
    expect((await send(`/v1/books/${book.id}/file`, "GET", undefined, { Range: "bytes=0-9", "If-Range": '"old"' })).status).toBe(200);
    expect((await send(`/v1/books/${book.id}/file`, "GET", undefined, { Range: "bytes=0-9", "If-Range": `"${SHA("a")}"` })).status).toBe(206);
  });

  it("parses one byte range, and sends the whole file for anything else", () => {
    expect(byteRange("bytes=0-0", 10)).toEqual({ offset: 0, length: 1 });
    expect(byteRange("bytes=5-100", 10)).toEqual({ offset: 5, length: 5 });
    expect(byteRange("bytes=-100", 10)).toEqual({ offset: 0, length: 10 });
    expect(byteRange("bytes=-0", 10)).toBe("unsatisfiable");
    expect(byteRange("bytes=7-3", 10)).toBe("unsatisfiable");
    expect(byteRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(byteRange("items=0-1", 10)).toBeNull();
    expect(byteRange(undefined, 10)).toBeNull();
  });

  it("stores and serves the cover the app extracted, privately", async () => {
    const { send, priv, pub } = setup();
    const book = await uploadBook(send, fileOf(20));
    expect((await send(`/v1/books/${book.id}/cover`)).status).toBe(404);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const res = await send(`/v1/books/${book.id}/cover`, "POST", jpeg, { "Content-Type": "image/jpeg" });
    expect(res.status).toBe(200);
    const withCover = await res.json() as Book & { cover_key: string };
    expect(withCover.cover_key).toMatch(/^books\/covers\/[0-9A-Za-z-]+\.jpg$/);
    expect(withCover.cover_url).toMatch(new RegExp(`^https://api\\.example\\.test/v1/books/${book.id}/cover\\?v=\\w+$`));
    expect(priv.objects.has(withCover.cover_key)).toBe(true);
    expect(pub.objects.size).toBe(0);

    const cover = await send(new URL(withCover.cover_url!).pathname);
    expect(cover.status).toBe(200);
    expect(cover.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(jpeg);
    expect((await send(`/v1/books/${book.id}/cover`, "GET", undefined, { "If-None-Match": cover.headers.get("etag")! })).status).toBe(304);

    expect((await send(`/v1/books/${book.id}/cover`, "POST", new Uint8Array([1]), { "Content-Type": "text/plain" })).status).toBe(415);
  });
});

describe("the library", () => {
  it("lists books newest first with a body ETag and cover urls, without deleted ones", async () => {
    const { send, db } = setup();
    const a = await uploadBook(send, fileOf(10, 1), { sha: SHA("1"), metadata: { title: "First" } });
    const b = await uploadBook(send, fileOf(10, 2), { sha: SHA("2"), metadata: { title: "Second" } });
    db.prepare("UPDATE books SET added_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", a.id);
    const res = await send("/v1/books");
    expect(res.status).toBe(200);
    const body = await res.json() as { items: Book[]; next_cursor: string | null };
    expect(body.items.map((x) => x.title)).toEqual(["Second", "First"]);
    expect(body.next_cursor).toBeNull();
    expect(body.items[0]).toHaveProperty("cover_url");
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^"/);
    expect((await send("/v1/books", "GET", undefined, { "If-None-Match": etag })).status).toBe(304);

    const pageOne = await (await send("/v1/books?limit=1")).json() as { items: Book[]; next_cursor: string };
    const pageTwo = await (await send(`/v1/books?limit=1&cursor=${pageOne.next_cursor}`)).json() as { items: Book[] };
    expect(pageTwo.items.map((x) => x.id)).toEqual([a.id]);

    // Soft delete: gone from the list and its routes, the row and file kept.
    expect((await send(`/v1/books/${b.id}`, "DELETE")).status).toBe(200);
    expect((await send(`/v1/books/${b.id}`, "DELETE")).status).toBe(404);
    expect((await send(`/v1/books/${b.id}`)).status).toBe(404);
    expect((await send(`/v1/books/${b.id}/file`)).status).toBe(404);
    const after = await (await send("/v1/books")).json() as { items: Book[] };
    expect(after.items.map((x) => x.id)).toEqual([a.id]);
  });

  it("edits title, author, collections, status and the shelf link", async () => {
    const { send, db } = setup();
    db.exec("INSERT INTO shelf_items (id, type, title) VALUES (7, 'book', 'Something'), (8, 'movie', 'Film')");
    const book = await uploadBook(send, fileOf(10));
    const res = await send(`/v1/books/${book.id}`, "PATCH", { title: "Better Title", author: "A. Writer", collections: ["Design", "Design", "Craft"], shelf_item_id: 7 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ title: "Better Title", author: "A. Writer", collections: ["Design", "Craft"], shelf_item_id: 7 });

    const finished = await (await send(`/v1/books/${book.id}`, "PATCH", { status: "finished" })).json() as Book;
    expect(finished.status).toBe("finished");
    expect(finished.finished_at).toEqual(expect.any(String));
    expect(finished.started_at).toEqual(expect.any(String));
    const dated = await (await send(`/v1/books/${book.id}`, "PATCH", { finished_at: "2026-03-01T10:00:00Z" })).json() as Book;
    expect(dated.finished_at).toBe("2026-03-01T10:00:00.000Z");

    expect((await send(`/v1/books/${book.id}`, "PATCH", { shelf_item_id: 8 })).status).toBe(404);
    expect((await send(`/v1/books/${book.id}`, "PATCH", { status: "lost" })).status).toBe(400);
    expect((await send(`/v1/books/${book.id}`, "PATCH", { progress: 0.5 })).status).toBe(400);
    expect((await send(`/v1/books/${book.id}`, "PATCH", { shelf_item_id: null })).status).toBe(200);
    expect((await send("/v1/books/nope", "PATCH", { title: "x" })).status).toBe(404);
  });
});

describe("reading position and time", () => {
  it("keeps the newest position by when it was read, whatever order it arrives in", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10));
    const at = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00Z`;
    const put = (h: number, locator: unknown, progress: number, device = "iPhone") =>
      send(`/v1/books/${book.id}/position`, "PUT", { locator, progress, at: at(h), device });

    const first = await (await put(10, { href: "ch2.xhtml", locations: { progression: 0.3 } }, 0.2)).json() as Book & { applied: boolean };
    expect(first).toMatchObject({ applied: true, status: "reading", progress: 0.2, position_device: "iPhone",
      locator: { href: "ch2.xhtml", locations: { progression: 0.3 } }, position_at: "2026-12-01T10:00:00.000Z",
      started_at: "2026-12-01T10:00:00.000Z", last_opened_at: "2026-12-01T10:00:00.000Z" });

    // The Mac was offline and sends an older place later: it doesn't move the book back.
    const stale = await (await put(9, { page: 3 }, 0.1, "Mac")).json() as Book & { applied: boolean };
    expect(stale).toMatchObject({ applied: false, progress: 0.2, locator: { href: "ch2.xhtml" }, position_device: "iPhone" });
    expect((await (await put(10, { page: 4 }, 0.15, "Mac")).json() as { applied: boolean }).applied).toBe(false);

    const newer = await (await put(12, "epubcfi(/6/4!/4/2)", 0.5, "Mac")).json() as Book & { applied: boolean };
    expect(newer).toMatchObject({ applied: true, progress: 0.5, locator: "epubcfi(/6/4!/4/2)", last_opened_at: "2026-12-01T12:00:00.000Z",
      started_at: "2026-12-01T10:00:00.000Z" });

    // A finished book stays finished when it is opened again.
    await send(`/v1/books/${book.id}`, "PATCH", { status: "finished" });
    expect(((await (await put(13, { page: 1 }, 0)).json()) as Book).status).toBe("finished");

    expect((await send(`/v1/books/${book.id}/position`, "PUT", { locator: {}, progress: 2, at: at(14) })).status).toBe(400);
    expect((await send(`/v1/books/${book.id}/position`, "PUT", { locator: {}, progress: 0.5, at: "yesterday" })).status).toBe(400);
    expect((await send(`/v1/books/${book.id}/position`, "PUT", { progress: 0.5, at: at(14) })).status).toBe(400);
  });

  it("records sittings once each and adds them up by day", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10));
    const sit = (start: string, minutes: number, device = "iPhone") => send(`/v1/books/${book.id}/sessions`, "POST", {
      started_at: start, ended_at: new Date(Date.parse(start) + minutes * 60_000).toISOString(), start_progress: 0.1, end_progress: 0.2, device,
    });
    const first = await sit("2026-03-01T08:00:00Z", 30);
    expect(first.status).toBe(201);
    const row = await first.json() as { id: string; minutes: number };
    expect(row.minutes).toBe(30);
    const retry = await sit("2026-03-01T08:00:00Z", 30);
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { id: string }).id).toBe(row.id);
    await sit("2026-03-01T20:00:00Z", 15, "Mac");
    await sit("2026-03-02T21:30:00Z", 45);
    await sit("2026-03-04T23:30:00Z", 20); // 4 March in UTC, 5 March in Kathmandu
    await sit("2025-12-31T10:00:00Z", 60);
    expect((await send(`/v1/books/${book.id}/sessions`, "POST", { started_at: "2026-03-01T08:00:00Z", ended_at: "2026-03-01T07:00:00Z" })).status).toBe(400);

    const sittings = await (await send(`/v1/books/${book.id}/sessions`)).json() as { items: unknown[] };
    expect(sittings.items).toHaveLength(5);

    await send(`/v1/books/${book.id}`, "PATCH", { status: "finished", finished_at: "2026-03-05T09:00:00Z" });
    const stats = await (await send("/v1/books/stats?year=2026")).json() as Record<string, unknown>;
    expect(stats).toMatchObject({
      year: 2026, tz: "UTC", total_minutes: 110, reading_days: 3, books_finished: 1,
      days: [{ date: "2026-03-01", minutes: 45, sessions: 2 }, { date: "2026-03-02", minutes: 45, sessions: 1 }, { date: "2026-03-04", minutes: 20, sessions: 1 }],
      finished: [{ id: book.id, title: "A Book", finished_at: "2026-03-05T09:00:00.000Z" }],
      streak: { longest: 2 },
    });
    const kathmandu = await (await send("/v1/books/stats?year=2026&tz=Asia/Kathmandu")).json() as { days: Array<{ date: string }> };
    expect(kathmandu.days.map((d) => d.date)).toEqual(["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-05"]);
    expect((await send("/v1/books/stats?year=abc")).status).toBe(400);
  });

  it("counts the current streak up to today, or yesterday while today is unread", () => {
    const dayOf = (at: string) => at.slice(0, 10);
    const s = (day: string) => ({ started_at: `${day}T08:00:00Z`, ended_at: `${day}T08:10:00Z` });
    const sessions = [s("2026-12-01"), s("2026-12-02"), s("2026-12-03"), s("2026-11-20")];
    expect(readingStats(sessions, [], 2026, dayOf, "2026-12-04").streak).toEqual({ current: 3, longest: 3, today: false });
    expect(readingStats(sessions, [], 2026, dayOf, "2026-12-03").streak).toEqual({ current: 3, longest: 3, today: true });
    expect(readingStats(sessions, [], 2026, dayOf, "2026-12-05").streak.current).toBe(0);
  });

  it("auto-syncs accepted reading positions to linked shelf books without publishing or regressing completed books", async () => {
    const { send, db } = setup();
    db.exec(`INSERT INTO shelf_items (id, type, title, author, status, published)
             VALUES (101, 'book', 'EPUB Book', 'A. Author', 'want_to_read', 0),
                    (102, 'book', 'PDF Book', 'B. Author', 'want_to_read', 0),
                    (103, 'book', 'Finished Book', 'C. Author', 'completed', 1)`);

    const epub = await uploadBook(send, fileOf(10, 1), {
      filename: "epub-book.epub",
      sha: SHA("1"),
      metadata: { title: "EPUB Book", author: "A. Author" },
    });
    expect(epub.shelf_item_id).toBe(101);

    const epubPos = await (await send(`/v1/books/${epub.id}/position`, "PUT", {
      locator: { href: "ch1.xhtml", locations: { progression: 0.42, totalProgression: 0.42 } },
      progress: 0.42,
      at: "2026-12-10T10:00:00Z",
      device: "iPhone",
    })).json() as Book & { applied: boolean };
    expect(epubPos.applied).toBe(true);

    const epubShelf = db.prepare("SELECT status, published, progress_current, progress_total, progress_unit, started_at FROM shelf_items WHERE id = 101").get() as Record<string, unknown>;
    expect(epubShelf).toMatchObject({
      status: "reading",
      published: 0,
      progress_current: 42,
      progress_total: 100,
      progress_unit: "percent",
      started_at: "2026-12-10T10:00:00.000Z",
    });

    // Moving further in the book updates progress without duplicating the 'started' diary entry.
    await send(`/v1/books/${epub.id}/position`, "PUT", {
      locator: { href: "ch2.xhtml", locations: { progression: 0.55, totalProgression: 0.55 } },
      progress: 0.55,
      at: "2026-12-10T11:00:00Z",
      device: "iPhone",
    });
    const starts = db.prepare("SELECT COUNT(*) AS n FROM shelf_log WHERE item_id = 101 AND kind = 'started'").get() as { n: number };
    expect(starts.n).toBe(1);

    // An older position (applied: false) must not move the shelf back.
    const stale = await (await send(`/v1/books/${epub.id}/position`, "PUT", {
      locator: { href: "ch1.xhtml", locations: { progression: 0.1 } },
      progress: 0.1,
      at: "2026-12-10T09:00:00Z",
      device: "Mac",
    })).json() as { applied: boolean };
    expect(stale.applied).toBe(false);
    expect((db.prepare("SELECT progress_current FROM shelf_items WHERE id = 101").get() as { progress_current: number }).progress_current).toBe(55);

    // PDF with stringified JSON locator (as sent by native iOS): 0-based position -> 1-based page.
    const pdf = await uploadBook(send, fileOf(10, 2), {
      filename: "pdf-book.pdf",
      sha: SHA("2"),
      metadata: { title: "PDF Book", author: "B. Author", page_count: 250 },
    });
    expect(pdf.shelf_item_id).toBe(102);
    const pdfLocatorJson = JSON.stringify({
      href: "#page=12",
      type: "application/pdf",
      locations: { position: 11, anchor: "page:11", totalProgression: 11 / 249 },
    });
    await send(`/v1/books/${pdf.id}/position`, "PUT", {
      locator: pdfLocatorJson,
      progress: 11 / 249,
      at: "2026-12-11T08:00:00Z",
      device: "iPhone",
    });
    const pdfShelf = db.prepare("SELECT status, published, progress_current, progress_total, progress_unit FROM shelf_items WHERE id = 102").get() as Record<string, unknown>;
    expect(pdfShelf).toMatchObject({
      status: "reading",
      published: 0,
      progress_current: 12,
      progress_total: 250,
      progress_unit: "page",
    });

    // A completed shelf book must never regress back to reading.
    const doneBook = await uploadBook(send, fileOf(10, 3), {
      filename: "finished-book.epub",
      sha: SHA("3"),
      metadata: { title: "Finished Book", author: "C. Author" },
    });
    expect(doneBook.shelf_item_id).toBe(103);
    await send(`/v1/books/${doneBook.id}/position`, "PUT", {
      locator: { href: "ch1.xhtml", locations: { progression: 0.2 } },
      progress: 0.2,
      at: "2026-12-12T08:00:00Z",
      device: "iPhone",
    });
    const doneShelf = db.prepare("SELECT status, published, progress_current FROM shelf_items WHERE id = 103").get() as Record<string, unknown>;
    expect(doneShelf).toMatchObject({ status: "completed", published: 1, progress_current: null });
  });

  it("auto-creates a private linked shelf entry on upload, keeps POST /v1/books/:id/shelf idempotent, and unlinks on DELETE /v1/shelf/:id", async () => {
    const { send, db } = setup();
    const book = await uploadBook(send, fileOf(10, 4), {
      filename: "private-book.epub",
      sha: SHA("4"),
      metadata: { title: "Private Book", author: "P. Writer" },
    });
    expect(book.shelf_item_id).not.toBeNull();
    const initialShelf = db.prepare("SELECT published, image_url, status, metadata_json FROM shelf_items WHERE id = ?").get(book.shelf_item_id) as Record<string, unknown>;
    expect(initialShelf).toMatchObject({ published: 0, image_url: null, status: "library" });
    expect(JSON.parse(String(initialShelf.metadata_json))).toEqual({ reading_format: "file" });

    await send(`/v1/books/${book.id}/cover`, "POST", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), { "Content-Type": "image/jpeg" });
    await send(`/v1/books/${book.id}/position`, "PUT", {
      locator: { href: "ch1.xhtml", locations: { progression: 0.35 } },
      progress: 0.35,
      at: "2026-12-12T10:00:00Z",
      device: "iPhone",
    });

    const syncedShelf = db.prepare("SELECT published, image_url, status, progress_current, progress_total, progress_unit FROM shelf_items WHERE id = ?").get(book.shelf_item_id) as Record<string, unknown>;
    expect(syncedShelf).toMatchObject({
      published: 0,
      image_url: null,
      status: "reading",
      progress_current: 35,
      progress_total: 100,
      progress_unit: "percent",
    });

    // Calling POST /v1/books/:id/shelf on an already-linked book is idempotent.
    const againRes = await send(`/v1/books/${book.id}/shelf`, "POST");
    expect(againRes.status).toBe(200);
    const again = await againRes.json() as { created: boolean; shelf_item: { id: number } };
    expect(again.created).toBe(false);
    expect(again.shelf_item.id).toBe(book.shelf_item_id);

    // Deleting the shelf item unlinks the book file without deleting it.
    expect((await send(`/v1/shelf/${book.shelf_item_id}`, "DELETE")).status).toBe(200);
    const afterBook = await (await send(`/v1/books/${book.id}`)).json() as Book;
    expect(afterBook.shelf_item_id).toBeNull();

    // POST /v1/books/:id/shelf recreates a private shelf entry cleanly.
    const recreatedRes = await send(`/v1/books/${book.id}/shelf`, "POST");
    expect(recreatedRes.status).toBe(201);
    const recreated = await recreatedRes.json() as {
      created: boolean;
      book: Book;
      shelf_item: { id: number; published: boolean; image_url: string | null; status: string; progress_current: number; progress_total: number; progress_unit: string };
    };
    expect(recreated.created).toBe(true);
    expect(recreated.book.shelf_item_id).toBe(recreated.shelf_item.id);
    expect(recreated.shelf_item).toMatchObject({
      published: false,
      image_url: null,
      status: "reading",
      progress_current: 35,
      progress_total: 100,
      progress_unit: "percent",
    });
  });

  it("respects reading_format: physical when syncing book positions", async () => {
    const { send, db } = setup();
    const book = await uploadBook(send, fileOf(10, 5), {
      filename: "thinking.epub",
      sha: SHA("5"),
      metadata: { title: "Thinking, Fast and Slow", author: "Daniel Kahneman" },
    });
    expect(book.shelf_item_id).not.toBeNull();
    db.prepare(
      `UPDATE shelf_items
       SET status = 'reading', progress_current = 142, progress_total = 499, progress_unit = 'page',
           reading_format = 'physical', metadata_json = ?
       WHERE id = ?`,
    ).run(JSON.stringify({ reading_format: "physical" }), book.shelf_item_id);

    const physicalPos = await (await send(`/v1/books/${book.id}/position`, "PUT", {
      locator: { href: "ch2.xhtml", locations: { progression: 0.25 } },
      progress: 0.25,
      at: "2026-12-12T12:00:00Z",
      device: "iPhone",
    })).json() as Book & { applied: boolean };
    expect(physicalPos.applied).toBe(true);
    expect(physicalPos.progress).toBe(0.25);

    const untouchedShelf = db.prepare("SELECT progress_current, progress_total, progress_unit FROM shelf_items WHERE id = ?").get(book.shelf_item_id) as Record<string, unknown>;
    expect(untouchedShelf).toEqual({ progress_current: 142, progress_total: 499, progress_unit: "page" });

    // Switching back to file resumes auto-sync.
    db.prepare("UPDATE shelf_items SET reading_format = 'file', metadata_json = ? WHERE id = ?")
      .run(JSON.stringify({ reading_format: "file" }), book.shelf_item_id);
    await send(`/v1/books/${book.id}/position`, "PUT", {
      locator: { href: "ch4.xhtml", locations: { progression: 0.4 } },
      progress: 0.4,
      at: "2026-12-12T13:00:00Z",
      device: "iPhone",
    });
    const syncedShelf = db.prepare("SELECT progress_current, progress_total, progress_unit FROM shelf_items WHERE id = ?").get(book.shelf_item_id) as Record<string, unknown>;
    expect(syncedShelf).toEqual({ progress_current: 40, progress_total: 100, progress_unit: "percent" });
  });

  it("backfills unlinked books via POST /v1/books/backfill-shelf idempotently", async () => {
    const { send, db } = setup();
    db.exec(`INSERT INTO shelf_items (id, type, title, author, status, published)
             VALUES (201, 'book', 'Matched Book', 'M. Author', 'completed', 1)`);
    db.exec(`INSERT INTO books (id, title, author, format, file_key, file_size, sha256, status, progress, added_at, updated_at, deleted_at)
             VALUES ('b-match', 'Matched Book', 'M. Author', 'epub', 'books/b-match.epub', 100, '${SHA("6")}', 'unread', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL),
                    ('b-new', 'Orphan PDF', NULL, 'pdf', 'books/b-new.pdf', 200, '${SHA("7")}', 'unread', 0, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', NULL),
                    ('b-del', 'Deleted File', NULL, 'epub', 'books/b-del.epub', 150, '${SHA("8")}', 'unread', 0, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z', '2026-02-01T00:00:00Z')`);

    const first = await (await send("/v1/books/backfill-shelf", "POST")).json() as Record<string, number>;
    expect(first).toEqual({ matched: 1, created: 1, total_processed: 2, remaining_unlinked: 0 });

    const matchRow = db.prepare("SELECT shelf_item_id FROM books WHERE id = 'b-match'").get() as { shelf_item_id: number };
    expect(matchRow.shelf_item_id).toBe(201);

    const newRow = db.prepare("SELECT shelf_item_id FROM books WHERE id = 'b-new'").get() as { shelf_item_id: number };
    const createdShelf = db.prepare("SELECT published, image_url, status, metadata_json FROM shelf_items WHERE id = ?").get(newRow.shelf_item_id) as Record<string, unknown>;
    expect(createdShelf).toMatchObject({ published: 0, image_url: null, status: "library" });
    expect(JSON.parse(String(createdShelf.metadata_json))).toEqual({ reading_format: "file" });

    const delRow = db.prepare("SELECT shelf_item_id FROM books WHERE id = 'b-del'").get() as { shelf_item_id: number | null };
    expect(delRow.shelf_item_id).toBeNull();

    // Calling again is a no-op.
    const second = await (await send("/v1/books/backfill-shelf", "POST")).json() as Record<string, number>;
    expect(second).toEqual({ matched: 0, created: 0, total_processed: 0, remaining_unlinked: 0 });
  });
});

describe("book highlights in the one highlights list", () => {
  it("highlights, notes and bookmarks a book with a locator, beside an article's highlights", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10), { metadata: { title: "The Book" } });
    const doc = await (await send("/v1/documents", "POST", { title: "An article", body: "Some real text here." })).json() as { id: string };
    const article = await send("/v1/highlights", "POST", { document_id: doc.id, text: "real text", prefix: "Some ", suffix: " here" });
    expect(article.status).toBe(201);
    const articleHighlight = await article.json() as Record<string, unknown>;
    // An article's highlight reads as before, plus the two new fields.
    expect(articleHighlight).toMatchObject({ document_id: doc.id, text: "real text", title: "An article", kind: "note", url: null, site: null,
      locator: null, highlight_kind: "highlight" });

    const cfi = { type: "epubcfi", value: "epubcfi(/6/4!/4/2,/1:0,/1:20)" };
    const highlight = await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, text: "a passage", color: "yellow", locator: cfi });
    expect(highlight.status).toBe(201);
    const h = await highlight.json() as { id: string };
    expect(h).toMatchObject({ document_id: `book:${book.id}`, title: "The Book", kind: "book", locator: cfi, highlight_kind: "highlight", color: "yellow" });

    const note = await (await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, text: "another", note: "why", kind: "note",
      locator: { page: 12, rects: [[1, 2, 3, 4]] } })).json();
    expect(note).toMatchObject({ highlight_kind: "note", note: "why", locator: { page: 12, rects: [[1, 2, 3, 4]] } });
    const imported = await (await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, text: "from Apple Books", created_at: "2024-02-12T09:30:00Z" })).json();
    expect(imported).toMatchObject({ created_at: "2024-02-12T09:30:00.000Z", highlight_kind: "highlight" });
    const bookmark = await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, kind: "bookmark", locator: { page: 40 } });
    expect(bookmark.status).toBe(201);
    expect(await bookmark.json()).toMatchObject({ text: "", highlight_kind: "bookmark" });

    // A highlight still needs its passage; the book must exist.
    expect((await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, kind: "note" })).status).toBe(400);
    expect((await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, text: "x", kind: "scribble" })).status).toBe(400);
    const missing = await send("/v1/highlights", "POST", { document_id: "book:nope", text: "x" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "not_found", message: "Book not found" } });

    const forBook = await (await send(`/v1/highlights?document_id=book:${book.id}`)).json() as { items: Array<{ highlight_kind: string }> };
    expect(forBook.items.map((x) => x.highlight_kind).sort()).toEqual(["bookmark", "highlight", "highlight", "note"]);
    const forArticle = await (await send(`/v1/highlights?document_id=${doc.id}`)).json() as { items: unknown[] };
    expect(forArticle.items).toHaveLength(1);
    const all = await (await send("/v1/highlights")).json() as { items: Array<{ kind: string }> };
    expect(all.items.map((x) => x.kind).sort()).toEqual(["book", "book", "book", "book", "note"]);

    // The locator and kind can be edited; null clears the locator.
    const edited = await (await send(`/v1/highlights/${h.id}`, "PATCH", { kind: "note", note: "later", locator: null })).json();
    expect(edited).toMatchObject({ highlight_kind: "note", note: "later", locator: null, color: "yellow" });
    const colour = await (await send(`/v1/highlights/${h.id}`, "PATCH", { color: "blue" })).json();
    expect(colour).toMatchObject({ highlight_kind: "note", color: "blue" });

    // A deleted book's highlights leave the list with it.
    await send(`/v1/books/${book.id}`, "DELETE");
    const left = await (await send("/v1/highlights")).json() as { items: Array<{ document_id: string }> };
    expect(left.items.map((x) => x.document_id)).toEqual([doc.id]);
  });

  it("reads and writes articles' highlights as before while 0064 isn't applied", async () => {
    const { send } = setup({ migrations: allMigrations().filter((name) => name < "0064") });
    const doc = await (await send("/v1/documents", "POST", { title: "Old", body: "Text to mark." })).json() as { id: string };
    const created = await send("/v1/highlights", "POST", { document_id: doc.id, text: "Text" });
    expect(created.status).toBe(201);
    const h = await created.json() as Record<string, unknown>;
    expect(Object.keys(h).sort()).toEqual(["color", "created_at", "document_id", "id", "kind", "note", "prefix", "site", "suffix", "text", "title", "updated_at", "url"]);
    expect((await (await send("/v1/highlights")).json() as { items: unknown[] }).items).toHaveLength(1);
    expect((await send(`/v1/highlights/${h.id}`, "PATCH", { note: "n" })).status).toBe(200);
    expect((await send("/v1/highlights", "POST", { document_id: "book:x", text: "x" })).status).toBe(404);
  });

  it("lists highlights in index order with books and shelf_items joined (no sort of the table)", () => {
    const { db } = testD1({ migrations: "all" });
    const rows = db.prepare(`EXPLAIN QUERY PLAN SELECT h.id FROM highlights h
      LEFT JOIN documents d ON d.id = h.document_id
      LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6)
      LEFT JOIN shelf_items s ON h.document_id LIKE 'shelf:%' AND s.id = CAST(substr(h.document_id, 7) AS INTEGER) AND h.document_id = 'shelf:' || s.id AND s.type IN ('book', 'manga')
      LEFT JOIN links l ON l.document_id = h.document_id
      WHERE h.deleted_at IS NULL AND ((d.id IS NOT NULL AND d.deleted_at IS NULL) OR (b.id IS NOT NULL AND b.deleted_at IS NULL) OR s.id IS NOT NULL)
      ORDER BY h.created_at DESC, h.id DESC LIMIT 501`).all() as Array<{ detail: string }>;
    const plan = rows.map((r) => r.detail).join(" | ");
    expect(plan).toMatch(/highlights_created/);
    expect(plan).not.toMatch(/TEMP B-TREE FOR ORDER BY/);
  });
});

describe("unified Books rebuild (0078)", () => {
  it("serves GET /v1/books/library with strong ETag/304 and combined highlight counts", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10, 11), {
      filename: "dune.epub",
      sha: SHA("d"),
      metadata: { title: "Dune", author: "Frank Herbert" },
    });
    expect(book.shelf_item_id).not.toBeNull();
    expect((await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, text: "Fear is the mind-killer." })).status).toBe(201);
    expect((await send("/v1/highlights", "POST", { document_id: `shelf:${book.shelf_item_id}`, text: "A physical quote." })).status).toBe(201);

    const first = await send("/v1/books/library");
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const body = await first.json() as {
      items: Array<{ id: number; reading_format: string | null; reading_kind: string }>;
      books: Book[];
      diary: unknown[];
      highlight_counts: Record<string, number>;
    };
    expect(body.books).toHaveLength(1);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ id: book.shelf_item_id, reading_format: "file", reading_kind: "book" });
    expect(body.highlight_counts[String(book.shelf_item_id)]).toBe(2);

    const cached = await send("/v1/books/library", "GET", undefined, { "If-None-Match": etag! });
    expect(cached.status).toBe(304);
  });

  it("atomically syncs shelf status changes onto linked books on PATCH and POST /log", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10, 12), {
      filename: "clean-code.pdf",
      sha: SHA("e"),
      metadata: { title: "Clean Code", author: "Robert Martin", page_count: 400 },
    });
    const shelfId = book.shelf_item_id!;

    const logRes = await send(`/v1/shelf/${shelfId}/log`, "POST", {
      kind: "finished",
      logged_at: "2026-12-20",
      rating: 4,
    });
    expect(logRes.status).toBe(201);
    const logBody = await logRes.json() as { item: { status: string; completed_at: string }; books: Book[] };
    expect(logBody.item.status).toBe("completed");
    expect(logBody.item.completed_at).toBe("2026-12-20");
    expect(logBody.books[0]).toMatchObject({ id: book.id, status: "finished", finished_at: "2026-12-20T00:00:00.000Z" });

    const patchRes = await send(`/v1/shelf/${shelfId}`, "PATCH", {
      status: "paused",
      reading_format: "physical",
      reading_kind: "document",
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json() as {
      item: { status: string; reading_format: string; reading_kind: string };
      books: Book[];
    };
    expect(patchBody.item).toMatchObject({ status: "paused", reading_format: "physical", reading_kind: "document" });
    expect(patchBody.books[0]).toMatchObject({ id: book.id, status: "unread", finished_at: null });
  });

  it("returns publish-preview without leaking private notes, stance, or private covers", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10, 13), {
      filename: "meditations.epub",
      sha: SHA("f"),
      metadata: { title: "Meditations", author: "Marcus Aurelius" },
    });
    const shelfId = book.shelf_item_id!;
    await send(`/v1/shelf/${shelfId}`, "PATCH", { note: "Super private journal thought", public_caption: "Worth rereading." });
    await send("/v1/highlights", "POST", { document_id: `shelf:${shelfId}`, text: "Waste no more time.", note: "Private note", stance: "agree" });
    await send("/v1/highlights", "POST", { document_id: `book:${book.id}`, text: "You have power over your mind." });

    const preview = await (await send(`/v1/shelf/${shelfId}/publish-preview`)).json() as {
      will_publish: { cover_url: string | null; public_caption: string | null };
      stays_private: { has_note: boolean; file_count: number; private_highlights: number; published_highlights: number };
      highlights: Array<Record<string, unknown>>;
    };
    expect(preview.will_publish).toMatchObject({ cover_url: null, public_caption: "Worth rereading." });
    expect(preview.stays_private).toMatchObject({ has_note: true, file_count: 1, private_highlights: 2, published_highlights: 0 });
    expect(preview.highlights).toHaveLength(2);
    expect(preview.highlights[0]).not.toHaveProperty("note");
    expect(preview.highlights[0]).not.toHaveProperty("stance");
  });

  it("merges duplicate shelf books atomically including files, diary, and shelf:<id> highlights", async () => {
    const { send } = setup();
    const book = await uploadBook(send, fileOf(10, 14), {
      filename: "dup.pdf",
      sha: SHA("1"),
      metadata: { title: "Sapiens", author: "Yuval Harari" },
    });
    const sourceId = book.shelf_item_id!;
    const targetRes = await (await send("/v1/shelf", "POST", {
      type: "book",
      title: "Sapiens: A Brief History",
      status: "completed",
      published: true,
      note: "Target note",
    })).json() as { id: number };
    await send(`/v1/shelf/${sourceId}`, "PATCH", { note: "Source note", rating: 5, rating_scale: 5 });
    await send(`/v1/shelf/${sourceId}/log`, "POST", { kind: "note", note: "Finished chapter 1" });
    await send("/v1/highlights", "POST", { document_id: `shelf:${sourceId}`, text: "Imagined orders." });

    const mergeRes = await send("/v1/books/merge", "POST", { source_id: sourceId, target_id: targetRes.id });
    expect(mergeRes.status).toBe(200);
    const merged = await mergeRes.json() as {
      item: { id: number; author: string; rating: number; note: string; published: boolean };
      books: Book[];
    };
    expect(merged.item).toMatchObject({ id: targetRes.id, author: "Yuval Harari", rating: 5, published: true });
    expect(merged.item.note).toContain("Target note");
    expect(merged.item.note).toContain("Source note");
    expect(merged.books[0]?.shelf_item_id).toBe(targetRes.id);

    expect((await send(`/v1/shelf/${sourceId}?include_unpublished=1`)).status).toBe(404);
    const hl = await (await send(`/v1/highlights?shelf_item_id=${targetRes.id}`)).json() as { items: Array<{ document_id: string }> };
    expect(hl.items.map((x) => x.document_id)).toEqual([`shelf:${targetRes.id}`]);
  });

  it("supports physical shelf:<id> highlights in /v1/highlights and /v1/site/book-highlights", async () => {
    const { send, env } = setup();
    const created = await (await send("/v1/shelf", "POST", {
      type: "book",
      title: "Physical Book",
      author: "A. Writer",
      published: false,
      reading_format: "physical",
    })).json() as { id: number };
    const h = await (await send("/v1/highlights", "POST", {
      document_id: `shelf:${created.id}`,
      text: "A quote typed via Live Text.",
    })).json() as { id: string; kind: string; title: string };
    expect(h).toMatchObject({ kind: "book", title: "Physical Book" });

    // Cannot publish a highlight while the shelf book is private.
    expect((await send(`/v1/highlights/${h.id}`, "PATCH", { published: true })).status).toBe(400);

    await send(`/v1/shelf/${created.id}`, "PATCH", { published: true });
    expect((await send(`/v1/highlights/${h.id}`, "PATCH", { published: true })).status).toBe(200);

    const siteApp = new Hono<{ Bindings: Env }>();
    siteApp.route("/v1/site", siteReadingRoute);
    const siteRes = await siteApp.request("/v1/site/book-highlights", {}, env);
    expect(siteRes.status).toBe(200);
    const siteBody = await siteRes.json() as { items: Array<{ shelf_item_id: number; text: string }> };
    expect(siteBody.items).toEqual([
      expect.objectContaining({ shelf_item_id: created.id, text: "A quote typed via Live Text." }),
    ]);
  });

  it("strips reading_format and reading_kind from GET /v1/shelf for website callers", async () => {
    const { send, env } = setup();
    await send("/v1/shelf", "POST", { type: "book", title: "Public Book", published: true, reading_format: "physical", reading_kind: "book" });
    const app = new Hono<{ Bindings: Env }>();
    app.use("/v1/*", requireAuth);
    app.route("/v1/shelf", shelfRoute);
    const siteEnv = { ...env, SITE_TOKEN: "site" } as Env;
    const res = await app.request("/v1/shelf?type=book", { headers: { Authorization: "Bearer site" } }, siteEnv);
    expect(res.status).toBe(200);
    const rows = await res.json() as Array<Record<string, unknown>>;
    expect(rows[0]).not.toHaveProperty("reading_format");
    expect(rows[0]).not.toHaveProperty("reading_kind");
    expect(rows[0].note).toBeNull();
  });
});

describe("books stay private", () => {
  it("are behind the bearer token and never among the website's reads", async () => {
    for (const path of ["/v1/books", "/v1/books/abc", "/v1/books/abc/file", "/v1/books/abc/cover", "/v1/books/stats"]) {
      expect(isSitePath(path), path).toBe(false);
      expect(isSiteRead("GET", path), path).toBe(false);
    }
    const app = new Hono<{ Bindings: Env }>();
    app.use("/v1/*", requireAuth);
    app.route("/v1/books", booksRoute);
    const env = { ...setup().env, SITE_TOKEN: "site" } as Env;
    expect((await app.request("/v1/books", {}, env)).status).toBe(401);
    expect((await app.request("/v1/books/x/file", { headers: { Authorization: "Bearer site" } }, env)).status).toBe(403);
    expect((await app.request("/v1/books", { headers: { Authorization: "Bearer owner" } }, env)).status).toBe(200);
  });
});
