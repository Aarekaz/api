import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { appErrors, body, fail, ok, parse } from "../lib/http";
import { authSecurity, openApiJsonRequestBody, openApiRegistry, structuredOkResponses } from "../schemas/openapi";
import { dayInZone } from "../utils/date";
import { intelligence, results } from "../services/intelligence";
import { askSources } from "../services/ask-sources";
import { writingPassages } from "../services/writing-signal";

const app = appErrors(new Hono<{ Bindings: Env }>(), "Private intelligence");
const query = z.object({ tz: z.string().min(1).max(80) });
const hour = z.number().int().min(0).max(23).nullable();
const count = z.number().int().nonnegative();
const summary = z.object({
  day: z.string(),
  focus: z
    .object({
      action: z.enum(["read", "write", "speak", "reflect"]),
      text: z.string(),
      source: z.enum(["token-pass", "template"]),
      lead: z.string().max(110).optional(),
      related: z.object({ document_id: z.string(), highlight_id: z.string() }).optional(),
      context: z
        .union([
          z.object({ document_id: z.string(), highlight_id: z.string(), draft_id: z.string().optional() }),
          z.object({ draft_id: z.string(), draft_version: z.number().int().positive() }),
        ])
        .optional(),
    })
    .nullable(),
  writing: z.object({
    samples: count,
    typical_sentence_words: count.nullable(),
    typical_paragraph_words: count.nullable(),
    active_hour: hour,
    style: z.object({
      samples: count,
      short_sentences_pct: count.max(100).nullable(),
      single_sentence_paragraphs_pct: count.max(100).nullable(),
      questions_pct: count.max(100).nullable(),
    }).optional(),
  }),
  reminder_hour: hour,
});
const writingOutcome = z.object({ observed: count, with_prose: count, limited: z.boolean() });
const outcome = z.object({
  writing: writingOutcome,
  direct_writing: writingOutcome,
  writing_notes: writingOutcome,
  arms: z.array(
    z.object({
      arm: z.enum(["original", "personal", "newest"]),
      observed: count,
      deep: count,
      saved: count,
      liked: count,
      disliked: count,
    }),
  ),
});
openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/today",
  tags: ["Practice"],
  security: authSecurity,
  summary: "One invitation based on progress, plus aggregate writing habits",
  request: { query },
  responses: structuredOkResponses(summary),
});
openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/results",
  tags: ["Discover"],
  security: authSecurity,
  summary: "Discover lead comparisons and seven-day outcomes of private drafts started with or without a passage",
  responses: structuredOkResponses(outcome),
});
app.get("/today", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const { tz } = parse(query, c.req.query());
  try {
    dayInZone(tz);
  } catch {
    return fail(c, 400, "Unknown time zone");
  }
  return ok(c, await intelligence(c.env, tz));
});
app.get("/results", async (c) => {
  c.header("Cache-Control", "private, no-store");
  return ok(c, await results(c.env));
});
const draft = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const revision = z.object({ version: z.coerce.number().int().positive().safe() });
openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/writing/{id}",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Related book and article highlights for one saved private draft revision",
  request: { params: draft, query: revision },
  responses: structuredOkResponses(
    z.object({
      version: z.number().int().positive(),
      items: z
        .array(
          z.object({
            document_id: z.string(),
            highlight_id: z.string(),
            title: z.string(),
            text: z.string(),
            matched_terms: z.array(z.string()).min(2).max(3),
          }),
        )
        .max(3),
    }),
  ),
});
app.get("/writing/:id", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const { id } = parse(draft, c.req.param());
  const { version } = parse(revision, c.req.query());
  return ok(c, await writingPassages(c.env.DB, id, version));
});
// The question can be sensitive. Keep it out of URLs and intermediary caches.
const ask = z.object({
  q: z.string().trim().min(1).max(512),
  journal: z.boolean().default(false),
  tz: z.string().min(1).max(80).optional(),
}).strict();
openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/ask",
  tags: ["Inbox"],
  security: authSecurity,
  summary: "Search sources for Ask, including journal only on explicit request",
  request: { body: openApiJsonRequestBody(ask) },
  responses: structuredOkResponses(
    z.object({
      results: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          title: z.string(),
          folder: z.string(),
          date: z.string(),
          snippet: z.string(),
        }),
      ),
      highlights: z.array(
        z.object({
          id: z.string(),
          document_id: z.string(),
          title: z.string(),
          highlight_kind: z.string(),
          text: z.string(),
          annotation: z.boolean(),
        }),
      ),
      links: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          site: z.string().nullable(),
          excerpt: z.string(),
        }),
      ),
      photos: z.array(
        z.object({
          id: z.number().int(),
          title: z.string().nullable(),
          location: z.string().nullable(),
          description: z.string().nullable(),
          shot_at: z.string().nullable(),
          thumb_url: z.string().nullable(),
        }),
      ).optional(),
      places: z.array(
        z.object({
          name: z.string(),
          city: z.string().nullable(),
          last_day: z.string().nullable(),
          visits: z.number().int().nonnegative(),
        }),
      ).optional(),
      days: z.array(
        z.object({
          date: z.string(),
          label: z.string(),
          items: z.array(
            z.object({
              kind: z.string(),
              id: z.string(),
              title: z.string(),
              at: z.string(),
              ended_at: z.string().nullable(),
              book_id: z.string().nullable(),
              link_id: z.string().nullable(),
            }),
          ),
        }),
      ).optional(),
    }),
  ),
});
app.post("/ask", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const { q, journal, tz } = await body(c, ask);
  return ok(c, await askSources(c.env, q, journal, tz));
});
export default app;
