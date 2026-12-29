import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { appErrors, body, fail, ok, parse } from "../lib/http";
import {
  apiTags,
  authSecurity,
  okSchema,
  openApiJsonRequestBody,
  openApiRegistry,
  structuredOkResponses,
} from "../schemas/openapi";
import { discover, findItem, recordFeedback } from "../services/discover";
import { readEssay } from "../services/discover/sources";
import { openTrail, undoTrail } from "../services/discover/trail";
import { presentLink } from "../services/links/store";
import { linkSchema } from "../schemas/documents";

const app = appErrors(new Hono<{ Bindings: Env }>(), "Discover request");
const tags = ["Discover"];
const id = z.string().regex(/^[0-9a-f]{24}$/);
const params = z.object({ id });
const query = z.object({
  compare: z.literal("1").optional().describe("Client reports visible lead impressions"),
  limit: z.coerce.number().int().min(1).max(12).default(4),
  exclude: z
    .string()
    .max(6399)
    .regex(/^[0-9a-f]{24}(,[0-9a-f]{24}){0,255}$/)
    .optional(),
});
const trial = z.string().regex(/^(original|personal|newest)\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
const card = z.object({
  connections: z.array(id).optional(),
  trial: trial.optional(),
  id,
  url: z.string(),
  site: z.string(),
  publisher: z.string(),
  title: z.string(),
  topic: z.string(),
  excerpt: z.string(),
  minutes: z.number().int().nullable(),
  author: z.string().nullable().optional(),
  image_url: z.string().url().nullable().optional(),
  document_id: z.string().optional(),
  progress: z.number().min(0).max(1).optional(),
  reason: z.string(),
});
const open = z.object({}).strict();
const undo = z.object({ document_id: z.string().min(1).max(128) }).strict();
const impression = z.object({ trial }).strict();
const feedback = z
  .object({
    event_id: z.string().uuid(),
    trial: trial.optional(),
    action: z.enum(["view", "more", "less", "save"]),
    dwell_ms: z.number().int().min(0).max(3600000).optional(),
    depth: z.number().min(0).max(1).optional(),
    opened: z.boolean().optional(),
  })
  .strict();
apiTags.push({
  name: tags[0],
  description:
    "Owner-only recommendations from publisher feeds. Read the next group with recent IDs excluded. " +
    "Opening an article fetches a checked text copy on demand. A view or vote only changes future rankings. " +
    "Save through the normal links route before reporting a save. Send one event ID per action and reuse it on retries.",
});
openApiRegistry.registerPath({
  method: "get",
  path: "/v1/discover",
  tags,
  security: authSecurity,
  summary: "Rank 1–12 articles (default 4). Exclude up to 256 recently offered IDs, oldest first.",
  request: { query },
  responses: structuredOkResponses(z.object({ items: z.array(card), next_cursor: z.null() })),
});
openApiRegistry.registerPath({
  method: "get",
  path: "/v1/discover/{id}",
  tags,
  security: authSecurity,
  summary: "Read an essay inline. Offer the original when no complete text is available.",
  request: { params },
  responses: structuredOkResponses(z.object({ body: z.string() })),
});
for (const [action, schema, summary] of [
  ["open", open, "Open a checked Reader copy without adding it to the Inbox. Offer the original on failure."],
  ["undo", undo, "Undo a Discover finish, keeping the reading position and highlights."],
] as const) {
  openApiRegistry.registerPath({
    method: "post",
    path: "/v1/discover/{id}/" + action,
    tags,
    security: authSecurity,
    summary,
    request: { params, body: openApiJsonRequestBody(schema) },
    responses: structuredOkResponses(linkSchema.required({ body: true })),
  });
}
openApiRegistry.registerPath({
  method: "post",
  path: "/v1/discover/{id}/feedback",
  tags,
  security: authSecurity,
  summary: "Record one private reading signal. Reuse event_id for retries.",
  request: { params, body: openApiJsonRequestBody(feedback) },
  responses: structuredOkResponses(okSchema),
});

app.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});
app.get("/", async (c) => {
  const { exclude, limit, compare } = parse(query, c.req.query());
  return ok(c, await discover(c.env, exclude?.split(",") ?? [], Date.now(), limit, compare === "1"));
});
app.get("/:id", async (c) => {
  const { id } = parse(params, c.req.param());
  const item = await findItem(c.env, id);
  if (!item) return fail(c, 404, "Article not found");
  const text = await readEssay(item).catch(() => null);
  if (!text) return fail(c, 502, "Open the original article");
  return ok(c, { body: text });
});
app.post("/:id/open", async (c) => {
  const { id } = parse(params, c.req.param());
  await body(c, open);
  return ok(c, presentLink(await openTrail(c.env, id), true));
});
app.post("/:id/undo", async (c) => {
  const { id } = parse(params, c.req.param());
  const { document_id } = await body(c, undo);
  return ok(c, presentLink(await undoTrail(c.env, id, document_id), true));
});
openApiRegistry.registerPath({
  method: "post",
  path: "/v1/discover/{id}/impression",
  tags,
  security: authSecurity,
  summary: "Count a visible lead exactly once, without influencing taste or skipping the story",
  request: { params, body: openApiJsonRequestBody(impression) },
  responses: structuredOkResponses(okSchema),
});
app.post("/:id/impression", async (c) => {
  const { id } = parse(params, c.req.param());
  const { trial } = await body(c, impression);
  const { DB } = c.env;
  const [, existing] = await DB.batch([
    DB.prepare(
      `INSERT INTO discover_impressions(trial,item_id,shown_at)
      SELECT ?,id,? FROM discover_items WHERE id=? ON CONFLICT(trial) DO NOTHING`,
    ).bind(trial, Date.now(), id),
    DB.prepare("SELECT item_id FROM discover_impressions WHERE trial=?").bind(trial),
  ]);
  if (!existing.results.length) return fail(c, 404, "Article not found");
  if ((existing.results[0] as { item_id: string }).item_id !== id) return fail(c, 409, "Event already recorded");
  return ok(c, { ok: true });
});
app.post("/:id/feedback", async (c) => {
  const { id } = parse(params, c.req.param());
  const status = await recordFeedback(c.env, id, await body(c, feedback));
  if (status === "missing") return fail(c, 404, "Article not found");
  if (status === "conflict") return fail(c, 409, "Event already recorded");
  return ok(c, { ok: true });
});
export default app;
