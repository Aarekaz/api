import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { clampLimit } from "../utils/query";
import { encodeCursor } from "../lib/http";
import { apiTags, authSecurity, cursorQuery, okResponses, openApiRegistry } from "../schemas/openapi";
import { siteLibrary, siteTitle } from "../services/watch";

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

// Films and shows: published ones only, fixed fields, viewings as days (services/watch.ts).
app.get("/watch/library", async (c) => c.json({ items: await siteLibrary(c.env) }));

app.get("/watch/titles/:id", async (c) => {
  const raw = c.req.param("id");
  const id = /^\d{1,12}$/.test(raw) ? Number(raw) : 0;
  if (!id) return c.json({ error: "Invalid id" }, 400);
  const title = await siteTitle(c.env, id);
  return title ? c.json(title) : c.json({ error: "Title not found" }, 404);
});

// MARK: OpenAPI

const TAG = "Site reading";
apiTags.push({
  name: TAG,
  description: `What anuragd.me shows of the owner's reading and watching: saved links the owner published, the passages in them \
the owner published one by one, and published films and shows (GET /v1/site/watch/...). Fixed fields only: never the article, a note, tags or reading progress. Both lists are \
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

export default app;
