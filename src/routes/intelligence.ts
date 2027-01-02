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
import { ideaThreads } from "../services/idea-threads";
import { resonateWithPage } from "../services/resonate";
import { writingPassages } from "../services/writing-signal";
import { isScopedClientToken } from "../middleware/auth";
import { runOsAgent } from "../services/os-agent";
import { cancelActionPlan, executeActionPlan, listActionPlans, undoActionPlan } from "../services/os-actions";
import { actOnProposal, dismissProposal, listSpecialistProposals, maybeRunSpecialists, undoProposal } from "../services/specialists";
import { DocumentError } from "../services/documents";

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
      thread: z
        .object({
          id: z.string(),
          title: z.string(),
          source_count: count,
          passage_count: count,
          status: z.enum(["unwritten", "in_draft", "written"]),
          has_tension: z.boolean(),
          highlight_ids: z.array(z.string()),
        })
        .optional(),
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
          stance: z.string().nullable().optional(),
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
      threads: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          question: z.string(),
          status: z.enum(["unwritten", "in_draft", "written"]),
          has_tension: z.boolean(),
          source_count: count,
          passage_count: count,
        }),
      ).optional(),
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
  agent_model: z.string().optional(),
  deep_model: z.string().optional(),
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

const threadsQuery = z.object({
  status: z.enum(["all", "unwritten", "in_draft", "written"]).default("all"),
  tension: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(24).default(12),
});

const ideaThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  question: z.string(),
  status: z.enum(["unwritten", "in_draft", "written"]),
  has_tension: z.boolean(),
  source_count: count,
  passage_count: count,
  span_days: count,
  earliest_at: z.string(),
  latest_at: z.string(),
  stances: z.object({ agree: count, disagree: count, question: count, evidence: count }),
  shared_terms: z.array(z.string()),
  label_source: z.enum(["algorithm", "token-pass"]),
  linked_writing: z.object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
    match_kind: z.enum(["linked", "semantic"]),
    similarity: z.number().optional(),
  }).nullable(),
  passages: z.array(
    z.object({
      id: z.string(),
      document_id: z.string(),
      title: z.string(),
      source_kind: z.enum(["book", "link", "note"]),
      site: z.string().nullable(),
      text: z.string(),
      note: z.string().nullable(),
      stance: z.string().nullable(),
      created_at: z.string(),
      similarity: z.number(),
    }),
  ),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/threads",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Recurring cross-source idea threads clustered from private embeddings, with unwritten status and stance tension",
  request: { query: threadsQuery },
  responses: structuredOkResponses(
    z.object({
      threads: z.array(ideaThreadSchema),
      summary: z.object({
        total: count,
        unwritten: count,
        in_draft: count,
        written: count,
        with_tension: count,
        indexed_highlights: count,
      }),
      model: z.string(),
    }),
  ),
});

app.get("/threads", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const { status, tension, limit } = parse(threadsQuery, c.req.query());
  return ok(c, await ideaThreads(c.env, {
    status,
    tension: tension === "true" ? true : undefined,
    limit,
    label: true,
  }));
});

// ---- Unified OS Action Layer & Tool-Calling Agent ----

const openTargetSchema = z.object({
  space: z.string(),
  item_id: z.string().optional(),
  date: z.string().optional(),
  label: z.string(),
});

const actionStepSchema = z.object({
  id: z.string(),
  tool: z.string(),
  space: z.string(),
  title: z.string(),
  detail: z.string(),
  scope_label: z.string(),
  reversible: z.boolean(),
  args: z.record(z.string(), z.unknown()),
  status: z.enum(["proposed", "done", "failed", "skipped", "undone"]),
  result_id: z.string().optional(),
  error: z.string().optional(),
  open_target: openTargetSchema.optional(),
});

const actionPlanSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  model: z.string(),
  status: z.enum(["proposed", "executed", "partial", "undone", "cancelled"]),
  steps: z.array(actionStepSchema),
  created_at: z.string(),
  executed_at: z.string().nullable(),
  undone_at: z.string().nullable(),
});

const agentRequest = z.object({
  prompt: z.string().trim().min(1).max(2000),
  history: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(4000),
  })).max(16).optional(),
  tier: z.enum(["control", "fast", "deep"]).default("control"),
  tz: z.string().min(1).max(80).optional(),
  sources: z.array(z.string().min(1).max(40)).max(20).optional(),
  journal: z.boolean().default(false),
  money: z.boolean().default(false),
  page_context: pageContextSchema.optional(),
}).strict();

const agentResponse = z.object({
  answer: z.string(),
  model: z.string(),
  tier: z.enum(["control", "fast", "deep"]),
  provider: z.enum(["token-pass"]),
  tools_used: z.array(z.object({
    name: z.string(),
    kind: z.enum(["read", "write", "navigate"]),
    summary: z.string(),
  })),
  plan: actionPlanSchema.nullable(),
  open_targets: z.array(openTargetSchema),
  citations: z.array(z.object({
    index: z.number().int().positive(),
    kind: z.string(),
    id: z.string(),
    title: z.string(),
    document_id: z.string().optional(),
  })),
  links: z.array(z.object({
    id: z.string(),
    title: z.string(),
    site: z.string().nullable(),
    excerpt: z.string(),
  })),
  photos: z.array(z.object({
    id: z.number().int(),
    title: z.string().nullable(),
    location: z.string().nullable(),
    description: z.string().nullable(),
    shot_at: z.string().nullable(),
    thumb_url: z.string().nullable(),
  })),
  days: z.array(z.object({
    date: z.string(),
    label: z.string(),
  })),
});

const actionIdParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const executeBody = z.object({
  step_ids: z.array(z.string().min(1).max(64)).max(32).optional(),
}).strict().optional();

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/agent",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Run the multi-space tool-calling OS agent (read-only during planning; writes become reviewable plans)",
  request: { body: openApiJsonRequestBody(agentRequest) },
  responses: structuredOkResponses(agentResponse),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/actions",
  tags: ["Practice"],
  security: authSecurity,
  summary: "List recent proposed, executed, and undone agent action plans",
  responses: structuredOkResponses(z.object({ plans: z.array(actionPlanSchema) })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/actions/{id}/execute",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Confirm and execute selected steps of a proposed agent action plan",
  request: { params: actionIdParams, body: openApiJsonRequestBody(executeBody) },
  responses: structuredOkResponses(z.object({
    plan: actionPlanSchema,
    affected_spaces: z.array(z.string()),
    can_undo: z.boolean(),
    open_target: openTargetSchema.nullable(),
  })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/actions/{id}/undo",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Revert executed steps of an agent action plan in reverse order",
  request: { params: actionIdParams },
  responses: structuredOkResponses(z.object({
    plan: actionPlanSchema,
    affected_spaces: z.array(z.string()),
  })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/actions/{id}/cancel",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Cancel a proposed agent action plan",
  request: { params: actionIdParams },
  responses: structuredOkResponses(z.object({ plan: actionPlanSchema })),
});

app.post("/agent", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot run the OS control agent");
  }
  const input = await body(c, agentRequest);
  if (input.tz) {
    try { dayInZone(input.tz); } catch { return fail(c, 400, "Unknown time zone"); }
  }
  try {
    return ok(c, await runOsAgent(c.env, input));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Agent unavailable";
    if (/not configured/i.test(msg)) return fail(c, 503, msg);
    return fail(c, 502, msg);
  }
});

app.get("/actions", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot read OS action plans");
  }
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 20, 1), 50);
  return ok(c, { plans: await listActionPlans(c.env, limit) });
});

app.post("/actions/:id/execute", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot execute OS action plans");
  }
  const { id } = parse(actionIdParams, c.req.param());
  let stepIds: string[] | undefined;
  const raw = await c.req.text();
  if (raw.trim()) {
    let json: unknown;
    try { json = JSON.parse(raw); } catch { return fail(c, 400, "Invalid JSON body"); }
    stepIds = parse(executeBody, json)?.step_ids;
  }
  try {
    return ok(c, await executeActionPlan(c.env, id, stepIds));
  } catch (err) {
    if (err instanceof DocumentError) return fail(c, err.status, err.message);
    throw err;
  }
});

app.post("/actions/:id/undo", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot undo OS action plans");
  }
  const { id } = parse(actionIdParams, c.req.param());
  try {
    return ok(c, await undoActionPlan(c.env, id));
  } catch (err) {
    if (err instanceof DocumentError) return fail(c, err.status, err.message);
    throw err;
  }
});

app.post("/actions/:id/cancel", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot cancel OS action plans");
  }
  const { id } = parse(actionIdParams, c.req.param());
  try {
    return ok(c, await cancelActionPlan(c.env, id));
  } catch (err) {
    if (err instanceof DocumentError) return fail(c, err.status, err.message);
    throw err;
  }
});

// ---- Quiet Background Specialist Proposals ----

const proposalSchema = z.object({
  id: z.string(),
  specialist: z.enum(["inbox_decay", "places_unnamed", "idea_threads", "body_baseline", "money_baseline"]),
  fingerprint: z.string(),
  priority: z.number().int(),
  title: z.string(),
  detail: z.string(),
  scope_label: z.string(),
  space: z.string(),
  plan_id: z.string().nullable(),
  plan: actionPlanSchema.nullable(),
  payload: z.record(z.string(), z.unknown()).nullable(),
  open_target: openTargetSchema.nullable(),
  status: z.enum(["pending", "acted", "dismissed", "expired", "undone"]),
  created_at: z.string(),
  updated_at: z.string(),
  acted_at: z.string().nullable(),
  dismissed_at: z.string().nullable(),
  snooze_until: z.string().nullable(),
});

const outcomeSchema = z.object({
  specialist: z.string(),
  pending: count,
  acted: count,
  dismissed: count,
  undone: count,
  expired: count,
  acceptance_rate: z.number().min(0).max(1).nullable(),
  last_run_at: z.string().nullable(),
  last_status: z.string().nullable(),
});

const proposalListSchema = z.object({
  proposals: z.array(proposalSchema),
  outcomes: z.array(outcomeSchema),
  last_run_at: z.string().nullable(),
});

const runSpecialistsBody = z.object({
  force: z.boolean().default(true),
  tz: z.string().min(1).max(80).optional(),
}).strict().optional();

const actProposalBody = z.object({
  step_ids: z.array(z.string().min(1).max(64)).max(32).optional(),
  name: z.string().trim().min(1).max(160).optional(),
  kind: z.enum(["home", "work", "school", "gym", "cafe", "restaurant", "park", "other", "hidden"]).optional(),
  privacy: z.enum(["normal", "sensitive", "hidden"]).optional(),
}).strict().optional();

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/intelligence/proposals",
  tags: ["Practice"],
  security: authSecurity,
  summary: "List active quiet specialist proposals and acceptance outcomes (money omitted unless ?money=1)",
  request: { query: z.object({ money: z.string().optional() }) },
  responses: structuredOkResponses(proposalListSchema),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/proposals/run",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Run quiet zero-LLM specialist detectors and return refreshed proposals",
  request: { body: openApiJsonRequestBody(runSpecialistsBody) },
  responses: structuredOkResponses(z.object({
    skipped: z.boolean(),
    results: z.record(z.string(), z.string()),
    proposals: z.array(proposalSchema),
    outcomes: z.array(outcomeSchema),
    last_run_at: z.string().nullable(),
  })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/proposals/{id}/act",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Confirm/act on a quiet specialist proposal (executes linked action plan or names unnamed place cluster)",
  request: { params: actionIdParams, body: openApiJsonRequestBody(actProposalBody) },
  responses: structuredOkResponses(z.object({
    proposal: proposalSchema,
    plan: actionPlanSchema.nullable(),
    affected_spaces: z.array(z.string()),
    can_undo: z.boolean(),
  })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/proposals/{id}/dismiss",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Dismiss a specialist proposal and snooze the same fingerprint",
  request: { params: actionIdParams },
  responses: structuredOkResponses(z.object({ proposal: proposalSchema })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/intelligence/proposals/{id}/undo",
  tags: ["Practice"],
  security: authSecurity,
  summary: "Revert an acted specialist proposal",
  request: { params: actionIdParams },
  responses: structuredOkResponses(z.object({
    proposal: proposalSchema,
    plan: actionPlanSchema.nullable(),
    affected_spaces: z.array(z.string()),
  })),
});

app.get("/proposals", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot read specialist proposals");
  }
  const includeMoney = c.req.query("money") === "1" || c.req.query("money") === "true";
  return ok(c, await listSpecialistProposals(c.env, { includeMoney }));
});

app.post("/proposals/run", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot run specialist detectors");
  }
  let force = true;
  let tz: string | undefined;
  const raw = await c.req.text();
  if (raw.trim()) {
    let json: unknown;
    try { json = JSON.parse(raw); } catch { return fail(c, 400, "Invalid JSON body"); }
    const parsed = parse(runSpecialistsBody, json);
    if (parsed) { force = parsed.force; tz = parsed.tz; }
  }
  const run = await maybeRunSpecialists(c.env, Date.now(), { force, tz });
  const includeMoney = c.req.query("money") === "1" || c.req.query("money") === "true";
  const listed = await listSpecialistProposals(c.env, { includeMoney });
  return ok(c, { ...run, ...listed });
});

app.post("/proposals/:id/act", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot act on specialist proposals");
  }
  const { id } = parse(actionIdParams, c.req.param());
  let parsed: { step_ids?: string[]; name?: string; kind?: string; privacy?: string } = {};
  const raw = await c.req.text();
  if (raw.trim()) {
    let json: unknown;
    try { json = JSON.parse(raw); } catch { return fail(c, 400, "Invalid JSON body"); }
    parsed = parse(actProposalBody, json) ?? {};
  }
  try {
    return ok(c, await actOnProposal(c.env, id, parsed));
  } catch (err) {
    if (err instanceof DocumentError) return fail(c, err.status, err.message);
    throw err;
  }
});

app.post("/proposals/:id/dismiss", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot dismiss specialist proposals");
  }
  const { id } = parse(actionIdParams, c.req.param());
  try {
    return ok(c, await dismissProposal(c.env, id));
  } catch (err) {
    if (err instanceof DocumentError) return fail(c, err.status, err.message);
    throw err;
  }
});

app.post("/proposals/:id/undo", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) {
    return fail(c, 403, "Scoped capture tokens cannot undo specialist proposals");
  }
  const { id } = parse(actionIdParams, c.req.param());
  try {
    return ok(c, await undoProposal(c.env, id));
  } catch (err) {
    if (err instanceof DocumentError) return fail(c, err.status, err.message);
    throw err;
  }
});

export default app;
