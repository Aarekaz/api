import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { allMigrations, testD1, type TestD1 } from "../helpers/d1";
import { requireAuth } from "../../middleware/auth";
import { isSiteRead } from "../../lib/site-reads";
import linksRoute from "../../routes/links";
import highlightsRoute from "../../routes/highlights";
import shelfRoute from "../../routes/shelf";
import siteReadingRoute from "../../routes/site-reading";

// The reading anuragd.me shows: only links and passages the owner published,
// only whitelisted fields, and never the owner's notes.
let d1: TestD1;
let env: Env;

function appFor() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/links", linksRoute);
  app.route("/v1/highlights", highlightsRoute);
  app.route("/v1/shelf", shelfRoute);
  app.route("/v1/site", siteReadingRoute);
  return app;
}
const app = appFor();
const call = (path: string, token = "site-token", method = "GET", body?: unknown) =>
  app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, env);
const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
type Page<T = Record<string, unknown>> = { items: T[]; next_cursor: string | null };

const T = "2026-12-01T00:00:00.000Z";
function seed(db: TestD1["db"]) {
  const meta = JSON.stringify({ image: "https://img.example/a.png", icon: "https://img.example/i.png", starred_at: T, tags: ["secret-tag"] });
  db.exec(`
    INSERT INTO documents (id, kind, folder, title, slug, body, frontmatter_json, visibility, created_at, updated_at, version) VALUES
      ('pub', 'link', '', 'Public piece', 'pub', 'THE ARTICLE BODY', '${meta}', 'private', '2026-12-03T00:00:00.000Z', '${T}', 1),
      ('priv', 'link', '', 'Private piece', 'priv', 'PRIVATE BODY', NULL, 'private', '2026-12-02T00:00:00.000Z', '${T}', 1),
      ('gone', 'link', '', 'Deleted piece', 'gone', '', NULL, 'private', '2026-12-01T00:00:00.000Z', '${T}', 1),
      ('n1', 'note', '', 'A note', 'n1', 'note text', NULL, 'private', '${T}', '${T}', 1);
    UPDATE documents SET deleted_at = '${T}' WHERE id = 'gone';
    INSERT INTO links (document_id, url, site, excerpt, reading_minutes, read_at) VALUES
      ('pub', 'https://example.com/pub', 'Example', 'An excerpt', 7, '${T}'),
      ('priv', 'https://example.com/priv', 'Example', 'Private excerpt', 3, '${T}'),
      ('gone', 'https://example.com/gone', 'Example', NULL, NULL, '${T}');
    INSERT INTO link_reading (document_id, progress, note, note_updated_at) VALUES ('pub', 0.5, 'MY PRIVATE LINK NOTE', '${T}');
    INSERT INTO highlights (id, document_id, text, note, created_at, updated_at, kind) VALUES
      ('h-public', 'pub', '  A public passage  ', 'PRIVATE HIGHLIGHT NOTE', '2026-12-03T01:00:00.000Z', '${T}', 'highlight'),
      ('h-private', 'pub', 'A private passage', NULL, '2026-12-03T02:00:00.000Z', '${T}', 'highlight'),
      ('h-on-private-link', 'priv', 'On a private link', NULL, '2026-12-03T03:00:00.000Z', '${T}', 'highlight'),
      ('h-bookmark', 'pub', '', NULL, '2026-12-03T04:00:00.000Z', '${T}', 'bookmark'),
      ('h-note-mark', 'pub', 'note only', 'x', '2026-12-03T05:00:00.000Z', '${T}', 'note'),
      ('h-deleted', 'pub', 'Deleted passage', NULL, '2026-12-03T06:00:00.000Z', '${T}', 'highlight'),
      ('h-on-note', 'n1', 'In a note', NULL, '2026-12-03T07:00:00.000Z', '${T}', 'highlight'),
      ('h-on-deleted-link', 'gone', 'On a deleted link', NULL, '2026-12-03T08:00:00.000Z', '${T}', 'highlight');
    UPDATE highlights SET deleted_at = '${T}' WHERE id = 'h-deleted';
    -- Marked public straight in the table, to prove the read itself filters (the API refuses these).
    UPDATE links SET published = 1, public_caption = 'Worth it' WHERE document_id IN ('pub', 'gone');
    UPDATE highlights SET published = 1 WHERE id IN ('h-public', 'h-on-private-link', 'h-bookmark', 'h-note-mark', 'h-deleted', 'h-on-note', 'h-on-deleted-link');
  `);
}

beforeEach(() => {
  d1 = testD1({ migrations: "all" });
  env = { DB: d1.DB, API_TOKEN: "owner-token", SITE_TOKEN: "site-token" } as Env;
  seed(d1.db);
});
afterEach(() => d1.db.close());

describe("GET /v1/site/links", () => {
  it("lists only published links, with exactly the whitelisted fields", async () => {
    const res = await call("/v1/site/links");
    expect(res.status).toBe(200);
    const body = await json<Page>(res);
    expect(body).toEqual({
      items: [{
        id: "pub", title: "Public piece", url: "https://example.com/pub", site: "Example", excerpt: "An excerpt",
        reading_minutes: 7, read_at: T, starred_at: T, image_url: "https://img.example/a.png",
        icon_url: "https://img.example/i.png", visibility: "public", public_caption: "Worth it",
      }],
      next_cursor: null,
    });
    const text = JSON.stringify(body);
    for (const secret of ["Private piece", "THE ARTICLE BODY", "MY PRIVATE LINK NOTE", "secret-tag", "Deleted piece", "progress"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("is the same for the owner's token (no token decides what a row shows)", async () => {
    expect(await json(await call("/v1/site/links", "owner-token"))).toEqual(await json(await call("/v1/site/links")));
  });

  it("pages by cursor", async () => {
    d1.db.exec(`INSERT INTO documents (id, kind, folder, title, slug, body, created_at, updated_at, version) VALUES
      ('pub2', 'link', '', 'Second', 'pub2', '', '2026-12-04T00:00:00.000Z', '${T}', 1);
      INSERT INTO links (document_id, url, published) VALUES ('pub2', 'https://example.com/2', 1);`);
    const first = await json<Page<{ id: string }>>(await call("/v1/site/links?limit=1"));
    expect(first.items.map((l) => l.id)).toEqual(["pub2"]);
    const second = await json<Page<{ id: string }>>(await call(`/v1/site/links?limit=1&cursor=${first.next_cursor}`));
    expect(second.items.map((l) => l.id)).toEqual(["pub"]);
    expect(second.next_cursor).toBeNull();
    const bad = await call("/v1/site/links?cursor=nope");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Invalid cursor" });
  });
});

describe("GET /v1/site/highlights", () => {
  it("lists only published passages in published links, never notes, bookmarks or note-only marks", async () => {
    const body = await json<Page>(await call("/v1/site/highlights"));
    expect(body).toEqual({
      items: [{ id: "h-public", kind: "link", document_id: "pub", text: "A public passage", created_at: "2026-12-03T01:00:00.000Z" }],
      next_cursor: null,
    });
    expect(JSON.stringify(body)).not.toContain("PRIVATE HIGHLIGHT NOTE");
  });

  it("filters by link", async () => {
    expect((await json<Page>(await call("/v1/site/highlights?document_id=priv"))).items).toEqual([]);
    expect((await json<Page>(await call("/v1/site/highlights?document_id=pub"))).items).toHaveLength(1);
  });

  it("drops a link's passages when the link is taken off the site", async () => {
    expect((await call("/v1/links/pub", "owner-token", "PATCH", { published: false })).status).toBe(200);
    expect((await json<Page>(await call("/v1/site/highlights"))).items).toEqual([]);
    expect((await json<Page>(await call("/v1/site/links"))).items).toEqual([]);
  });
});

describe("publishing from the app", () => {
  it("is private by default: a new link and a new highlight are not on the site", async () => {
    d1.db.exec("UPDATE links SET published = 0; UPDATE highlights SET published = 0;");
    const h = await json<{ id: string; published: boolean }>(
      await call("/v1/highlights", "owner-token", "POST", { document_id: "pub", text: "Fresh passage" }),
    );
    expect(h.published).toBe(false);
    expect((await json<Page>(await call("/v1/site/links"))).items).toEqual([]);
    expect((await json<Page>(await call("/v1/site/highlights"))).items).toEqual([]);
  });

  it("puts a link and one passage on the site with PATCH, and the owner's replies show it", async () => {
    d1.db.exec("UPDATE links SET published = 0, public_caption = NULL; UPDATE highlights SET published = 0;");
    const link = await json<{ published: boolean; public_caption: string | null }>(
      await call("/v1/links/priv", "owner-token", "PATCH", { published: true, public_caption: "  Read this  " }),
    );
    expect(link).toMatchObject({ published: true, public_caption: "Read this" });
    const h = await json<{ published: boolean }>(await call("/v1/highlights/h-on-private-link", "owner-token", "PATCH", { published: true }));
    expect(h.published).toBe(true);
    const links = await json<Page<{ id: string; public_caption: string }>>(await call("/v1/site/links"));
    expect(links.items.map((l) => [l.id, l.public_caption])).toEqual([["priv", "Read this"]]);
    const marks = await json<Page<{ id: string }>>(await call("/v1/site/highlights"));
    expect(marks.items.map((m) => m.id)).toEqual(["h-on-private-link"]);
    // The owner's list says which are public.
    const all = await json<Page<{ id: string; published: boolean }>>(await call("/v1/links", "owner-token"));
    expect(all.items.find((l) => l.id === "priv")?.published).toBe(true);
    expect(all.items.find((l) => l.id === "pub")?.published).toBe(false);
  });

  it("refuses to publish a bookmark or a note-only mark", async () => {
    for (const id of ["h-bookmark", "h-note-mark"]) {
      const res = await call(`/v1/highlights/${id}`, "owner-token", "PATCH", { published: true });
      expect(res.status, id).toBe(400);
    }
  });

  it("can't be done with the website's token", async () => {
    expect((await call("/v1/links/priv", "site-token", "PATCH", { published: true })).status).toBe(403);
    expect((await call("/v1/highlights/h-private", "site-token", "PATCH", { published: true })).status).toBe(403);
    expect((await call("/v1/links", "site-token")).status).toBe(403);
    expect((await call("/v1/highlights", "site-token")).status).toBe(403);
  });

  it("are the website's reads, by GET only", () => {
    expect(isSiteRead("GET", "/v1/site/links")).toBe(true);
    expect(isSiteRead("GET", "/v1/site/highlights")).toBe(true);
    expect(isSiteRead("POST", "/v1/site/links")).toBe(false);
    expect(isSiteRead("GET", "/v1/site/links/pub")).toBe(false);
  });
});

describe("before 0065 is applied", () => {
  beforeEach(() => {
    d1.db.close();
    d1 = testD1({ migrations: allMigrations().filter((name) => name < "0065") });
    env = { DB: d1.DB, API_TOKEN: "owner-token", SITE_TOKEN: "site-token" } as Env;
    d1.db.exec(`INSERT INTO documents (id, kind, folder, title, slug, body, created_at, updated_at, version) VALUES
      ('a', 'link', '', 'A', 'a', '', '${T}', '${T}', 1);
      INSERT INTO links (document_id, url) VALUES ('a', 'https://example.com/a');
      INSERT INTO highlights (id, document_id, text, created_at, updated_at) VALUES ('h', 'a', 'x', '${T}', '${T}');`);
  });

  it("shows the site nothing and keeps the app's reads working", async () => {
    expect(await json(await call("/v1/site/links"))).toEqual({ items: [], next_cursor: null });
    expect(await json(await call("/v1/site/highlights"))).toEqual({ items: [], next_cursor: null });
    const links = await json<Page<{ id: string; published: boolean }>>(await call("/v1/links", "owner-token"));
    expect(links.items).toMatchObject([{ id: "a", published: false, public_caption: null }]);
    expect((await call("/v1/links/a", "owner-token")).status).toBe(200);
    expect((await json<Page>(await call("/v1/highlights", "owner-token"))).items).toHaveLength(1);
    expect((await call("/v1/highlights/h", "owner-token", "PATCH", { note: "n" })).status).toBe(200);
  });
});

describe("shelf notes and public_caption", () => {
  beforeEach(() => {
    d1.db.exec(`INSERT INTO shelf_items (id, type, title, note, date_added, published, created_at, updated_at) VALUES
      (1, 'book', 'Out', 'MY PRIVATE SHELF NOTE', '${T}', 1, '${T}', '${T}')`);
  });

  it("never sends note to the website's token; the owner still gets it", async () => {
    const site = await json<Array<{ note: string | null; public_caption: string | null }>>(await call("/v1/shelf"));
    expect(site).toHaveLength(1);
    expect(site[0].note).toBeNull();
    const owner = await json<Array<{ note: string | null }>>(await call("/v1/shelf", "owner-token"));
    expect(owner[0].note).toBe("MY PRIVATE SHELF NOTE");
  });

  it("writes public_caption with PATCH, keeps it on a PUT without it, and clears it with null", async () => {
    expect((await call("/v1/shelf/1", "owner-token", "PATCH", { public_caption: "  A line for the site " })).status).toBe(200);
    expect((await json<Array<{ public_caption: string }>>(await call("/v1/shelf")))[0].public_caption).toBe("A line for the site");
    expect((await call("/v1/shelf/1", "owner-token", "PUT", { type: "book", title: "Out" })).status).toBe(200);
    expect((await json<Array<{ public_caption: string }>>(await call("/v1/shelf")))[0].public_caption).toBe("A line for the site");
    expect((await call("/v1/shelf/1", "owner-token", "PATCH", { public_caption: null })).status).toBe(200);
    expect((await json<Array<{ public_caption: string | null }>>(await call("/v1/shelf")))[0].public_caption).toBeNull();
  });

  it("takes public_caption on POST", async () => {
    const res = await call("/v1/shelf", "owner-token", "POST", { type: "book", title: "New", public_caption: "Hello", published: false });
    expect(res.status).toBe(201);
    const rows = await json<Array<{ title: string; public_caption: string }>>(await call("/v1/shelf?include_unpublished=1", "owner-token"));
    expect(rows.find((r) => r.title === "New")?.public_caption).toBe("Hello");
  });
});
