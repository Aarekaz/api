import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { appErrors, body, fail, ok, parse } from "../lib/http";
import { authSecurity, openApiJsonRequestBody, openApiRegistry, structuredOkResponses } from "../schemas/openapi";
import { dayInZone } from "../utils/date";
import { intelligence, results } from "../services/intelligence";
import { askSources } from "../services/ask-sources";
import { synthesizeAskAnswer } from "../services/ask-synthesis";
import { semanticStatus, syncSemanticIndex } from "../services/semantic-index";
import { resonateWithPage } from "../services/resonate";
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
            matched_terms: z.array(z.string()).max(3),
            match_kind: z.enum(["lexical", "semantic"]).optional(),
            similarity: z.number().min(0).max(1).optional(),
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
  return ok(c, await writingPassages(c.env.DB, id, version, Date.now(), c.env.AI));
});
// The question can be sensitive. Keep it out of URLs and intermediary caches.
const pageContextSchema = z.object({
  url: z.string().max(4000).optional(),
  title: z.string().trim().max(300).optional(),
  excerpt: z.string().trim().max(3000).optional(),
  selection: z.string().trim().max(1500).optional(),
}).strict();

const ask = z.object({
  q: z.string().trim().min(1).max(512),
  journal: z.boolean().default(false),
  tz: z.string().min(1).max(80).optional(),
  synthesize: z.boolean().default(false),
  page_context: pageContextSchema.optional(),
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
      books: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          author: z.string().nullable(),
          status: z.string(),
        }),
      ).optional(),
      semantic_matches: z.number().int().nonnegative().optional(),
      answer: z.object({
        text: z.string(),
        model: z.string(),
        provider: z.enum(["token-pass"]),
        citations: z.array(
          z.object({
            index: z.number().int().positive(),
            kind: z.string(),
            id: z.string(),
            title: z.string(),
            document_id: z.string().optional(),
          }),
        ),
      }).nullable().optional(),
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
  const { q, journal, tz, synthesize, page_context } = await body(c, ask);
  const retrievalQuery =
    page_context && q.length < 120
      ? [q, page_context.selection || page_context.title || ""].filter(Boolean).join(" ").slice(0, 512)
      : q;
  const retrieved = await askSources(c.env, retrievalQuery, journal, tz);
  if (!synthesize) return ok(c, retrieved);
  const answer = await synthesizeAskAnswer(c.env, q, retrieved, page_context);
  return ok(c, { ...retrieved, answer });
});

const resonateRequest = z.object({
  url: z.string().max(4000).optional(),
  title: z.string().trim().max(300).optional(),
  text: z.string().trim().min(1).max(6000),
  selection: z.string().trim().max(2000).optional(),
  journal: z.boolean().default(false),
  limit: z.number().int().min(1).max(5).default(3),
}).strict();

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/resonate",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Memory in the Margin: surface 0-3 high-signal personal matches for what is being read",
  request: { body: openApiJsonRequestBody(resonateRequest) },
  responses: structuredOkResponses(
    z.object({
      items: z.array(
        z.object({
          kind: z.enum(["highlight", "bookmark", "note", "writing", "journal", "link", "book", "quote"]),
          id: z.string(),
          document_id: z.string(),
          title: z.string(),
          snippet: z.string(),
          score: z.number().min(0).max(1),
          relation: z.enum(["tension", "example", "mechanism", "reflection"]).nullable(),
          item_key: z.string(),
          annotation: z.boolean().optional(),
        }),
      ),
      silent: z.boolean(),
      model: z.string(),
    }),
  ),
});

app.post("/resonate", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const input = await body(c, resonateRequest);
  return ok(c, await resonateWithPage(c.env, input));
});

const modelsResponse = z.object({
  embedding_model: z.string(),
  embedding_version: z.string(),
  classifier_model: z.string(),
  synthesis_model: z.string(),
  synthesis_provider: z.string(),
  synthesis_configured: z.boolean(),
  workers_ai_configured: z.boolean(),
  decision_model: z.string(),
  index: z.object({
    indexed: count,
    eligible: count,
    classified: count,
    last_updated_at: z.string().nullable(),
    by_kind: z.record(z.string(), count),
  }),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/models",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Configured hybrid intelligence models and private semantic index status",
  responses: structuredOkResponses(modelsResponse),
});

app.get("/models", async (c) => {
  c.header("Cache-Control", "private, no-store");
  return ok(c, await semanticStatus(c.env));
});

const indexRequest = z.object({
  limit: z.number().int().min(1).max(40).default(20),
}).strict().optional();

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/index",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Incrementally index private notes, writing, journal, highlights, bookmarks, links, and books",
  request: { body: openApiJsonRequestBody(indexRequest) },
  responses: structuredOkResponses(
    z.object({
      indexed: count,
      classified: count,
      pruned: count,
      remaining: count,
      status: modelsResponse,
    }),
  ),
});

app.post("/index", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const raw = await c.req.text();
  let parsed: { limit?: number } | undefined;
  if (raw.trim()) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return fail(c, 400, "Invalid JSON body");
    }
    parsed = parse(indexRequest, json);
  }
  const result = await syncSemanticIndex(c.env, { limit: parsed?.limit ?? 20, classify: true });
  const status = await semanticStatus(c.env);
  return ok(c, { ...result, status });
});

export default app;
