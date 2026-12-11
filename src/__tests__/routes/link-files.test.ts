import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { testD1 } from "../helpers/d1";
import linksRoute from "../../routes/links";
import booksRoute from "../../routes/books";
import { anchorPage, linkFileSha, pdfLocator, titleFromFilename } from "../../services/links/files";

// PDFs shared as files land in the Inbox like links, and move to Books with
// their highlights and place.

function bucket() {
  const objects = new Map<string, Uint8Array>();
  const objectOf = (key: string, data: Uint8Array) => ({ key, size: data.byteLength, body: data, etag: "e", httpEtag: '"e"', httpMetadata: {} });
  return {
    objects,
    bucket: {
      async put(key: string, value: ArrayBuffer) { objects.set(key, new Uint8Array(value).slice()); return {}; },
      async get(key: string) { const d = objects.get(key); return d ? objectOf(key, d) : null; },
      async head(key: string) { const d = objects.get(key); return d ? objectOf(key, d) : null; },
      async delete(key: string) { objects.delete(key); },
    } as unknown as R2Bucket,
  };
}

function setup() {
  const { db, DB } = testD1({ migrations: "all" });
  const priv = bucket();
  const env = { DB, R2_PRIVATE: priv.bucket, API_BASE_URL: "https://api.example.test", API_TOKEN: "owner" } as Env;
  const root = new Hono<{ Bindings: Env }>();
  root.route("/v1/links", linksRoute);
  root.route("/v1/books", booksRoute);
  const send = (path: string, method = "GET", body?: Uint8Array | object) => root.request(path, {
    method,
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    headers: body instanceof Uint8Array ? { "Content-Type": "application/pdf" } : { "Content-Type": "application/json" },
  }, env);
  return { db, env, send, priv };
}

const pdf = (text = "hello") => new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`);
type Link = { id: string; url: string; title: string; kind: string; state: string; excerpt: string | null; reading_minutes: number | null; fetch_error: string | null; fetched_at: string | null };

describe("PDF files in the Inbox", () => {
  it("saves a shared PDF as an Inbox link at its own private address", async () => {
    const { send, priv } = setup();
    const res = await send("/v1/links/files?filename=Management-Time-Whos-Got-The-Monkey.pdf&excerpt=%20Time%20is%20short.%20&words=4600", "POST", pdf());
    expect(res.status).toBe(201);
    const link = await res.json() as Link;
    expect(link.url).toMatch(/^https:\/\/api\.example\.test\/v1\/links\/files\/[0-9a-f]{64}\.pdf$/);
    expect(link).toMatchObject({ title: "Management Time Whos Got The Monkey", kind: "pdf", state: "inbox", excerpt: "Time is short.", reading_minutes: 20, fetch_error: null });
    expect(link.fetched_at).not.toBeNull();
    expect([...priv.objects.keys()]).toEqual([`links/${link.url.match(/([0-9a-f]{64})/)![1]}.pdf`]);

    // The file reads back, and the same file again is the same link.
    const file = await send(new URL(link.url).pathname);
    expect(file.status).toBe(200);
    expect(file.headers.get("Content-Type")).toBe("application/pdf");
    expect(new TextDecoder().decode(await file.arrayBuffer())).toContain("%PDF");
    const again = await send("/v1/links/files?filename=other.pdf&title=Another%20name", "POST", pdf());
    expect(again.status).toBe(200);
    expect((await again.json() as Link).id).toBe(link.id);

    // Refetching a file never goes to the network.
    const refetch = await send(`/v1/links/${link.id}/refetch`, "POST");
    expect((await refetch.json() as Link).fetch_error).toBeNull();
  });

  it("prefers the PDF's own title, and turns away what isn't a PDF", async () => {
    const { send } = setup();
    const res = await send("/v1/links/files?filename=scan_0042.pdf&title=Management%20Time%3A%20Who%27s%20Got%20the%20Monkey%3F", "POST", pdf("x"));
    expect((await res.json() as Link).title).toBe("Management Time: Who's Got the Monkey?");
    expect((await send("/v1/links/files?filename=a.pdf", "POST", new TextEncoder().encode("<html>nope</html>"))).status).toBe(415);
    expect((await send("/v1/links/files", "POST", new Uint8Array())).status).toBe(400);
    expect((await send(`/v1/links/files/${"0".repeat(64)}.pdf`)).status).toBe(404);
    expect((await send("/v1/links/files/../../secret")).status).toBe(404);
  });

  it("moves a shared PDF to Books with its highlights and place", async () => {
    const { db, send } = setup();
    const link = await (await send("/v1/links/files?filename=paper.pdf", "POST", pdf("paper"))).json() as Link;
    const now = new Date().toISOString();
    db.prepare("INSERT INTO highlights (id, document_id, text, prefix, suffix, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?)")
      .run("h1", link.id, "the monkey", "pdf:1;p=3;c=10,10", now, now);
    await send(`/v1/links/${link.id}/progress`, "PUT", { progress: 0.5, anchor: "page:5", updated_at: now });

    const moved = await send(`/v1/links/${link.id}/book`, "POST", { title: "Paper", author: "Someone", page_count: 11 });
    expect(moved.status).toBe(200);
    const { book } = await moved.json() as { book: { id: string; title: string; author: string; format: string; status: string } };
    expect(book).toMatchObject({ title: "Paper", author: "Someone", format: "pdf", status: "reading" });

    const h = db.prepare("SELECT document_id, locator FROM highlights WHERE id = 'h1'").get() as { document_id: string; locator: string };
    expect(h.document_id).toBe(`book:${book.id}`);
    expect(JSON.parse(h.locator)).toMatchObject({ href: "#page=4", locations: { position: 3, anchor: "page:3" }, text: { highlight: "the monkey" } });
    const row = db.prepare("SELECT file_key, locator, page_count FROM books WHERE id = ?").get(book.id) as { file_key: string; locator: string; page_count: number };
    expect(row.file_key).toBe(`links/${link.url.match(/([0-9a-f]{64})/)![1]}.pdf`);
    expect(JSON.parse(row.locator).locations.anchor).toBe("page:5");
    expect(row.page_count).toBe(11);

    // The link is gone from the Inbox (deleted, restorable), and the book's file reads.
    expect((await send(`/v1/links/${link.id}`)).status).toBe(404);
    expect((await send(`/v1/books/${book.id}/file`)).status).toBe(200);
  });

  it("needs a book for a PDF saved by its web address, and keeps featured links put", async () => {
    const { db, send } = setup();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, status, source, created_at, updated_at, version) VALUES ('w1', 'link', 'Links', 'Web PDF', 'web-pdf', '', 'private', 'draft', 'api', ?, ?, 1)").run(now, now);
    db.prepare("INSERT INTO links (document_id, url) VALUES ('w1', 'https://example.com/a.pdf')").run();
    expect((await send("/v1/links/w1/book", "POST", {})).status).toBe(400);
    db.prepare("UPDATE links SET published = 1 WHERE document_id = 'w1'").run();
    expect((await send("/v1/links/w1/book", "POST", {})).status).toBe(409);
  });
});

describe("file helpers", () => {
  it("reads names, anchors and addresses", () => {
    expect(titleFromFilename("Management-Time-Whos-Got-The-Monkey.pdf")).toBe("Management Time Whos Got The Monkey");
    expect(titleFromFilename("")).toBe("Untitled PDF");
    expect(anchorPage("pdf:1;p=12;c=1,2")).toBe(12);
    expect(anchorPage(null)).toBe(0);
    expect(pdfLocator(0, 1).locations.totalProgression).toBe(1);
    expect(pdfLocator(5, 11).locations.totalProgression).toBe(0.5);
    const env = { API_BASE_URL: "https://api.example.test" } as Env;
    expect(linkFileSha(env, `https://api.example.test/v1/links/files/${"a".repeat(64)}.pdf`)).toBe("a".repeat(64));
    expect(linkFileSha(env, `https://evil.test/v1/links/files/${"a".repeat(64)}.pdf`)).toBeNull();
    expect(linkFileSha(env, "https://example.com/a.pdf")).toBeNull();
  });
});
