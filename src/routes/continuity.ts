import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { appErrors, body, ok } from "../lib/http";
import { apiTags, authSecurity, openApiJsonRequestBody, openApiRegistry, structuredOkResponses } from "../schemas/openapi";

const id = z.string().min(1).max(256).regex(/\S/);
const label = z.string().min(1).max(2048).regex(/\S/);
const ms = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const index = z.number().int().nonnegative().max(1_000_000);
const scale = z.number().min(0.1).max(10);
const layout = z.enum(["scroll", "paged"]);
const uuid = z.string().uuid();
const unique = (xs: unknown[]) => new Set(xs).size === xs.length;
const preferences = new Map<string, z.ZodType>([
  ["spaces.pinned", z.array(z.string().min(1).max(64).regex(/^[^,\s]+$/)).max(64).refine(unique)],
  ["cookbook.order", z.enum(["Newest", "A–Z", "Quickest", "Most Made"])],
  ["reader.theme", z.enum(["auto", "paper", "sepia", "night"])],
  ["reader.font", z.enum(["", "newYork", "sanFrancisco", "slopSans", "iowan", "charter", "palatino", "athelas"])],
  ["reader.size", scale], ["reader.spacing", scale], ["reader.width", scale], ["reader.margins", scale],
  ["reader.serif", z.boolean()], ["reader.justify", z.boolean()], ["reader.hyphenate", z.boolean()],
  ["reader.publisherStyles", z.boolean()], ["reader.layout.article", layout], ["reader.layout.book", layout],
  ["kitchen.session", z.object({ recipe_id: id, step: index, scale: z.number().min(0.01).max(1000) }).strict()],
  ["training.rest", z.object({
    day: z.string().date(), routine_id: id, exercise: label, set: index.min(1),
    started: ms, planned: z.number().int().positive().max(86400), ends: ms,
  }).strict().refine(v => v.ends >= v.started)],
]);
const checks = z.array(index).max(4096).refine(unique);
const timer = z.object({
  id: uuid, label, recipe_title: label, recipe_id: id, end: ms, seconds: z.number().int().positive().max(604800),
}).strict();
const grocery = z.object({ id: uuid, text: label, done: z.boolean() }).strict();

function valid(key: string, value: unknown) {
  const rule = preferences.get(key);
  if (rule) return value === null || rule.safeParse(value).success;
  if (key.startsWith("kitchen.checks.")) {
    return id.safeParse(key.slice("kitchen.checks.".length)).success && (value === null || checks.safeParse(value).success);
  }
  const match = /^kitchen\.(timer|grocery)\.(.+)$/.exec(key);
  if (!match || !uuid.safeParse(match[2]).success) return false;
  if (value === null) return true;
  const item = (match[1] === "timer" ? timer : grocery).safeParse(value);
  return item.success && item.data.id === match[2];
}

const entry = z.object({
  key: z.string().min(1).max(280), value: z.unknown(), updated_at: ms,
}).strict().refine(e => valid(e.key, e.value), "Unknown setting or invalid value");
const snapshot = z.object({ entries: z.array(entry) });
const changes = z.object({ entries: z.array(entry).min(1).max(80) }).strict()
  .refine(batch => unique(batch.entries.map(e => e.key)), "Send one edit per key")
  .refine(batch => batch.entries.every(e => e.updated_at <= Date.now() + 300_000), "Check device clock");

const app = appErrors(new Hono<{ Bindings: Env }>(), "Continuity request");
const tags = ["Continuity"];
apiTags.push({ name: tags[0], description: "Private reader, spaces and cookbook preferences, kitchen state and active training rest. Each client sends only its changed keys, keeps the returned versions and retries offline edits with the original timestamp. Device permissions and private recordings stay local." });
for (const method of ["get", "patch"] as const) {
  openApiRegistry.registerPath({
    method, path: "/v1/continuity", tags, security: authSecurity,
    summary: method === "get" ? "Read shared OS settings and active tasks" : "Merge up to 80 private edits and return the latest state",
    description: "One version per key. updated_at is epoch milliseconds. A null value clears the item. Only strictly newer edits win.",
    ...(method === "patch" ? { request: { body: openApiJsonRequestBody(changes) } } : {}),
    responses: structuredOkResponses(snapshot),
  });
}

const select = (env: Env) => env.DB.prepare("SELECT key, value, updated_at FROM continuity ORDER BY key");
type Row = { key: string; value: string; updated_at: number };
function unpack(rows: Row[]) {
  return { entries: rows.map(row => ({ ...row, value: JSON.parse(row.value) })) };
}

app.get("/", async c => {
  c.header("Cache-Control", "private, no-store");
  return ok(c, unpack((await select(c.env).all<Row>()).results));
});
app.patch("/", async c => {
  c.header("Cache-Control", "private, no-store");
  const { entries } = await body(c, changes);
  const write = c.env.DB.prepare(`INSERT INTO continuity(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE excluded.updated_at > continuity.updated_at`);
  const batch = await c.env.DB.batch<Row>([
    ...entries.map(e => write.bind(e.key, JSON.stringify(e.value), e.updated_at)), select(c.env),
  ]);
  return ok(c, unpack(batch[batch.length - 1].results));
});
export default app;
