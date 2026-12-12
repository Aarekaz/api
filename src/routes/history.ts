import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { appErrors, cursorFrom, fail, limitFrom, list, page } from "../lib/http";
import { apiTags, authSecurity, openApiRegistry, structuredOkResponses } from "../schemas/openapi";
import { historyEvents } from "../services/history";

const app = appErrors(new Hono<{ Bindings: Env }>(), "History request");
const TAG = "History";
apiTags.push({
  name: TAG,
  description: "Connected Day in Today. Owner-only history includes locked journal excerpts and private photographs. Never for agents or the public website. " +
    "Supply absolute start and end instants with time zones. Follow next_cursor for the rest of a busy day. " +
    "These are time matches, not proof of location. Keep the original source ID to open an entry, book, photograph or highlighted passage.",
});

const historyWindow = z.object({
  start: z.string().datetime({ offset: true }),
  end: z.string().datetime({ offset: true }),
});
openApiRegistry.registerPath({
  method: "get",
  path: "/v1/history",
  tags: [TAG],
  summary: "Private records for Connected Day, from start inclusive to end exclusive (up to 31 days)",
  description: "Time matches only. Reading intervals are clipped to the window. A highlight carries the id of its book or link.",
  security: authSecurity,
  request: { query: historyWindow.extend({
    limit: z.coerce.number().int().min(1).max(500).optional(), cursor: z.string().optional(),
  }) },
  responses: structuredOkResponses(z.object({
    items: z.array(z.object({
      kind: z.enum(["journal", "photo", "book", "highlight"]), id: z.string(), title: z.string(),
      at: z.string().datetime(), ended_at: z.string().datetime().nullable(),
      book_id: z.string().nullable(), link_id: z.string().nullable(),
    })),
    next_cursor: z.string().nullable(),
  })),
});

app.get("/", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const window = historyWindow.safeParse(c.req.query());
  if (!window.success) return fail(c, 400, "start and end must be ISO timestamps with a time zone");
  const start = Date.parse(window.data.start), end = Date.parse(window.data.end);
  if (!(end > start && end - start <= 31 * 86400000)) return fail(c, 400, "Expected a positive interval of at most 31 days");
  const limit = limitFrom(c, 100, 500);
  const rows = await historyEvents(c.env, new Date(start).toISOString(), new Date(end).toISOString(), limit, cursorFrom(c, 3));
  const { items, next_cursor } = page(rows, limit, (row) => [row.at, row.kind, row.id]);
  return list(c, items, next_cursor);
});

export default app;
