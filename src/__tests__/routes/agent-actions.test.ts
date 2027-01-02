import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import { testD1 } from "../helpers/d1";
import intelligence from "../../routes/intelligence";
import { createClientToken } from "../../services/client-tokens";
import {
  AGENT_CONTROL_MODEL,
  AGENT_FAST_MODEL,
} from "../../services/os-agent";
import {
  executeActionPlan,
  invokeAgentTool,
  saveActionPlan,
  toolSpecsForScope,
  undoActionPlan,
  type AgentActionStep,
  type AgentEvidenceBucket,
  type AgentScope,
} from "../../services/os-actions";

function setup() {
  const { db, DB } = testD1({ migrations: "all" });
  const env = {
    DB,
    API_TOKEN: "owner-secret",
    SITE_TOKEN: "site-secret",
    OS_TOKEN_PASS_KEY: "token-pass-secret",
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/intelligence", intelligence);

  const req = (path: string, opts?: { method?: string; body?: unknown; token?: string }) =>
    app.request(`/v1/intelligence${path}`, {
      method: opts?.method ?? (opts?.body !== undefined ? "POST" : "GET"),
      headers: {
        Authorization: `Bearer ${opts?.token ?? "owner-secret"}`,
        "Content-Type": "application/json",
      },
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }, env);

  return { env, db, req };
}

function emptyBucket(): AgentEvidenceBucket {
  return { citations: [], links: [], photos: [], days: [], open_targets: [] };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Unified OS Action Layer & Tool-Calling Agent", () => {
  it("refuses SITE_TOKEN and scoped capture tokens with 403 on agent and action endpoints", async () => {
    const { env, req } = setup();
    const { token: extToken } = await createClientToken(env, { name: "Chrome Test" });

    for (const badToken of ["site-secret", extToken]) {
      expect((await req("/agent", { body: { prompt: "hi" }, token: badToken })).status).toBe(403);
      expect((await req("/actions", { token: badToken })).status).toBe(403);
      expect((await req("/actions/abc/execute", { body: {}, token: badToken })).status).toBe(403);
      expect((await req("/actions/abc/undo", { body: {}, token: badToken })).status).toBe(403);
      expect((await req("/actions/abc/cancel", { body: {}, token: badToken })).status).toBe(403);
    }
  });

  it("never exposes publish tools and gates journal/money strictly on scope", () => {
    const base = toolSpecsForScope({
      sources: new Set(["notes", "articles", "library", "training", "places", "health"]),
      journal: false,
      money: false,
      tz: "America/New_York",
    }).map((t) => t.function.name);

    expect(base).not.toContain("create_journal_entry");
    expect(base.some((n) => /publish/i.test(n))).toBe(false);

    const withJournal = toolSpecsForScope({
      sources: new Set(["notes", "articles"]),
      journal: true,
      money: true,
      tz: "America/New_York",
    }).map((t) => t.function.name);
    expect(withJournal).toContain("create_journal_entry");
  });

  it("runs a multi-step agent loop with read + propose-only writes (zero DB mutation before confirm)", async () => {
    const { db, req } = setup();
    const now = "2026-12-30T10:00:00.000Z";
    db.prepare(
      "INSERT INTO documents (id, kind, folder, title, slug, body, visibility, status, created_at, updated_at, version) VALUES (?, 'link', '', ?, ?, ?, 'private', NULL, ?, ?, 1)",
    ).run("link-1", "On Agency", "on-agency", "Essay body", now, now);
    db.prepare(
      "INSERT INTO links (document_id, url, site, excerpt, reading_minutes) VALUES (?, ?, ?, ?, ?)",
    ).run("link-1", "https://example.com/agency", "example.com", "Short excerpt", 6);
    db.prepare(
      "INSERT INTO highlights (id, document_id, text, kind, created_at, updated_at) VALUES (?, ?, ?, 'highlight', ?, ?)",
    ).run("hl-1", "link-1", "Agency is the habit of noticing your choices.", now, now);

    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push(payload);
      const step = calls.length;
      if (step === 1) {
        return Response.json({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "tc1", type: "function", function: { name: "list_links", arguments: JSON.stringify({ unread_only: true }) } }],
            },
          }],
        });
      }
      if (step === 2) {
        return Response.json({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc2",
                  type: "function",
                  function: {
                    name: "create_draft",
                    arguments: JSON.stringify({ title: "Agency notes", body: "My initial reflection.", source_highlight_ids: ["hl-1"] }),
                  },
                },
                {
                  id: "tc3",
                  type: "function",
                  function: {
                    name: "update_link",
                    arguments: JSON.stringify({ id: "link-1", read: true, tags: ["agency"] }),
                  },
                },
              ],
            },
          }],
        });
      }
      return Response.json({
        choices: [{
          message: {
            role: "assistant",
            content: "I queued a private draft attaching your highlight and marked “On Agency” read for your confirmation.",
          },
        }],
      });
    }));

    const res = await req("/agent", {
      body: { prompt: "Draft something on agency from my Inbox and mark the essay read", tier: "control", tz: "America/New_York" },
    });
    expect(res.status).toBe(200);
    const data = await res.json<{
      model: string;
      provider: string;
      plan: { id: string; status: string; steps: AgentActionStep[] };
      tools_used: { name: string; kind: string }[];
    }>();

    expect(data.model).toBe(AGENT_CONTROL_MODEL);
    expect(data.provider).toBe("token-pass");
    expect(calls.every((c) => (c.providerOptions as { gateway?: { only?: string[] } })?.gateway?.only?.[0] === "token-pass")).toBe(true);
    expect(data.plan.status).toBe("proposed");
    expect(data.plan.steps).toHaveLength(2);

    // Zero mutation before confirm!
    const draftsBefore = db.prepare("SELECT count(*) AS n FROM documents WHERE kind = 'writing'").get() as { n: number };
    const linkBefore = db.prepare("SELECT read_at FROM links WHERE document_id = 'link-1'").get() as { read_at: string | null };
    expect(draftsBefore.n).toBe(0);
    expect(linkBefore.read_at).toBeNull();

    // Partial execute: confirm only step 1 (create_draft)
    const execRes = await req(`/actions/${data.plan.id}/execute`, {
      body: { step_ids: [data.plan.steps[0].id] },
    });
    expect(execRes.status).toBe(200);
    const execData = await execRes.json<{ plan: { status: string; steps: AgentActionStep[] }; can_undo: boolean }>();
    expect(execData.plan.status).toBe("partial");
    expect(execData.can_undo).toBe(true);

    const draftAfter = db.prepare("SELECT visibility, status, body FROM documents WHERE kind = 'writing'").get() as { visibility: string; status: string; body: string };
    expect(draftAfter.visibility).toBe("private");
    expect(draftAfter.status).toBe("draft");
    expect(draftAfter.body).toContain("Agency is the habit of noticing your choices.");

    const linkAfterPartial = db.prepare("SELECT read_at FROM links WHERE document_id = 'link-1'").get() as { read_at: string | null };
    expect(linkAfterPartial.read_at).toBeNull();

    // Undo cleanly removes the created draft
    const undoRes = await req(`/actions/${data.plan.id}/undo`, { body: {} });
    expect(undoRes.status).toBe(200);
    const draftsUndone = db.prepare("SELECT count(*) AS n FROM documents WHERE kind = 'writing' AND deleted_at IS NULL").get() as { n: number };
    expect(draftsUndone.n).toBe(0);
  });

  it("falls back once from control model to DeepSeek Flash on 502 while staying on Token Pass", async () => {
    const { req } = setup();
    const seenModels: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { model: string; providerOptions?: { gateway?: { only?: string[] } } };
      expect(payload.providerOptions?.gateway?.only).toEqual(["token-pass"]);
      seenModels.push(payload.model);
      if (payload.model === AGENT_CONTROL_MODEL) {
        return new Response("upstream error", { status: 502 });
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "Fallback worked." } }] });
    }));

    const res = await req("/agent", { body: { prompt: "Summarize", tier: "control" } });
    expect(res.status).toBe(200);
    const data = await res.json<{ model: string; answer: string }>();
    expect(seenModels).toEqual([AGENT_CONTROL_MODEL, AGENT_FAST_MODEL]);
    expect(data.model).toBe(AGENT_FAST_MODEL);
    expect(data.answer).toBe("Fallback worked.");
  });

  it("executes and cleanly undoes write tools across OS spaces, enforcing journal opt-in", async () => {
    const { env, db } = setup();
    const now = "2026-12-30T10:00:00.000Z";

    // Seed fixtures
    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, created_at, updated_at, version) VALUES ('doc-1', 'note', 'Ideas', 'Existing Note', 'existing-note', 'Original body', 'private', ?, ?, 1)").run(now, now);
    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, created_at, updated_at, version) VALUES ('link-2', 'link', '', 'Saved Essay', 'saved-essay', 'Essay', 'private', ?, ?, 1)").run(now, now);
    db.prepare("INSERT INTO links (document_id, url, site, excerpt) VALUES ('link-2', 'https://example.com/2', 'example.com', 'Ex')").run();
    db.prepare("INSERT INTO highlights (id, document_id, text, kind, note, stance, created_at, updated_at) VALUES ('hl-2', 'link-2', 'Quote text', 'highlight', 'Old note', 'agree', ?, ?)").run(now, now);
    db.prepare("INSERT INTO training_routines (id, name, weekdays, exercises_json, position, created_at, updated_at) VALUES ('r-1', 'Day 1 · Upper', '', '[]', 0, ?, ?)").run(now, now);
    db.prepare("INSERT INTO shelf_items (id, type, title, status, rating, published, date_added, created_at, updated_at) VALUES (10, 'book', 'Dune', 'reading', 8, 0, ?, ?, ?)").run(now, now, now);
    db.prepare("INSERT INTO saved_places (id, name, kind, privacy, latitude, longitude, radius_m, created_at, updated_at) VALUES (5, 'Old Cafe', 'cafe', 'normal', 38.86, -77.05, 60, ?, ?)").run(now, now);
    db.prepare("INSERT INTO recipes (id, title, created_at, updated_at) VALUES ('rec-1', 'Momo', ?, ?)").run(now, now);

    // Journal blocked when scope.journal === false
    const noJournalScope: AgentScope = { sources: new Set(["notes"]), journal: false, money: false, tz: "UTC" };
    const blocked = await invokeAgentTool(env, "create_journal_entry", JSON.stringify({ body: "Secret" }), noJournalScope, emptyBucket(), []);
    expect(blocked.output).toContain("Permission denied");

    // Propose all tools with journal enabled
    const scope: AgentScope = {
      sources: new Set(["notes", "articles", "library", "training", "places", "health"]),
      journal: true,
      money: false,
      tz: "UTC",
    };
    const steps: AgentActionStep[] = [];
    const calls: [string, Record<string, unknown>][] = [
      ["create_note", { title: "New Note", body: "Hello world" }],
      ["append_to_document", { id: "doc-1", text: "Extra line", heading: "More" }],
      ["update_link", { id: "link-2", read: true, starred: true, note: "Great" }],
      ["update_highlight", { id: "hl-2", stance: "disagree", note: "Wait no" }],
      ["create_journal_entry", { body: "Quiet evening.", mood: "good" }],
      ["add_routine_exercise", { routine_name: "Upper", exercise: "Pull-up", sets: 3, reps: 8 }],
      ["pick_today_workout", { day: "2026-12-30", routine_id: "r-1" }],
      ["log_workout_set", { day: "2026-12-30", exercise: "Pull-up", set_number: 1, reps: 8, weight: 0, unit: "lb" }],
      ["add_library_item", { type: "book", title: "Private Book", author: "Anon" }],
      ["update_library_item", { id: 10, status: "completed", rating: 9 }],
      ["save_or_rename_place", { saved_place_id: 5, name: "Compass Coffee", kind: "cafe" }],
      ["log_cooked_recipe", { recipe_id: "rec-1", cooked_on: "2026-12-30", rating: 5 }],
      ["record_practice", { day: "2026-12-30", mark: "spoken", goals: { minutes: 45 } }],
    ];
    for (const [tool, args] of calls) {
      const res = await invokeAgentTool(env, tool, JSON.stringify(args), scope, emptyBucket(), steps);
      expect(res.trace?.kind).toBe("write");
    }
    expect(steps).toHaveLength(calls.length);

    const plan = await saveActionPlan(env, { prompt: "Test all", model: AGENT_CONTROL_MODEL, steps });
    const exec = await executeActionPlan(env, plan.id);
    expect(exec.plan.status).toBe("executed");
    expect(exec.can_undo).toBe(true);

    // Spot-check mutations
    expect((db.prepare("SELECT body FROM documents WHERE id = 'doc-1'").get() as { body: string }).body).toContain("## More");
    expect((db.prepare("SELECT read_at FROM links WHERE document_id = 'link-2'").get() as { read_at: string | null }).read_at).not.toBeNull();
    expect((db.prepare("SELECT stance, note FROM highlights WHERE id = 'hl-2'").get() as { stance: string; note: string })).toEqual({ stance: "disagree", note: "Wait no" });
    expect((db.prepare("SELECT count(*) AS n FROM documents WHERE kind = 'journal' AND deleted_at IS NULL").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT exercises_json FROM training_routines WHERE id = 'r-1'").get() as { exercises_json: string }).exercises_json).toContain("Pull-up");
    expect((db.prepare("SELECT routine_id FROM training_picks WHERE day = '2026-12-30'").get() as { routine_id: string }).routine_id).toBe("r-1");
    expect((db.prepare("SELECT count(*) AS n FROM training_sets WHERE day = '2026-12-30'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT published FROM shelf_items WHERE title = 'Private Book'").get() as { published: number }).published).toBe(0);
    expect((db.prepare("SELECT status, rating, published FROM shelf_items WHERE id = 10").get() as { status: string; rating: number; published: number })).toEqual({ status: "completed", rating: 9, published: 0 });
    expect((db.prepare("SELECT name FROM saved_places WHERE id = 5").get() as { name: string }).name).toBe("Compass Coffee");
    expect((db.prepare("SELECT count(*) AS n FROM recipe_log WHERE recipe_id = 'rec-1'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT count(*) AS n FROM practice_marks WHERE day = '2026-12-30' AND kind = 'spoken'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT minutes FROM practice_goals WHERE id = 1").get() as { minutes: number }).minutes).toBe(45);

    // Undo everything in reverse order
    const undone = await undoActionPlan(env, plan.id);
    expect(undone.plan.status).toBe("undone");

    expect((db.prepare("SELECT body FROM documents WHERE id = 'doc-1'").get() as { body: string }).body).toBe("Original body");
    expect((db.prepare("SELECT read_at FROM links WHERE document_id = 'link-2'").get() as { read_at: string | null }).read_at).toBeNull();
    expect((db.prepare("SELECT stance, note FROM highlights WHERE id = 'hl-2'").get() as { stance: string; note: string })).toEqual({ stance: "agree", note: "Old note" });
    expect((db.prepare("SELECT count(*) AS n FROM documents WHERE kind = 'journal' AND deleted_at IS NULL").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT exercises_json FROM training_routines WHERE id = 'r-1'").get() as { exercises_json: string }).exercises_json).toBe("[]");
    expect(db.prepare("SELECT routine_id FROM training_picks WHERE day = '2026-12-30'").get()).toBeUndefined();
    expect((db.prepare("SELECT count(*) AS n FROM training_sets WHERE day = '2026-12-30'").get() as { n: number }).n).toBe(0);
    expect(db.prepare("SELECT id FROM shelf_items WHERE title = 'Private Book'").get()).toBeUndefined();
    expect((db.prepare("SELECT status, rating FROM shelf_items WHERE id = 10").get() as { status: string; rating: number })).toEqual({ status: "reading", rating: 8 });
    expect((db.prepare("SELECT name FROM saved_places WHERE id = 5").get() as { name: string }).name).toBe("Old Cafe");
    expect((db.prepare("SELECT count(*) AS n FROM recipe_log WHERE recipe_id = 'rec-1'").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT count(*) AS n FROM practice_marks WHERE day = '2026-12-30'").get() as { n: number }).n).toBe(0);
    expect(db.prepare("SELECT minutes FROM practice_goals WHERE id = 1").get()).toBeUndefined();
  });
});
