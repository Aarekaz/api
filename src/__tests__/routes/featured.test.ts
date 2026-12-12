import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { allMigrations, testD1, type TestD1 } from "../helpers/d1";
import { requireAuth } from "../../middleware/auth";
import linksRoute from "../../routes/links";
import highlightsRoute from "../../routes/highlights";
import featuredRoute, { compound, MAX_COMPOUND_TERMS } from "../../routes/featured";
import siteReadingRoute from "../../routes/site-reading";

// Featured: one list of what's on anuragd.me (owner only), when each thing went
// up, and what a featured article shares. Nothing here makes anything public by itself.
let d1: TestD1;
let env: Env;

const app = new Hono<{ Bindings: Env }>();
app.use("/v1/*", requireAuth);
app.route("/v1/links", linksRoute);
app.route("/v1/highlights", highlightsRoute);
app.route("/v1/featured", featuredRoute);
app.route("/v1/site", siteReadingRoute);

const call = (path: string, method = "GET", body?: unknown, token = "owner-token") =>
  app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, env);
const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;

type Item = { kind: string; id: string; type: string; title: string; subtitle: string | null; featured_at: string | null; added_at: string | null };
type List = { items: Item[]; counts: Record<string, number> };

const T = "2026-12-01T00:00:00.000Z";
function seed(db: TestD1["db"]) {
  db.exec(`
    INSERT INTO documents (id, kind, folder, title, slug, body, created_at, updated_at, version) VALUES
      ('a', 'link', '', 'Article A', 'a', 'BODY', '2026-11-01T00:00:00.000Z', '${T}', 1),
      ('b', 'link', '', 'Article B', 'b', 'BODY', '2026-11-02T00:00:00.000Z', '${T}', 1);
    INSERT INTO links (document_id, url, site) VALUES ('a', 'https://a.example/x', 'a.example'), ('b', 'https://b.example/y', 'b.example');
    INSERT INTO highlights (id, document_id, text, note, created_at, updated_at, kind) VALUES
      ('h1', 'a', 'A passage', 'my note', '2026-11-03T00:00:00.000Z', '${T}', 'highlight');
    INSERT INTO shelf_items (id, type, title, author, published, created_at) VALUES
      (1, 'book', 'Old Public Book', 'Someone', 1, '2020-01-01T00:00:00.000Z'),
      (2, 'book', 'Private Book', 'Someone', 0, '2020-01-02T00:00:00.000Z');
    INSERT INTO photos (id, title, url, location, published, created_at) VALUES (5, 'Dusk', 'https://img/1.jpg', 'Patan', 0, '2021-01-01T00:00:00.000Z');
    INSERT INTO posts (slug, title, summary, published_at) VALUES ('essay', 'An Essay', 'About things', '2019-05-05T00:00:00.000Z'), ('draft', 'A Draft', NULL, NULL);
  `);
}

beforeEach(() => {
  d1 = testD1({ migrations: "all" });
  env = { DB: d1.DB, API_TOKEN: "owner-token", SITE_TOKEN: "site-token" } as Env;
  seed(d1.db);
});
afterEach(() => d1.db.close());

describe("GET /v1/featured", () => {
  it("shows only explicitly published book passages on both surfaces, tied to the public shelf ID", async () => {
    d1.db.exec(`
      INSERT INTO books (id, title, format, file_key, file_size, sha256, shelf_item_id, added_at, updated_at)
        VALUES ('private-id', 'Private title', 'epub', 'books/secret', 10, 'hash', 2, '${T}', '${T}');
      INSERT INTO highlights (id, document_id, text, note, prefix, locator, created_at, updated_at) VALUES
        ('b1','book:private-id','  First  ','note','before','{}','${T}','${T}'),
        ('b2','book:private-id','Second',NULL,NULL,NULL,'${T}','${T}'),
        ('b3','book:private-id','Private passage',NULL,NULL,NULL,'${T}','${T}');
    `);
    const publish = (id: string, published: boolean) => call("/v1/highlights/" + id, "PATCH", { published });
    const read = (params = "") => call("/v1/site/book-highlights" + params, "GET", undefined, "site-token");
    const featured = async () => (await json<List>(await call("/v1/featured?kind=passage"))).items;
    expect((await publish("b1", true)).status).toBe(400);
    d1.db.exec("UPDATE books SET shelf_item_id = 1");
    expect((await publish("b1", true)).status).toBe(200);
    expect((await publish("b2", true)).status).toBe(200);
    expect(await json(await read())).toEqual({ items: [
      { id: "b2", shelf_item_id: 1, text: "Second", created_at: T },
      { id: "b1", shelf_item_id: 1, text: "First", created_at: T },
    ], next_cursor: null });
    const first = await json<{ next_cursor: string }>(await read("?limit=1"));
    expect((await json(await read("?cursor=" + first.next_cursor))).items).toEqual([
      { id: "b1", shelf_item_id: 1, text: "First", created_at: T },
    ]);
    expect((await read("?cursor=bad")).status).toBe(400);
    expect((await featured()).map(i => i.subtitle)).toEqual(["Old Public Book", "Old Public Book"]);
    expect((await json(await call("/v1/site/highlights"))).items).toEqual([]);
    expect((await call("/v1/highlights/b3", "PATCH", { published: true }, "site-token")).status).toBe(403);
    await publish("b1", false);
    expect((await featured()).map(i => i.id)).toEqual(["b2"]);
    for (const [hide, restore] of [
      ["UPDATE shelf_items SET published = 0 WHERE id = 1", "UPDATE shelf_items SET published = 1 WHERE id = 1"],
      ["UPDATE books SET deleted_at = 'now'", "UPDATE books SET deleted_at = NULL"],
      ["UPDATE books SET shelf_item_id = NULL", "UPDATE books SET shelf_item_id = 1"],
      ["UPDATE highlights SET kind = 'note' WHERE id = 'b2'", "UPDATE highlights SET kind = 'highlight' WHERE id = 'b2'"],
      ["UPDATE highlights SET deleted_at = 'now' WHERE id = 'b2'", "UPDATE highlights SET deleted_at = NULL WHERE id = 'b2'"],
    ]) {
      d1.db.exec(hide);
      expect((await json(await read())).items).toEqual([]);
      expect(await featured()).toEqual([]);
      d1.db.exec(restore);
    }
    await call("/v1/highlights/b2", "PATCH", { kind: "bookmark" });
    await call("/v1/highlights/b2", "PATCH", { kind: "highlight" });
    expect((await json(await read())).items).toEqual([]);
  });

  it("lists only public things, newest featured first, and counts them", async () => {
    // Inserted already public: the book and the post (no featured row: public before it was kept).
    let list = await json<List>(await call("/v1/featured"));
    expect(list.items.map((i) => `${i.kind}:${i.id}`)).toEqual(["shelf:1", "post:essay"]);
    expect(list.items[0]).toMatchObject({ type: "book", title: "Old Public Book", subtitle: "Someone" });
    expect(list.items.find((i) => i.kind === "post")?.featured_at).toBe("2019-05-05T00:00:00.000Z");

    // Featuring stamps featured_at, which sorts above older public things.
    expect((await call("/v1/links/a", "PATCH", { published: true })).status).toBe(200);
    d1.db.exec("UPDATE photos SET published = 1 WHERE id = 5");
    list = await json<List>(await call("/v1/featured"));
    expect(list.items.slice(0, 2).map((i) => i.kind).sort()).toEqual(["link", "photo"]);
    expect(list.items.find((i) => i.kind === "link")).toMatchObject({ id: "a", title: "Article A", subtitle: "a.example" });
    expect(list.items.find((i) => i.kind === "link")?.featured_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(list.counts).toEqual({ link: 1, passage: 0, shelf: 1, photo: 1, project: 0, post: 1 });
    const text = JSON.stringify(list);
    for (const secret of ["Private Book", "Article B", "A Draft", "BODY", "my note"]) expect(text).not.toContain(secret);
  });

  it("lists a passage only while its article is featured too", async () => {
    d1.db.exec("UPDATE highlights SET published = 1 WHERE id = 'h1'");
    expect((await json<List>(await call("/v1/featured?kind=passage"))).items).toEqual([]);
    d1.db.exec("UPDATE links SET published = 1 WHERE document_id = 'a'");
    const list = await json<List>(await call("/v1/featured?kind=passage"));
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ kind: "passage", id: "h1", title: "A passage", subtitle: "Article A" });
    expect(list.counts).toEqual({ passage: 1 });
  });

  it("forgets when a thing went up once it comes down", async () => {
    d1.db.exec("UPDATE photos SET published = 1 WHERE id = 5");
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM featured WHERE kind = 'photo' AND ref = '5'").get()).toEqual({ n: 1 });
    d1.db.exec("UPDATE photos SET published = 0 WHERE id = 5");
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM featured").get()).toEqual({ n: 1 }); // the book, added public
    d1.db.exec("DELETE FROM shelf_items WHERE id = 1");
    expect(d1.db.prepare("SELECT COUNT(*) AS n FROM featured").get()).toEqual({ n: 0 });
  });

  it("refuses the website's token and a kind it doesn't know", async () => {
    expect((await call("/v1/featured", "GET", undefined, "site-token")).status).toBe(403);
    expect((await call("/v1/featured?kind=journal")).status).toBe(400);
  });
});

describe("a featured article's switches", () => {
  it("stores share_notes and share_new_highlights, off by default", async () => {
    const before = await json(await call("/v1/links/a"));
    expect(before).toMatchObject({ published: false, share_notes: false, share_new_highlights: false });
    const after = await json(await call("/v1/links/a", "PATCH", { published: true, share_notes: true, share_new_highlights: true }));
    expect(after).toMatchObject({ published: true, share_notes: true, share_new_highlights: true });
  });

  it("puts a new passage up with its article only when asked to", async () => {
    await call("/v1/links/a", "PATCH", { published: true });
    const quiet = await json<{ published: boolean }>(await call("/v1/highlights", "POST", { document_id: "a", text: "Second passage" }));
    expect(quiet.published).toBe(false);

    await call("/v1/links/a", "PATCH", { share_new_highlights: true });
    const follows = await json<{ id: string; published: boolean }>(await call("/v1/highlights", "POST", { document_id: "a", text: "Third passage" }));
    expect(follows.published).toBe(true);
    const site = await json<{ items: { id: string }[] }>(await call("/v1/site/highlights", "GET", undefined, "site-token"));
    expect(site.items.map((h) => h.id)).toEqual([follows.id]);

    // Never a bookmark or a note-only mark, and never on an article that isn't featured.
    const mark = await json<{ published: boolean }>(await call("/v1/highlights", "POST", { document_id: "a", kind: "bookmark", text: "" }));
    expect(mark.published).toBe(false);
    await call("/v1/links/b", "PATCH", { share_new_highlights: true });
    const unfeatured = await json<{ published: boolean }>(await call("/v1/highlights", "POST", { document_id: "b", text: "On B" }));
    expect(unfeatured.published).toBe(false);

    // An import keeps its own date and never follows: the switch is for passages marked from now on.
    const imported = await json<{ published: boolean }>(await call("/v1/highlights", "POST",
      { document_id: "a", text: "From Readwise", created_at: "2025-06-01T00:00:00.000Z" }));
    expect(imported.published).toBe(false);
  });

  it("lists only highlighted passages, as the site shows them", async () => {
    await call("/v1/links/a", "PATCH", { published: true });
    const mark = await json<{ id: string }>(await call("/v1/highlights", "POST", { document_id: "a", text: "Kept passage" }));
    await call(`/v1/highlights/${mark.id}`, "PATCH", { published: true });
    // A passage turned into a note after it went up: the site hides it, so the list does too.
    d1.db.prepare("UPDATE highlights SET kind = 'note' WHERE id = ?").run(mark.id);
    const list = await json<{ items: { kind: string; id: string }[] }>(await call("/v1/featured?kind=passage"));
    expect(list.items.map((i) => i.id)).not.toContain(mark.id);
  });

  it("never sends notes to the website, shared or not (its contract has no note yet)", async () => {
    d1.db.exec(`UPDATE highlights SET published = 1 WHERE id = 'h1';
      INSERT INTO link_reading (document_id, note) VALUES ('a', 'ARTICLE NOTE');`);
    await call("/v1/links/a", "PATCH", { published: true, share_notes: true });
    const text = JSON.stringify([
      await json(await call("/v1/site/links", "GET", undefined, "site-token")),
      await json(await call("/v1/site/highlights", "GET", undefined, "site-token")),
    ]);
    expect(text).toContain("A passage");
    expect(text).not.toContain("my note");
    expect(text).not.toContain("ARTICLE NOTE");
  });

  it("lists featured links with state=featured", async () => {
    await call("/v1/links/b", "PATCH", { published: true });
    const page = await json<{ items: { id: string }[] }>(await call("/v1/links?state=featured"));
    expect(page.items.map((l) => l.id)).toEqual(["b"]);
  });
});

describe("before 0066 is applied", () => {
  it("still reads and updates links, without the switches", async () => {
    d1.db.close();
    d1 = testD1({ migrations: allMigrations().filter((m) => !m.startsWith("0066")) });
    env = { DB: d1.DB, API_TOKEN: "owner-token", SITE_TOKEN: "site-token" } as Env;
    seed(d1.db);
    const link = await json(await call("/v1/links/a"));
    expect(link).toMatchObject({ id: "a", published: false, share_notes: false, share_new_highlights: false });
    expect((await call("/v1/links/a", "PATCH", { published: true })).status).toBe(200);
    const h = await json<{ published: boolean }>(await call("/v1/highlights", "POST", { document_id: "a", text: "New" }));
    expect(h.published).toBe(false);
  });
});

describe("compound", () => {
  // D1 refuses a compound SELECT with more terms than SQLite's local default allows,
  // so six kinds in one UNION failed live while passing here.
  const terms = (sql: string) => {
    let depth = 0;
    const counts: number[] = [1];
    for (const token of sql.match(/\(|\)|UNION ALL/g) ?? []) {
      if (token === "(") { depth++; counts[depth] = 1; }
      else if (token === ")") { depth--; }
      else counts[depth]++;
    }
    return counts;
  };

  it("never puts more terms in one compound than D1 takes", () => {
    for (let n = 1; n <= 12; n++) {
      const parts = Array.from({ length: n }, (_, i) => `SELECT ${i}`);
      const sql = compound(parts);
      expect(Math.max(...terms(sql))).toBeLessThanOrEqual(MAX_COMPOUND_TERMS);
      expect(sql.match(/SELECT \d+/g)).toHaveLength(n);
    }
  });
});
