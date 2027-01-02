import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { body, cursorFrom, appErrors, fail as failWithStatus, later, limitFrom, list, objectBody, page } from "../lib/http";
import { retryD1Read } from "../lib/d1-retry";
import { parseJson } from "../utils/json";
import {
  authSecurity,
  cursorQuery,
  pageFields,
  openApiJsonRequestBody,
  apiTags,
  openApiRegistry,
  structuredCreatedResponses,
  structuredOkResponses,
} from "../schemas/openapi";
import { linkReadingSchema, linkSchema } from "../schemas/documents";
import {
  fetchArticle, findLinkByUrl, getLink, linkTags, listLinks, markRead, presentLink, readingOf, readingStats, saveLink, saveProgress, setLinkNote, setLinkPublic, updateLink,
  type LinkListState,
} from "../services/links";
import { listHighlights, presentHighlight } from "../services/highlights";
import { isScopedClientToken } from "../middleware/auth";
import { DAY, dateOnly, isDay } from "../utils/date";
import { MAX_LINK_FILE, linkFileKey, moveLinkToBooks, saveLinkFile } from "../services/links/files";
import { EXT_TO_MIME, readerMediaKey } from "../services/links/media";
import { presentBook, privateBucket } from "../services/books";

// /v1/links: read later. Every link lands in the Inbox; archiving it (when
// you've finished) moves it to the Archive. Progress and a note per article
// sync between devices. Deleting a link is DELETE /v1/documents/:id (soft, with
// restore). Every field added since v1 is additive, so older clients keep working.

const app = appErrors(new Hono<{ Bindings: Env }>(), "Links request");

const STATES = ["unread", "read", "starred", "all", "inbox", "archived", "featured"] as const;
const Tag = z.string().trim().max(40).transform((t) => t.replace(/^#+/, "").toLowerCase());

const UpdateLink = z.object({
  starred: z.boolean().optional().openapi({ description: "Star or unstar it" }),
  tags: z.array(Tag).max(30).optional().openapi({
    description: "Replaces the whole list. Lowercase words, no #. Reuse ones from GET /v1/links/tags",
  }),
  title: z.string().trim().min(1).max(300).optional().openapi({ description: "A better title than the page gave" }),
  state: z.enum(["inbox", "archived"]).optional().openapi({
    description: "archived when finished, inbox to bring it back (the same as POST …/archive and …/unarchive)",
  }),
  note: z.string().max(20_000).nullable().optional().openapi({ description: "Your note on the article; null clears it. Private: never on anuragd.me" }),
  published: z.boolean().optional().openapi({
    description: "true puts the link on anuragd.me (its title, site, excerpt, dates, images and public_caption; never the article, note or tags). "
      + "Only the owner sends true, after a two-step confirm. Agents never do",
  }),
  public_caption: z.string().trim().max(1000).nullable().optional().openapi({
    description: "The owner's words for the site, shown with a published link; null clears it. Two-step confirm, like published",
  }),
  share_notes: z.boolean().optional().openapi({
    description: "true lets anuragd.me show the owner's note on a published link and the notes on its published passages. Owner only, in the same two-step confirm",
  }),
  share_new_highlights: z.boolean().optional().openapi({
    description: "true publishes passages added later to this published link without asking again. Owner only, in the same two-step confirm",
  }),
});

const Progress = z.object({
  progress: z.number().min(0).max(1).openapi({ description: "How far through, 0 to 1" }),
  anchor: z.string().max(500).nullish().openapi({ description: "Where in the text, as the app marks it" }),
  /** When you were there (the device's clock), for last-write-wins. Defaults to now. */
  updated_at: z.string().datetime({ offset: true }).optional().openapi({
    description: "When you were there (the device's clock), for last write wins. Defaults to now",
  }),
  device: z.string().trim().max(60).nullish().openapi({ description: "The device's name" }),
  /** The device's local date, so time read lands on the day you read it. */
  day: z.string().regex(DAY).nullish().openapi({ description: "The device's local date (YYYY-MM-DD)" }),
  seconds: z.number().min(0).max(86_400).nullish().openapi({
    description: "Active reading seconds since this device's last report. Credited to time read (at most the time since the previous progress plus 30 s, and 10 minutes a report), even when progress didn't move.",
  }),
  words: z.number().int().min(0).max(5_000_000).nullish().openapi({
    description: "Words in the text the app rendered; raises the link's reading_minutes (230 words a minute) when it says more.",
  }),
  report_id: z.string().uuid().nullish().openapi({
    description: "The app's id for this report, so a retried request counts its seconds once.",
  }),
});

const ReadingStats = z.object({
  days: z.array(z.object({ day: z.string(), minutes: z.number(), articles: z.number() })),
  finished_by_month: z.array(z.object({ month: z.string(), count: z.number() })),
  top_sites: z.array(z.object({ site: z.string(), count: z.number() })),
  totals: z.object({ saved: z.number(), finished: z.number(), reading: z.number(), highlights: z.number() }),
  day: z.string().optional().openapi({ description: "The day asked for with ?day=, when given" }),
  articles: z.array(z.object({
    id: z.string(), title: z.string().nullable(), minutes: z.number(),
  })).optional().openapi({ description: "With ?day=: minutes per article read that day, in the order last read (the current one last)" }),
});

const SaveLink = z.object({
  url: z.string().min(1).max(4000).openapi({ description: "The page to save. Saving one already saved returns it (and undeletes it)" }),
  found_via_url: z.string().max(2000).optional().openapi({ description: "Optional referrer URL where this link was discovered" }),
});

/** One error shape, { error: { code, message } } (lib/http.ts). */


// OpenAPI registrations
const TAG = "Reading";
apiTags.push({
  name: TAG,
  description: `Read later (saved links, each kept as a Markdown article) and highlights (passages marked while reading, with notes). \
Private by default. A link the owner publishes (\`published: true\`, PATCH /v1/links/{id}) and the highlights in it the owner publishes one by one (PATCH /v1/highlights/{id}) are read by anuragd.me through GET /v1/site/links and /v1/site/highlights, which send only a fixed set of fields. Agents never publish.

**Saving a link.** POST /v1/links { url }. There is one link per URL: saving it again returns the one already saved \
(and brings it back if it was deleted), so you don't need to look it up first. The article is read after the reply: \
\`fetched_at\` is null until then; GET /v1/links/{id} has the \`body\` once it is in. \
For new articles and X posts the server checks the saved copy and retries in the background. \
\`Reader recovery pending\` is temporary. \`This copy may be incomplete\` means the automatic checks could not verify the full text. \
Keep displaying any existing body. A device can send a rendered article to POST /v1/links/{id}/page \
as { html, url }. POST /v1/capture with only a URL saves it here too.

**Sorting.** PATCH /v1/links/{id} sets \`starred\`, \`tags\` (the whole list), \`title\`, \`note\` or \`state\` (and, for the owner only, \`published\` and \`public_caption\`). \
Archive a link when it has been read (POST …/archive); …/unarchive brings it back. Delete is DELETE /v1/documents/{id} (soft).

**Progress.** PUT /v1/links/{id}/progress is the apps' reading position and reading time. Don't write it unless you are a reader app: \
\`seconds\` count as time read.

**Highlights.** POST /v1/highlights with \`document_id\` (a saved link's id, or any document's), the exact \`text\`, and \
\`prefix\` / \`suffix\` (a few words either side) so the app can find it again. GET /v1/highlights?document_id= first to \
avoid marking the same passage twice. PATCH changes \`note\`, \`color\`, \`locator\` and \`kind\` (and, for the owner only, \`published\`).`,
});
const idParams = z.object({ id: z.string().openapi({ description: "The link's document id" }) });
const fullLink = linkSchema.required({ body: true });

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links",
  tags: [TAG],
  summary: "List saved links, newest first",
  security: authSecurity,
  request: {
    query: z.object({
      state: z.enum(STATES).optional().openapi({ description: "inbox, archived, starred, featured (on anuragd.me) or all (default); unread/read are older names" }),
      tag: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(2000).optional().openapi({ description: "Default 500" }),
      cursor: cursorQuery,
    }),
  },
  responses: structuredOkResponses(z.object({
    ...pageFields(linkSchema.omit({ body: true })),
  })),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/tags",
  tags: [TAG],
  summary: "List link tags with how many links carry each",
  security: authSecurity,
  responses: structuredOkResponses(z.object({
    items: z.array(z.object({
      tag: z.string(),
      count: z.number().int(),
      inbox: z.number().int().openapi({ description: "How many of those are in the Inbox" }),
    })),
  })),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/lookup",
  tags: [TAG],
  summary: "Read-only lookup of a saved link and its highlights by URL",
  security: authSecurity,
  request: {
    query: z.object({
      url: z.string().min(1).max(4000).openapi({ description: "Page URL to look up without saving it" }),
    }),
  },
  responses: structuredOkResponses(z.object({
    saved: z.boolean(),
    link: linkSchema.omit({ body: true }).nullable(),
    highlights: z.array(z.object({}).passthrough()),
  })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/links",
  tags: [TAG],
  summary: "Save a link to Read later",
  description: "Fetches the article once and keeps it as Markdown.",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(SaveLink) },
  responses: structuredCreatedResponses(fullLink),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/{id}",
  tags: [TAG],
  summary: "Get a link with its article",
  security: authSecurity,
  request: { params: idParams },
  responses: structuredOkResponses(fullLink),
});

openApiRegistry.registerPath({
  method: "patch",
  path: "/v1/links/{id}",
  tags: [TAG],
  summary: "Update a link (star, tags, title, state, note, published, public caption)",
  security: authSecurity,
  request: { params: idParams, body: openApiJsonRequestBody(UpdateLink) },
  responses: structuredOkResponses(linkSchema.omit({ body: true })),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/{id}/progress",
  tags: [TAG],
  summary: "Get reading progress",
  security: authSecurity,
  request: { params: idParams },
  responses: structuredOkResponses(linkReadingSchema),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/stats",
  tags: [TAG],
  summary: "Reading stats: minutes and articles per day, finished per month, favourite sites",
  security: authSecurity,
  request: { query: z.object({
    since: z.string().regex(DAY).optional().openapi({ description: "First day (default: a year ago)" }),
    day: z.string().regex(DAY).optional().openapi({ description: "Also list the articles read on this day, with their minutes" }),
  }) },
  responses: structuredOkResponses(ReadingStats),
});

for (const method of ["put", "post"] as const) {
  openApiRegistry.registerPath({
    method,
    path: "/v1/links/{id}/progress",
    tags: [TAG],
    summary: method === "put" ? "Save reading progress (last write wins by updated_at)" : "Save reading progress (same as PUT)",
    security: authSecurity,
    request: { params: idParams, body: openApiJsonRequestBody(Progress) },
    responses: structuredOkResponses(linkReadingSchema.extend({
      applied: z.boolean().openapi({ description: "Whether this write won" }),
    })),
  });
}

for (const [action, summary] of [
  ["archive", "Archive a link"],
  ["read", "Archive a link (older name for archive)"],
  ["unarchive", "Move a link back to the Inbox"],
  ["unread", "Move a link back to the Inbox (older name for unarchive)"],
] as const) {
  openApiRegistry.registerPath({
    method: "post",
    path: `/v1/links/{id}/${action}`,
    tags: [TAG],
    summary,
    security: authSecurity,
    request: { params: idParams },
    responses: structuredOkResponses(linkSchema.omit({ body: true })),
  });
}

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/links/{id}/page",
  tags: [TAG],
  summary: "Read the article from a page the device fetched (for sites that block servers)",
  security: authSecurity,
  request: { params: idParams },
  responses: structuredOkResponses(fullLink),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/links/{id}/refetch",
  tags: [TAG],
  summary: "Fetch the article again",
  security: authSecurity,
  request: { params: idParams },
  responses: structuredOkResponses(fullLink),
});

/** GET /v1/links?state=inbox|archived|starred|all (unread/read still work)&tag=&limit= */
app.get("/", async (c) => {
  const raw = c.req.query("state");
  const state: LinkListState = (STATES as readonly string[]).includes(raw ?? "") ? raw as LinkListState : "all";
  const limit = limitFrom(c, 500, 2000);
  const rows = await listLinks(c.env, state, limit, c.req.query("tag") || undefined, cursorFrom(c, 2) as [string, string] | null);
  const { items, next_cursor } = page(rows, limit, (row) => [row.created_at, row.id]);
  return list(c, items.map((row) => presentLink(row)), next_cursor);
});

/** GET /v1/links/tags: every tag with how many links carry it (and how many are in the Inbox). */
app.get("/tags", async (c) => {
  return c.json({ items: await linkTags(c.env) });
});

/** GET /v1/links/lookup?url=...: read-only check whether a page is saved, plus its highlights. */
app.get("/lookup", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const rawUrl = c.req.query("url")?.trim();
  if (!rawUrl || rawUrl.length > 4000) return failWithStatus(c, 400, "url is required");
  const link = await findLinkByUrl(c.env, rawUrl);
  if (!link) return c.json({ saved: false, link: null, highlights: [] });
  const rows = await listHighlights(c.env, link.id, 500);
  return c.json({
    saved: true,
    link: presentLink(link, false),
    highlights: rows.slice(0, 500).map(presentHighlight),
  });
});

app.post("/", async (c) => {
  const json = await parseJson(c.req.raw);
  if (json === null) return failWithStatus(c, 400, "url is required");
  const { url, found_via_url } = SaveLink.parse(json);
  // The page is read after the reply (fetched_at null until then), so saving is instant.
  const link = await saveLink(c.env, url, new Date(), later(c), { foundViaUrl: found_via_url });
  return c.json(presentLink(link, link.fetched_at !== null), 201);
});

app.get("/stats", async (c) => {
  const since = c.req.query("since");
  const day = isDay(since) ? since : dateOnly(new Date(Date.now() - 366 * 86_400_000));
  const on = c.req.query("day");
  const date = isDay(on) ? on : undefined;
  // D1 resets the whole database when any query (a backup tick, a sync) runs
  // out of CPU, failing these cheap reads with it; one retry nearly always lands.
  return c.json(await retryD1Read(() => readingStats(c.env, day, date)));
});

app.get("/:id", async (c) => {
  return c.json(presentLink(await getLink(c.env, c.req.param("id")), true));
});

/** PATCH /v1/links/:id { starred?, tags?, title?, state?, note?, published?, public_caption? } */
app.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const input = await body(c, UpdateLink);
  if (
    isScopedClientToken(c) &&
    (input.published !== undefined || input.public_caption !== undefined ||
      input.share_notes !== undefined || input.share_new_highlights !== undefined)
  ) {
    return failWithStatus(c, 403, "Extension tokens cannot publish links to the public site");
  }
  const current = await getLink(c.env, id);
  if (input.starred !== undefined || input.tags !== undefined || input.title !== undefined) {
    await updateLink(c.env, id, { starred: input.starred, tags: input.tags, title: input.title });
  }
  if (input.state && ((input.state === "archived") !== (current.read_at !== null)
    || (input.state === "inbox" && current.source?.startsWith("trail:")))) {
    await markRead(c.env, id, input.state === "archived");
  }
  if (input.note !== undefined) await setLinkNote(c.env, id, input.note);
  if (input.published !== undefined || input.public_caption !== undefined
    || input.share_notes !== undefined || input.share_new_highlights !== undefined) {
    await setLinkPublic(c.env, id, {
      published: input.published, public_caption: input.public_caption,
      share_notes: input.share_notes, share_new_highlights: input.share_new_highlights,
    });
  }
  return c.json(presentLink(await getLink(c.env, id)));
});

/** GET /v1/links/:id/progress: where you are, without the article's text. */
app.get("/:id/progress", async (c) => {
  return c.json(readingOf(await getLink(c.env, c.req.param("id"))));
});

/**
 * PUT (or POST) /v1/links/:id/progress { progress, anchor?, updated_at?, device?, day?, seconds?, words?, report_id? }:
 * last write wins by updated_at; seconds count as time read either way.
 */
app.on(["PUT", "POST"], "/:id/progress", async (c) => {
  return c.json(await saveProgress(c.env, c.req.param("id"), await body(c, Progress)));
});

// Archive when you've finished; bring it back to the Inbox. /read and /unread are the older names.
for (const [path, archived] of [["archive", true], ["read", true], ["unarchive", false], ["unread", false]] as const) {
  app.post(`/:id/${path}`, async (c) => {
    return c.json(presentLink(await markRead(c.env, c.req.param("id"), archived)));
  });
}

/** POST /v1/links/:id/page {html, url}: the page as the device fetched it, for sites that turn the server away. */
app.post("/:id/page", async (c) => {
  const sent = await objectBody(c).catch(() => null);
  if (!sent || typeof sent.html !== "string" || sent.html.length < 200) return failWithStatus(c, 400, "html is required");
  const url = typeof sent.url === "string" ? sent.url : undefined;
  return c.json(presentLink(await fetchArticle(c.env, c.req.param("id"), new Date(), { html: sent.html, url }), true));
});

app.post("/:id/refetch", async (c) => {
  return c.json(presentLink(await fetchArticle(c.env, c.req.param("id")), true));
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/links/files",
  tags: [TAG],
  summary: "Save a PDF file to the Inbox (one shared from Messages, Files or Mail)",
  description: "The raw PDF is the body (up to 95 MB; bigger ones go to Books). Query: filename, and what the device read from the file: "
    + "title, excerpt, words. The link's url is the file's private address, GET /v1/links/files/{sha256}.pdf. The same file again answers "
    + "the link it already is (200).",
  security: authSecurity,
  request: {
    query: z.object({ filename: z.string().optional(), title: z.string().optional(), excerpt: z.string().optional(), words: z.string().optional() }),
    body: { content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } } },
  },
  responses: structuredCreatedResponses(fullLink),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/files/{name}",
  tags: [TAG],
  summary: "A PDF file saved to the Inbox",
  security: authSecurity,
  request: { params: z.object({ name: z.string().openapi({ description: "<sha256>.pdf" }) }) },
  responses: { 200: { description: "The PDF", content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } } } },
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/links/{id}/book",
  tags: [TAG],
  summary: "Move a PDF to Books",
  description: "A shared file becomes a book of the same stored file. A PDF saved by its web address is uploaded to Books by the app "
    + "first and its book_id sent. Highlights and the reading position move with it, and the link is deleted (restorable). "
    + "409 while the link is on anuragd.me.",
  security: authSecurity,
  request: {
    params: idParams,
    body: openApiJsonRequestBody(z.object({
      book_id: z.string().optional(), title: z.string().optional(), author: z.string().optional(), page_count: z.number().int().optional(),
    })),
  },
  responses: structuredOkResponses(z.object({ book: z.record(z.string(), z.unknown()) })),
});

/** POST /v1/links/files?filename=&title=&excerpt=&words= with the PDF as the body. */
app.post("/files", async (c) => {
  const declared = Number(c.req.header("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_LINK_FILE) return failWithStatus(c, 413, "This PDF is over 95 MB. Add it to Books instead");
  const bytes = await c.req.arrayBuffer();
  const words = Number(c.req.query("words"));
  const { link, created } = await saveLinkFile(c.env, bytes, {
    filename: c.req.query("filename"), title: c.req.query("title"), excerpt: c.req.query("excerpt"),
    words: Number.isFinite(words) ? words : null,
  });
  return c.json(presentLink(link, true), created ? 201 : 200);
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/links/media/{name}",
  tags: [TAG],
  summary: "A private mirrored article image",
  security: authSecurity,
  request: { params: z.object({ name: z.string().openapi({ description: "<sha256>.<ext>" }) }) },
  responses: { 200: { description: "The image", content: { "image/*": { schema: z.string().openapi({ format: "binary" }) } } } },
});

/** GET /v1/links/media/<sha256>.<ext>: private content-addressed reader image mirror. */
app.get("/media/:name", async (c) => {
  const match = c.req.param("name").match(/^([0-9a-f]{64})\.(png|jpg|jpeg|webp|gif|avif|svg)$/);
  if (!match) return failWithStatus(c, 404, "Media not found");
  const [, sha, ext] = match;
  const filename = `${sha}.${ext}`;
  const etag = `"${sha}"`;
  const headers: Record<string, string> = {
    ETag: etag,
    "Content-Type": EXT_TO_MIME[ext] ?? "application/octet-stream",
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    ...(ext === "svg" ? { "Content-Security-Policy": "default-src 'none'; sandbox" } : {}),
  };
  if (c.req.header("If-None-Match")?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers });
  }
  const object = await privateBucket(c.env).get(readerMediaKey(filename));
  if (!object) return failWithStatus(c, 404, "Media not found");
  return new Response(object.body, { headers: { ...headers, "Content-Length": String(object.size) } });
});

/** GET /v1/links/files/<sha256>.pdf: the file, private and immutable (its name is its fingerprint). */
app.get("/files/:name", async (c) => {
  const sha = c.req.param("name").match(/^([0-9a-f]{64})\.pdf$/)?.[1];
  if (!sha) return failWithStatus(c, 404, "File not found");
  const etag = `"${sha}"`;
  const headers: Record<string, string> = {
    ETag: etag, "Content-Type": "application/pdf", "Cache-Control": "private, max-age=31536000, immutable",
  };
  if (c.req.header("If-None-Match")?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) return new Response(null, { status: 304, headers });
  const object = await privateBucket(c.env).get(linkFileKey(sha));
  if (!object) return failWithStatus(c, 404, "File not found");
  return new Response(object.body, { headers: { ...headers, "Content-Length": String(object.size) } });
});

/** POST /v1/links/:id/book { book_id?, title?, author?, page_count? }: the PDF becomes a book. */
app.post("/:id/book", async (c) => {
  const sent = await objectBody(c).catch(() => ({} as Record<string, unknown>));
  const text = (v: unknown) => typeof v === "string" ? v : undefined;
  const pages = typeof sent.page_count === "number" && Number.isInteger(sent.page_count) && sent.page_count > 0 ? sent.page_count : undefined;
  const book = await moveLinkToBooks(c.env, c.req.param("id"), {
    book_id: text(sent.book_id), title: text(sent.title), author: text(sent.author), page_count: pages,
  });
  return c.json({ book: presentBook(c.env, book) });
});

export default app;
