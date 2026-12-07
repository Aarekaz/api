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

describe("GET /v1/site/watch", () => {
  beforeEach(() => {
    d1.db.exec(`
      INSERT INTO shelf_items (id, type, title, note, public_caption, date_added, published, status, rating, rating_scale, created_at, updated_at) VALUES
        (10, 'show', 'Public Show', 'MY PRIVATE SHOW NOTE', 'Watch it', '${T}', 1, 'watching', 4, 5, '${T}', '${T}'),
        (11, 'show', 'Hidden Show', NULL, NULL, '${T}', 0, 'watching', NULL, NULL, '${T}', '${T}'),
        (12, 'movie', 'Public Film', 'FILM NOTE', NULL, '${T}', 1, 'watched', NULL, NULL, '${T}', '${T}'),
        (13, 'anime', 'Some Anime', NULL, NULL, '${T}', 1, 'watching', NULL, NULL, '${T}', '${T}');
      INSERT INTO media_links (item_id, media_type, tmdb_id, created_at) VALUES (10, 'tv', 500, '${T}'), (11, 'tv', 501, '${T}');
      INSERT INTO media_titles (media_type, tmdb_id, title, year, runtime, genres_json, overview, poster_path, seasons_json, refreshed_at) VALUES
        ('tv', 500, 'Public Show', '2024', 45, '["Drama"]', 'An overview', '/p.jpg', '[{"season_number":1,"episode_count":2}]', '${T}');
      INSERT INTO media_episodes (tmdb_id, season, episode, name, still_path, refreshed_at) VALUES
        (500, 1, 1, 'Pilot', '/s1.jpg', '${T}'), (500, 1, 2, 'Second', NULL, '${T}');
      INSERT INTO media_watches (item_id, season, episode, watched_at, run, rating, skipped, source, note, created_at) VALUES
        (10, 1, 1, '2026-11-02T23:41:07.000Z', 0, 5, 0, 'tvtime', 'EPISODE NOTE', '${T}'),
        (10, 1, 2, '2026-11-03T21:00:00.000Z', 0, NULL, 1, 'app', NULL, '${T}'),
        (11, 1, 1, '2026-11-04T21:00:00.000Z', 0, NULL, 0, 'app', 'HIDDEN NOTE', '${T}'),
        (12, NULL, NULL, '2026-10-01T20:00:00.000Z', 0, 4, 0, 'app', 'FILM VIEWING NOTE', '${T}');
    `);
  });

  it("lists only published films and shows, with no note, rating per viewing, source or time", async () => {
    const res = await call("/v1/site/watch/library");
    expect(res.status).toBe(200);
    const body = await json<{ items: Array<Record<string, unknown>> }>(res);
    expect(body.items.map((i) => i.title)).toEqual(["Public Show", "Public Film"]);
    const show = body.items[0];
    expect(Object.keys(show).sort()).toEqual(["backdrop_url", "first_watched_on", "genres", "id", "last_watched_on", "next_air",
      "overview", "poster_url", "progress", "public_caption", "rating", "release_date", "runtime", "seasons", "status", "title",
      "type", "views", "year"]);
    expect(show).toMatchObject({ public_caption: "Watch it", genres: ["Drama"], first_watched_on: "2026-11-02", last_watched_on: "2026-11-02",
      progress: { watched: 1, total: 2, season: 1, episode: 2 } });
    const text = JSON.stringify(body);
    for (const secret of ["NOTE", "Hidden Show", "Some Anime", "tvtime", "T23:41", "skipped"]) expect(text).not.toContain(secret);
  });

  it("opens a published title with its episodes and the days it was watched", async () => {
    const res = await call("/v1/site/watch/titles/10");
    expect(res.status).toBe(200);
    const body = await json<Record<string, unknown>>(res);
    expect(body.episodes).toEqual([
      { season: 1, episode: 1, name: "Pilot", air_date: null, runtime: null, still_url: expect.stringContaining("/s1.jpg"), overview: null },
      { season: 1, episode: 2, name: "Second", air_date: null, runtime: null, still_url: null, overview: null },
    ]);
    expect(body.watched).toEqual([{ season: 1, episode: 1, run: 0, on: "2026-11-02" }]);
    expect(JSON.stringify(body)).not.toContain("NOTE");
    const film = await json<Record<string, unknown>>(await call("/v1/site/watch/titles/12"));
    expect(film).toMatchObject({ views: 1, watched: [{ season: null, episode: null, run: 0, on: "2026-10-01" }], episodes: [] });
    expect(JSON.stringify(film)).not.toContain("NOTE");
  });

  it("answers 404 for an unpublished title or an anime, refuses a bad id, and never writes or calls TMDB", async () => {
    for (const id of [11, 13, 999]) expect((await call(`/v1/site/watch/titles/${id}`)).status, String(id)).toBe(404);
    // Not a site path at all for the site's token; the route itself answers the owner's 400.
    expect((await call("/v1/site/watch/titles/abc")).status).toBe(403);
    const bad = await call("/v1/site/watch/titles/abc", "owner-token");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Invalid id" });
    expect(d1.queries.some((q) => /^\s*(insert|update|delete)/i.test(q))).toBe(false);
  });

  it("are the website's reads; the app's /v1/watch stays closed to its token", async () => {
    expect(isSiteRead("GET", "/v1/site/watch/library")).toBe(true);
    expect(isSiteRead("GET", "/v1/site/watch/titles/10")).toBe(true);
    expect(isSiteRead("GET", "/v1/site/watch/titles/x")).toBe(false);
    expect(isSiteRead("GET", "/v1/watch/library")).toBe(false);
    expect(isSiteRead("GET", "/v1/watch/titles/10")).toBe(false);
  });
});

describe("GET /v1/site/diary", () => {
  beforeEach(() => {
    d1.db.exec(`
      INSERT INTO shelf_items (id, type, title, author, note, date_added, published, status, rating, rating_scale, created_at, updated_at) VALUES
        (20, 'book', 'Public Book', 'An Author', 'BOOK NOTE', '${T}', 1, 'completed', 4, 5, '${T}', '${T}'),
        (21, 'movie', 'Hidden Film', NULL, NULL, '${T}', 0, 'watched', NULL, NULL, '${T}', '${T}'),
        (22, 'quote', 'A Quote', NULL, NULL, '${T}', 1, NULL, NULL, NULL, '${T}', '${T}');
      INSERT INTO shelf_log (id, item_id, kind, logged_at, progress_current, progress_total, progress_unit, rating, note, rewatch, created_at) VALUES
        (1, 20, 'started', '2026-11-01T08:15:00.000Z', NULL, NULL, NULL, NULL, 'START NOTE', 0, '${T}'),
        (2, 20, 'progress', '2026-11-03', 120, 300, 'pages', NULL, NULL, 0, '${T}'),
        (3, 20, 'note', '2026-11-04', NULL, NULL, NULL, NULL, 'ONLY A NOTE', 0, '${T}'),
        (4, 20, 'finished', '2026-11-05T22:30:00.000Z', NULL, NULL, NULL, 4, 'FINISH NOTE', 0, '${T}'),
        (5, 21, 'finished', '2026-11-06', NULL, NULL, NULL, 5, NULL, 0, '${T}'),
        (6, 22, 'started', '2026-11-07', NULL, NULL, NULL, NULL, NULL, 0, '${T}');
    `);
  });

  it("lists published items' entries as days, newest first, with no note or time", async () => {
    const res = await call("/v1/site/diary");
    expect(res.status).toBe(200);
    const body = await json<Page>(res);
    expect(body.items.map((i) => i.id)).toEqual([4, 2, 1]);
    expect(body.items[0]).toEqual({ id: 4, item_id: 20, type: "book", title: "Public Book", author: "An Author", image_url: null,
      kind: "finished", on: "2026-11-05", rating: 4, rating_scale: 5, rewatch: false, season: null, episode: null, progress: null });
    expect(body.items[1].progress).toEqual({ current: 120, total: 300, unit: "pages" });
    const text = JSON.stringify(body);
    for (const secret of ["NOTE", "Hidden Film", "A Quote", "T08:15", "T22:30"]) expect(text).not.toContain(secret);
  });

  it("pages by cursor, filters by type and item, and refuses bad input", async () => {
    const first = await json<Page>(await call("/v1/site/diary?limit=2"));
    expect(first.items.map((i) => i.id)).toEqual([4, 2]);
    const second = await json<Page>(await call(`/v1/site/diary?limit=2&cursor=${first.next_cursor}`));
    expect(second).toMatchObject({ items: [{ id: 1 }], next_cursor: null });
    expect((await json<Page>(await call("/v1/site/diary?type=movie"))).items).toEqual([]);
    expect((await json<Page>(await call("/v1/site/diary?item_id=20&type=book"))).items).toHaveLength(3);
    expect((await call("/v1/site/diary?item_id=x")).status).toBe(400);
    expect((await call("/v1/site/diary?cursor=nope")).status).toBe(400);
    expect(isSiteRead("GET", "/v1/site/diary")).toBe(true);
    expect(d1.queries.some((q) => /^\s*(insert|update|delete)/i.test(q))).toBe(false);
  });
});
