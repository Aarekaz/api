import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { body, cursorFrom, appErrors, fail as failWithStatus, limitFrom, list, objectBody, page } from "../lib/http";
import { isScopedClientToken } from "../middleware/auth";
import {
  authSecurity,
  cursorQuery,
  okSchema,
  pageFields,
  openApiJsonRequestBody,
  openApiRegistry,
  structuredCreatedResponses,
  structuredOkResponses,
} from "../schemas/openapi";
import { documentKindSchema } from "../schemas/documents";
import { createHighlight, deleteHighlight, listHighlights, presentHighlight, updateHighlight } from "../services/highlights";

// /v1/highlights: passages marked while reading, with notes.
const app = appErrors(new Hono<{ Bindings: Env }>(), "Highlights request");

// The apps use yellow, orange, green and blue; any short name is kept, as before.
const Color = z.string().trim().max(20);

// The descriptions are part of the Reading guide (routes/links.ts) agents read in /openapi.json.
const NoteField = z.string().max(5_000).nullish().openapi({ description: "Your note on the passage; null clears it" });
const ColorField = Color.nullish().openapi({ description: "yellow, orange, green or blue (what the apps show)" });

const LocatorField = z.unknown().openapi({
  description: "Where it is in a book, as JSON the app writes: an EPUB CFI or Readium-style locator, or a PDF's {page, rects}. "
    + "Kept as sent and answered back as sent; null clears it",
});
const KindField = z.enum(["highlight", "note", "bookmark"]).nullish().openapi({
  description: "What the mark is: highlight (default), note or bookmark. Answered as highlight_kind",
});
const StanceField = z.enum(["agree", "disagree", "question", "evidence"]).nullish().openapi({
  description: "Your private stance on the passage: agree, disagree, question or evidence; null clears it. Never published",
});

const CreateHighlight = z.object({
  document_id: z.string().trim().min(1).max(64).openapi({
    description: "The document it is in: a saved link's id, or any note's; for a book file, book:<book id>; for a shelf book (including physical books), shelf:<shelf item id>",
  }),
  text: z.string().max(5_000).optional().openapi({
    description: "The passage exactly as it reads in the article or book (a bookmark may leave it out)",
  }),
  prefix: z.string().max(200).nullish().openapi({
    description: "A few words just before the passage, so the app can find it again (a PDF's app writes its own pdf:… anchor here)",
  }),
  suffix: z.string().max(200).nullish().openapi({ description: "A few words just after the passage" }),
  note: NoteField,
  color: ColorField,
  locator: LocatorField,
  kind: KindField,
  stance: StanceField,
  created_at: z.string().datetime({ offset: true }).optional().openapi({
    description: "When it was made, for imports from another reader (default now)",
  }),
}).superRefine((h, ctx) => {
  // A bookmark may have no passage; anything else needs one (the messages are the ones articles always had).
  if (h.kind === "bookmark") return;
  if (h.text === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["text"], message: "Required" });
  else if (!h.text.trim()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["text"], message: "text is required" });
});

const UpdateHighlight = z.object({
  note: NoteField,
  color: ColorField,
  locator: LocatorField,
  kind: KindField,
  stance: StanceField,
  published: z.boolean().optional().openapi({
    description: "true puts this passage on anuragd.me under its published link or book. Books need a published shelf_item_id first. Private by default. "
      + "Only the owner sends true, after a two-step confirm; agents never do. Never the note. Bookmarks and note-only marks can't be published",
  }),
});

// OpenAPI registrations
const highlightSchema = z.object({
  id: z.string(),
  document_id: z.string(),
  text: z.string(),
  prefix: z.string().nullable(),
  suffix: z.string().nullable(),
  note: z.string().nullable(),
  color: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  // From the document the passage belongs to.
  title: z.string().optional(),
  kind: z.union([documentKindSchema, z.literal("book")]).optional().openapi({ description: "The kind of document it is in; book for a book" }),
  locator: z.object({}).passthrough().nullable().optional().openapi({ description: "Where it is in a book, as the app wrote it; null for an article's" }),
  highlight_kind: z.enum(["highlight", "note", "bookmark"]).optional().openapi({ description: "The mark's own kind (sent as kind)" }),
  stance: z.enum(["agree", "disagree", "question", "evidence"]).nullable().optional().openapi({ description: "Strictly private stance on the passage" }),
  published: z.boolean().optional().openapi({ description: "Visible through /v1/site/highlights or /v1/site/book-highlights only while its parent is published too" }),
  url: z.string().nullable().optional().openapi({ description: "Set when the document is a saved link" }),
  site: z.string().nullable().optional(),
});
const idParams = z.object({ id: z.string() });

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/highlights",
  tags: ["Reading"],
  summary: "List highlights, newest first",
  security: authSecurity,
  request: {
    query: z.object({
      document_id: z.string().optional(),
      shelf_item_id: z.coerce.number().int().positive().optional().openapi({
        description: "Filter highlights for a shelf book, combining shelf:<id> and any linked book:<file_id> quotes",
      }),
      limit: z.coerce.number().int().min(1).max(2000).optional().openapi({ description: "Default 500" }),
      cursor: cursorQuery,
    }),
  },
  responses: structuredOkResponses(z.object({
    ...pageFields(highlightSchema),
  })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/highlights",
  tags: ["Reading"],
  summary: "Create highlight",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(CreateHighlight) },
  responses: structuredCreatedResponses(highlightSchema),
});

openApiRegistry.registerPath({
  method: "patch",
  path: "/v1/highlights/{id}",
  tags: ["Reading"],
  summary: "Update a highlight's note, color, locator, kind or published",
  description: "Only the fields sent change; null clears.",
  security: authSecurity,
  request: { params: idParams, body: openApiJsonRequestBody(UpdateHighlight) },
  responses: structuredOkResponses(highlightSchema),
});

openApiRegistry.registerPath({
  method: "delete",
  path: "/v1/highlights/{id}",
  tags: ["Reading"],
  summary: "Delete highlight",
  security: authSecurity,
  request: { params: idParams },
  responses: structuredOkResponses(okSchema),
});

/** One error shape, { error: { code, message } } (lib/http.ts). */

app.get("/", async (c) => {
  const limit = limitFrom(c, 500, 2000);
  const rawShelfId = c.req.query("shelf_item_id");
  let shelfItemId: number | null = null;
  if (rawShelfId !== undefined && rawShelfId !== "") {
    if (!/^[1-9]\d*$/.test(rawShelfId)) {
      return failWithStatus(c, 400, "Invalid shelf_item_id");
    }
    shelfItemId = Number(rawShelfId);
  }
  const rows = await listHighlights(
    c.env,
    c.req.query("document_id") || undefined,
    limit,
    cursorFrom(c, 2) as [string, string] | null,
    shelfItemId,
  );
  const { items, next_cursor } = page(rows, limit, (row) => [row.created_at, row.id]);
  return list(c, items.map(presentHighlight), next_cursor);
});

app.post("/", async (c) => {
  return c.json(presentHighlight(await createHighlight(c.env, await body(c, CreateHighlight))), 201);
});

app.patch("/:id", async (c) => {
  const raw = await objectBody(c);
  if (isScopedClientToken(c) && "published" in raw) {
    return failWithStatus(c, 403, "Extension tokens cannot publish highlights to the public site");
  }
  // Only the fields that were sent change ("note": null clears the note).
  const input = UpdateHighlight.parse(raw);
  const sent = Object.fromEntries(Object.entries(input).filter(([key]) => key in raw));
  return c.json(presentHighlight(await updateHighlight(c.env, c.req.param("id"), sent)));
});

app.delete("/:id", async (c) => {
  await deleteHighlight(c.env, c.req.param("id"));
  return c.json({ ok: true });
});

export default app;
