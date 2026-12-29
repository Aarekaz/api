import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { clampLimit } from "../utils/query";
import { encodeCursor } from "../lib/http";
import { apiTags, authSecurity, cursorQuery, okResponses, openApiRegistry } from "../schemas/openapi";
import { siteLibrary, siteTitle } from "../services/watch";
import { publicBookPassages } from "../services/public-book-passages";

/**
 * What anuragd.me may read of the owner's reading: GET /v1/site/links and
 * GET /v1/site/highlights. Fixed SELECTs of whitelisted columns over public
 * rows only, whoever asks. No token decides what a row shows, so the article,
 * the link's note, tags and progress, a highlight's note, and bookmarks and
 * note-only marks can never leave here.
 *
 * Website routes: errors keep the website's shape, { "error": "message" }.
 */
const app = new Hono<{ Bindings: Env }>();

// MARK: Reads

const LINKS = `SELECT d.id, d.title, l.url, l.site, l.excerpt, l.reading_minutes, l.read_at,
  json_extract(d.frontmatter_json, '$.starred_at') AS starred_at,
  json_extract(d.frontmatter_json, '$.image') AS image_url,
  json_extract(d.frontmatter_json, '$.icon') AS icon_url,
  l.public_caption, d.created_at
  FROM links l JOIN documents d ON d.id = l.document_id
  WHERE l.published = 1 AND d.deleted_at IS NULL AND d.kind = 'link'`;

const HIGHLIGHTS = `SELECT h.id, h.document_id, h.text, h.created_at
  FROM highlights h
  JOIN links l ON l.document_id = h.document_id
  JOIN documents d ON d.id = h.document_id
  WHERE h.published = 1 AND h.deleted_at IS NULL AND COALESCE(h.kind, 'highlight') = 'highlight' AND trim(h.text) <> ''
    AND l.published = 1 AND d.deleted_at IS NULL AND d.kind = 'link'`;

type LinkRow = {
  id: string; title: string; url: string; site: string | null; excerpt: string | null; reading_minutes: number | null;
  read_at: string | null; starred_at: string | null; image_url: string | null; icon_url: string | null;
  public_caption: string | null; created_at: string;
};
type HighlightRow = { id: string; document_id: string; text: string; created_at: string };

const text = (value: unknown) => (typeof value === "string" ? value : null);

/** A public link exactly as the site gets it: these fields and no others. */
export function siteLink(row: LinkRow) {
  return {
    id: row.id, title: row.title, url: row.url, site: row.site, excerpt: row.excerpt,
    reading_minutes: row.reading_minutes, read_at: row.read_at, starred_at: text(row.starred_at),
    image_url: text(row.image_url), icon_url: text(row.icon_url), visibility: "public" as const,
    public_caption: row.public_caption,
  };
}

/** A public highlight exactly as the site gets it. */
export function siteHighlight(row: HighlightRow) {
  return { id: row.id, kind: "link" as const, document_id: row.document_id, text: row.text.trim(), created_at: row.created_at };
}

/** The cursor's [created_at, id], or null for the first page; undefined when it is not one of ours. */
function cursorOf(raw: string | undefined): [string, string] | null | undefined {
  if (!raw) return null;
  try {
    const binary = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const values = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0))));
    return Array.isArray(values) && values.length === 2 && values.every((v) => typeof v === "string")
      ? (values as [string, string]) : undefined;
  } catch {
    return undefined;
  }
}

async function pageOf<T extends { id: string; created_at: string }>(
  env: Env, sql: string, alias: string, limit: number, after: [string, string] | null, binds: unknown[] = [],
) {
  const where = after ? ` AND (${alias}.created_at < ? OR (${alias}.created_at = ? AND ${alias}.id < ?))` : "";
  const { results } = await env.DB.prepare(`${sql}${where} ORDER BY ${alias}.created_at DESC, ${alias}.id DESC LIMIT ?`)
    .bind(...binds, ...(after ? [after[0], after[0], after[1]] : []), limit + 1).all<T>();
  const rows = results ?? [];
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, next_cursor: rows.length > limit && last ? encodeCursor([last.created_at, last.id]) : null };
}

// Before 0065 there is no published column: nothing is public yet.
const beforeSiteReading = (error: unknown) => error instanceof Error && /no such column: (l|h)\.(published|public_caption)/i.test(error.message);

app.get("/links", async (c) => {
  const after = cursorOf(c.req.query("cursor"));
  if (after === undefined) return c.json({ error: "Invalid cursor" }, 400);
  const limit = clampLimit(c.req.query("limit"), 100, 500);
  try {
    const { items, next_cursor } = await pageOf<LinkRow>(c.env, LINKS, "d", limit, after);
    return c.json({ items: items.map(siteLink), next_cursor });
  } catch (error) {
    if (beforeSiteReading(error)) return c.json({ items: [], next_cursor: null });
    throw error;
  }
});

app.get("/highlights", async (c) => {
  const after = cursorOf(c.req.query("cursor"));
  if (after === undefined) return c.json({ error: "Invalid cursor" }, 400);
  const limit = clampLimit(c.req.query("limit"), 200, 1000);
  const documentId = c.req.query("document_id")?.trim();
  try {
    const { items, next_cursor } = await pageOf<HighlightRow>(
      c.env, documentId ? `${HIGHLIGHTS} AND h.document_id = ?` : HIGHLIGHTS, "h", limit, after, documentId ? [documentId] : [],
    );
    return c.json({ items: items.map(siteHighlight), next_cursor });
  } catch (error) {
    if (beforeSiteReading(error)) return c.json({ items: [], next_cursor: null });
    throw error;
  }
});

const siteBookHighlight = openApiRegistry.register("SiteBookHighlightResponse", z.object({
  id: z.string(),
  shelf_item_id: z.number().int(),
  text: z.string(),
  created_at: z.string(),
}));

app.get("/book-highlights", async (c) => {
  const after = cursorOf(c.req.query("cursor"));
  if (after === undefined) return c.json({ error: "Invalid cursor" }, 400);
  const limit = clampLimit(c.req.query("limit"), 200, 1000);
  const sql = `SELECT h.id, s.id AS shelf_item_id, trim(h.text) AS text, h.created_at ${publicBookPassages}`;
  try {
    return c.json(await pageOf<z.infer<typeof siteBookHighlight>>(c.env, sql, "h", limit, after));
  } catch (error) {
    if (beforeSiteReading(error)) return c.json({ items: [], next_cursor: null });
    throw error;
  }
});

// Films and shows: published ones only, fixed fields, viewings as days (services/watch.ts).
app.get("/watch/library", async (c) => c.json({ items: await siteLibrary(c.env) }));

app.get("/watch/titles/:id", async (c) => {
  const raw = c.req.param("id");
  const id = /^\d{1,12}$/.test(raw) ? Number(raw) : 0;
  if (!id) return c.json({ error: "Invalid id" }, 400);
  const title = await siteTitle(c.env, id);
  return title ? c.json(title) : c.json({ error: "Title not found" }, 404);
});

// The diary: starts, finishes and ratings of published books, films and shows, as days.
// Never a note (note-only entries are left out), never a time of day.
const DIARY = `SELECT l.id, l.item_id, s.type, s.title, s.author,
  COALESCE(s.cover_override_url, s.image_url) AS image_url, l.kind, substr(l.logged_at, 1, 10) AS on_day,
  l.rating, s.rating_scale, l.rewatch, l.season, l.episode, l.progress_current, l.progress_total, l.progress_unit
  FROM shelf_log l JOIN shelf_items s ON s.id = l.item_id
  WHERE s.published = 1 AND s.type IN ('book','manga','movie','show','anime') AND l.kind <> 'note'`;
const DIARY_TYPES = new Set(["book", "manga", "movie", "show", "anime"]);

type DiaryRow = {
  id: number; item_id: number; type: string; title: string | null; author: string | null; image_url: string | null;
  kind: string; on_day: string; rating: number | null; rating_scale: number | null; rewatch: number | null;
  season: number | null; episode: number | null; progress_current: number | null; progress_total: number | null;
  progress_unit: string | null;
};

/** A diary entry exactly as the site gets it. */
export function siteDiaryEntry(row: DiaryRow) {
  return {
    id: row.id, item_id: row.item_id, type: row.type, title: row.title, author: row.author, image_url: row.image_url,
    kind: row.kind, on: row.on_day, rating: row.rating, rating_scale: row.rating_scale, rewatch: Boolean(row.rewatch),
    season: row.season, episode: row.episode,
    progress: row.progress_current == null ? null
      : { current: row.progress_current, total: row.progress_total, unit: row.progress_unit },
  };
}

app.get("/diary", async (c) => {
  const after = cursorOf(c.req.query("cursor"));
  if (after === undefined || (after && !/^\d+$/.test(after[1]))) return c.json({ error: "Invalid cursor" }, 400);
  const limit = clampLimit(c.req.query("limit"), 100, 500);
  const clauses: string[] = [];
  const binds: unknown[] = [];
  const types = (c.req.query("type") ?? "").toLowerCase().split(",").map((t) => t.trim()).filter((t) => DIARY_TYPES.has(t));
  if (types.length) {
    clauses.push(`s.type IN (${types.map(() => "?").join(", ")})`);
    binds.push(...types);
  }
  const rawItem = c.req.query("item_id");
  if (rawItem !== undefined) {
    if (!/^\d{1,12}$/.test(rawItem)) return c.json({ error: "Invalid item_id" }, 400);
    clauses.push("l.item_id = ?");
    binds.push(Number(rawItem));
  }
  if (after) {
    clauses.push("(substr(l.logged_at, 1, 10) < ? OR (substr(l.logged_at, 1, 10) = ? AND l.id < ?))");
    binds.push(after[0], after[0], Number(after[1]));
  }
  const where = clauses.map((clause) => ` AND ${clause}`).join("");
  const { results } = await c.env.DB.prepare(
    `${DIARY}${where} ORDER BY substr(l.logged_at, 1, 10) DESC, l.id DESC LIMIT ?`,
  ).bind(...binds, limit + 1).all<DiaryRow>();
  const rows = results ?? [];
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return c.json({
    items: items.map(siteDiaryEntry),
    next_cursor: rows.length > limit && last ? encodeCursor([last.on_day, String(last.id)]) : null,
  });
});

// MARK: OpenAPI

const TAG = "Site reading";
apiTags.push({
  name: TAG,
  description: `What anuragd.me shows of the owner's reading and watching: saved links the owner published, the passages in them \
the owner published one by one, published films and shows (GET /v1/site/watch/...), and the diary of published items as days (GET /v1/site/diary, never a note). Fixed fields only: never the article, a note, tags or reading progress. Both lists are \
newest saved (or marked) first, paged by \`cursor\`. Read-only; the website's token may call them. Publishing happens \
in the apps (PATCH /v1/links/{id} and /v1/highlights/{id} with \`published\`), after a two-step confirm.`,
});

export const siteLinkSchema = openApiRegistry.register("SiteLinkResponse", z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  site: z.string().nullable(),
  excerpt: z.string().nullable(),
  reading_minutes: z.number().int().nullable(),
  read_at: z.string().nullable().openapi({ description: "When the owner finished it (ISO 8601)" }),
  starred_at: z.string().nullable(),
  image_url: z.string().nullable(),
  icon_url: z.string().nullable(),
  visibility: z.enum(["public"]).openapi({ description: "Always public: only published links are listed" }),
  public_caption: z.string().nullable().openapi({ description: "The owner's words for the site" }),
}));

export const siteHighlightSchema = openApiRegistry.register("SiteHighlightResponse", z.object({
  id: z.string(),
  kind: z.enum(["link"]).openapi({ description: "Always link: the passage is in a saved link" }),
  document_id: z.string().openapi({ description: "The link's id (SiteLinkResponse.id)" }),
  text: z.string(),
  created_at: z.string(),
}));

const pageQuery = (max: number, fallback: number) => z.object({
  limit: z.coerce.number().int().min(1).max(max).optional().openapi({ description: `Default ${fallback}` }),
  cursor: cursorQuery,
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/site/links",
  tags: [TAG],
  summary: "Links on anuragd.me, newest saved first",
  security: authSecurity,
  request: { query: pageQuery(500, 100) },
  responses: okResponses(z.object({ items: z.array(siteLinkSchema), next_cursor: z.string().nullable() })),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/site/highlights",
  tags: [TAG],
  summary: "Passages on anuragd.me (in published links), newest first",
  security: authSecurity,
  request: {
    query: pageQuery(1000, 200).extend({
      document_id: z.string().optional().openapi({ description: "Only this link's passages" }),
    }),
  },
  responses: okResponses(z.object({ items: z.array(siteHighlightSchema), next_cursor: z.string().nullable() })),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/site/book-highlights",
  tags: [TAG],
  summary: "Published passages from public shelf books, newest first",
  description: "Both the passage and its shelf book must be published. Never includes private files, reader IDs, locators, notes or surrounding text.",
  security: authSecurity,
  request: { query: pageQuery(1000, 200) },
  responses: okResponses(z.object({ items: z.array(siteBookHighlight), next_cursor: z.string().nullable() })),
});

const nullableString = z.string().nullable();
const watchSeasonSchema = z.object({ number: z.number().int(), episodes: z.number().int(), air_date: nullableString });

export const siteWatchItemSchema = openApiRegistry.register("SiteWatchItemResponse", z.object({
  id: z.number().int().openapi({ description: "The shelf item's id" }),
  type: z.enum(["movie", "show"]),
  title: z.string(),
  year: nullableString,
  status: nullableString.openapi({ description: "watched, watching, completed, want_to_watch, paused or dropped" }),
  rating: z.number().nullable().openapi({ description: "Out of 5" }),
  public_caption: nullableString.openapi({ description: "The owner's words for the site" }),
  poster_url: nullableString,
  backdrop_url: nullableString,
  runtime: z.number().int().nullable().openapi({ description: "Minutes: a film's length, a show's usual episode" }),
  genres: z.array(z.string()),
  overview: nullableString,
  release_date: nullableString,
  first_watched_on: nullableString.openapi({ description: "YYYY-MM-DD" }),
  last_watched_on: nullableString.openapi({ description: "YYYY-MM-DD" }),
  views: z.number().int().nullable().openapi({ description: "Films: times watched. Null for shows" }),
  seasons: z.array(watchSeasonSchema),
  progress: z.object({
    watched: z.number().int(),
    total: z.number().int().nullable(),
    aired: z.number().int().nullable(),
    season: z.number().int().nullable(),
    episode: z.number().int().nullable(),
  }).nullable().openapi({ description: "Shows: episodes watched of this run, and the furthest one. Null for films" }),
  next_air: z.object({ season: z.number().int(), episode: z.number().int(), air_date: nullableString }).nullable()
    .openapi({ description: "Shows: TMDB's next episode to air" }),
}));

export const siteWatchTitleSchema = openApiRegistry.register("SiteWatchTitleResponse", siteWatchItemSchema.extend({
  episodes: z.array(z.object({
    season: z.number().int(),
    episode: z.number().int(),
    name: nullableString,
    air_date: nullableString,
    runtime: z.number().int().nullable(),
    still_url: nullableString,
    overview: nullableString,
  })),
  watched: z.array(z.object({
    season: z.number().int().nullable(),
    episode: z.number().int().nullable(),
    run: z.number().int().openapi({ description: "0 the first time through, 1 a rewatch, …" }),
    on: nullableString.openapi({ description: "The day it was watched, YYYY-MM-DD (never a time)" }),
  })).openapi({ description: "Every viewing, oldest first: a film's each time, a show's per episode" }),
}));

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/site/watch/library",
  tags: [TAG],
  summary: "Films and shows on anuragd.me",
  security: authSecurity,
  responses: okResponses(z.object({ items: z.array(siteWatchItemSchema) })),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/site/watch/titles/{id}",
  tags: [TAG],
  summary: "One film or show on anuragd.me: details, episodes and the days it was watched",
  security: authSecurity,
  request: { params: z.object({ id: z.string() }) },
  responses: okResponses(siteWatchTitleSchema),
});

export const siteDiaryEntrySchema = openApiRegistry.register("SiteDiaryEntryResponse", z.object({
  id: z.number().int(),
  item_id: z.number().int().openapi({ description: "The shelf item's id" }),
  type: z.enum(["book", "manga", "movie", "show", "anime"]),
  title: nullableString,
  author: nullableString,
  image_url: nullableString,
  kind: z.string().openapi({ description: "started, progress, finished, paused, dropped, want or rated" }),
  on: z.string().openapi({ description: "The day, YYYY-MM-DD (never a time)" }),
  rating: z.number().nullable(),
  rating_scale: z.number().nullable(),
  rewatch: z.boolean(),
  season: z.number().int().nullable(),
  episode: z.number().int().nullable(),
  progress: z.object({ current: z.number(), total: z.number().nullable(), unit: nullableString }).nullable(),
}));

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/site/diary",
  tags: [TAG],
  summary: "The diary on anuragd.me: published books, films and shows, newest day first",
  security: authSecurity,
  request: {
    query: pageQuery(500, 100).extend({
      type: z.string().optional().openapi({ description: "Comma list of book, manga, movie, show, anime" }),
      item_id: z.string().optional().openapi({ description: "Only this item's entries" }),
    }),
  },
  responses: okResponses(z.object({ items: z.array(siteDiaryEntrySchema), next_cursor: z.string().nullable() })),
});

export default app;
