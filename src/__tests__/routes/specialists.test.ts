import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import { testD1 } from "../helpers/d1";
import intelligence from "../../routes/intelligence";
import { createClientToken } from "../../services/client-tokens";
import { pack } from "../../services/discover/features";
import {
  actOnProposal,
  dismissProposal,
  listSpecialistProposals,
  maybeRunSpecialists,
  undoProposal,
  type SpecialistOutcome,
  type SpecialistProposal,
} from "../../services/specialists";

const NOW = Date.parse("2027-01-02T15:00:00.000Z");
const DAY_MS = 86_400_000;

function setup() {
  const { db, DB } = testD1({ migrations: "all" });
  const env = {
    DB,
    API_TOKEN: "owner-secret",
    SITE_TOKEN: "site-secret",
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

function unitVec(seed: number): string {
  const v = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : i === 1 ? seed : 0));
  return pack(v);
}

describe("Quiet Background Specialist Agents", () => {
  it("refuses SITE_TOKEN and scoped capture tokens with 403 on all proposal endpoints", async () => {
    const { env, req } = setup();
    const { token: extToken } = await createClientToken(env, { name: "Chrome Test" });

    for (const badToken of ["site-secret", extToken]) {
      expect((await req("/proposals", { token: badToken })).status).toBe(403);
      expect((await req("/proposals/run", { body: { force: true }, token: badToken })).status).toBe(403);
      expect((await req("/proposals/p1/act", { body: {}, token: badToken })).status).toBe(403);
      expect((await req("/proposals/p1/dismiss", { body: {}, token: badToken })).status).toBe(403);
      expect((await req("/proposals/p1/undo", { body: {}, token: badToken })).status).toBe(403);
    }
  });

  it("stays silent by default on empty or normal data and respects 6h throttle", async () => {
    const { env } = setup();
    const first = await maybeRunSpecialists(env, NOW, { force: false });
    expect(first.skipped).toBe(false);
    expect(Object.values(first.results).every((v) => v === "silent")).toBe(true);

    const listed = await listSpecialistProposals(env, { includeMoney: true });
    expect(listed.proposals).toEqual([]);

    const throttled = await maybeRunSpecialists(env, NOW + 60_000, { force: false });
    expect(throttled.skipped).toBe(true);
  });

  it("detects untouched Inbox decay, supports partial confirm + undo, and auto-expires when resolved", async () => {
    const { env, db } = setup();
    const oldIso = new Date(NOW - 60 * DAY_MS).toISOString();

    for (let i = 1; i <= 4; i++) {
      db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, created_at, updated_at, version) VALUES (?, 'link', '', ?, ?, 'body', 'private', ?, ?, 1)")
        .run(`old-${i}`, `Old Essay ${i}`, `old-essay-${i}`, oldIso, oldIso);
      db.prepare("INSERT INTO links (document_id, url, site, excerpt) VALUES (?, ?, 'example.com', 'ex')")
        .run(`old-${i}`, `https://example.com/${i}`);
    }
    // Starred link should be excluded
    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, frontmatter_json, visibility, created_at, updated_at, version) VALUES ('star-1', 'link', '', 'Starred', 'starred', 'body', ?, 'private', ?, ?, 1)")
      .run(JSON.stringify({ starred_at: oldIso }), oldIso, oldIso);
    db.prepare("INSERT INTO links (document_id, url, site) VALUES ('star-1', 'https://example.com/star', 'example.com')").run();
    // Highlighted link should be excluded
    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, created_at, updated_at, version) VALUES ('hl-link', 'link', '', 'Highlighted', 'highlighted', 'body', 'private', ?, ?, 1)")
      .run(oldIso, oldIso);
    db.prepare("INSERT INTO links (document_id, url, site) VALUES ('hl-link', 'https://example.com/hl', 'example.com')").run();
    db.prepare("INSERT INTO highlights (id, document_id, text, kind, created_at, updated_at) VALUES ('h1', 'hl-link', 'Keep me', 'highlight', ?, ?)").run(oldIso, oldIso);

    const run = await maybeRunSpecialists(env, NOW, { force: true });
    expect(run.results.inbox_decay).toBe("proposed");

    const { proposals } = await listSpecialistProposals(env);
    const p = proposals.find((x) => x.specialist === "inbox_decay")!;
    expect(p).toBeDefined();
    expect(p.plan?.steps).toHaveLength(4);
    expect(p.title).toContain("4 untouched");

    // Partial confirm (first 2 only)
    const chosen = p.plan!.steps.slice(0, 2).map((s) => s.id);
    const acted = await actOnProposal(env, p.id, { step_ids: chosen }, new Date(NOW));
    expect(acted.proposal.status).toBe("acted");
    expect(acted.can_undo).toBe(true);

    const archivedCount = (db.prepare("SELECT count(*) AS n FROM links WHERE read_at IS NOT NULL").get() as { n: number }).n;
    expect(archivedCount).toBe(2);

    // Undo restores all links back to unread
    const undone = await undoProposal(env, p.id, new Date(NOW));
    expect(undone.proposal.status).toBe("undone");
    expect((db.prepare("SELECT count(*) AS n FROM links WHERE read_at IS NOT NULL").get() as { n: number }).n).toBe(0);

    // Resolve externally -> next run auto-expires any new pending proposal
    await maybeRunSpecialists(env, NOW + 1000, { force: true });
    db.prepare("UPDATE links SET read_at = ? WHERE document_id LIKE 'old-%'").run(new Date(NOW).toISOString());
    const afterResolve = await maybeRunSpecialists(env, NOW + 2000, { force: true });
    expect(afterResolve.results.inbox_decay).toBe("silent");
    const expired = db.prepare("SELECT count(*) AS n FROM specialist_proposals WHERE specialist = 'inbox_decay' AND status = 'expired'").get() as { n: number };
    expect(expired.n).toBe(1);
  });

  it("proposes naming a frequent unnamed place cluster and cleanly reverts both saved_places and place_names on undo", async () => {
    const { env, db } = setup();
    for (let i = 0; i < 6; i++) {
      const arrived = new Date(NOW - (i + 1) * DAY_MS).toISOString();
      const departed = new Date(NOW - (i + 1) * DAY_MS + 45 * 60_000).toISOString();
      db.prepare(
        "INSERT INTO visits (latitude, longitude, arrived_at, departed_at, place, city, country, source, source_key, created_at) VALUES (38.8612, -77.0541, ?, ?, NULL, 'Arlington', 'United States', 'ios_visit', ?, ?)",
      ).run(arrived, departed, `v-${i}`, arrived);
    }

    const run = await maybeRunSpecialists(env, NOW, { force: true });
    expect(run.results.places_unnamed).toBe("proposed");

    const p = (await listSpecialistProposals(env)).proposals.find((x) => x.specialist === "places_unnamed")!;
    expect(p).toBeDefined();
    expect(p.title).toContain("Arlington");

    const acted = await actOnProposal(env, p.id, { name: "Compass Coffee", kind: "cafe" }, new Date(NOW));
    expect(acted.proposal.status).toBe("acted");
    expect((db.prepare("SELECT name FROM saved_places WHERE name = 'Compass Coffee'").get() as { name: string } | undefined)?.name).toBe("Compass Coffee");
    expect((db.prepare("SELECT count(*) AS n FROM place_names WHERE name = 'Compass Coffee'").get() as { n: number }).n).toBeGreaterThanOrEqual(1);

    await undoProposal(env, p.id, new Date(NOW));
    expect(db.prepare("SELECT id FROM saved_places WHERE name = 'Compass Coffee'").get()).toBeUndefined();
    expect((db.prepare("SELECT count(*) AS n FROM place_names WHERE name = 'Compass Coffee'").get() as { n: number }).n).toBe(0);
  });

  it("proposes drafting an unwritten cross-source idea thread with stance tension and supports confirm + undo", async () => {
    const { env, db } = setup();
    const t0 = new Date(NOW - 30 * DAY_MS).toISOString();
    const t1 = new Date(NOW - 10 * DAY_MS).toISOString();

    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, created_at, updated_at, version) VALUES ('src-1', 'link', '', 'Essay One', 'essay-one', 'body', 'private', ?, ?, 1)").run(t0, t0);
    db.prepare("INSERT INTO links (document_id, url, site) VALUES ('src-1', 'https://a.example/1', 'a.example')").run();
    db.prepare("INSERT INTO documents (id, kind, folder, title, slug, body, visibility, created_at, updated_at, version) VALUES ('src-2', 'link', '', 'Essay Two', 'essay-two', 'body', 'private', ?, ?, 1)").run(t1, t1);
    db.prepare("INSERT INTO links (document_id, url, site) VALUES ('src-2', 'https://b.example/2', 'b.example')").run();

    const hls = [
      { id: "hl-a", doc: "src-1", text: "Ambition requires saying no to comfort every single morning.", stance: "agree", at: t0 },
      { id: "hl-b", doc: "src-2", text: "Relentless ambition erodes contentment and narrows attention.", stance: "disagree", at: t1 },
      { id: "hl-c", doc: "src-1", text: "Ambition without clear purpose becomes imitation of others.", stance: "question", at: t1 },
    ];
    for (const [idx, h] of hls.entries()) {
      db.prepare("INSERT INTO highlights (id, document_id, text, kind, stance, created_at, updated_at) VALUES (?, ?, ?, 'highlight', ?, ?, ?)")
        .run(h.id, h.doc, h.text, h.stance, h.at, h.at);
      db.prepare(
        "INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, updated_at) VALUES (?, 'highlight', ?, ?, ?, ?, ?, ?)",
      ).run(`hl:${h.id}`, h.id, h.doc, "Essay", `hash-${idx}`, unitVec(0.01 * idx), h.at);
    }

    const run = await maybeRunSpecialists(env, NOW, { force: true });
    expect(run.results.idea_threads).toBe("proposed");

    const p = (await listSpecialistProposals(env)).proposals.find((x) => x.specialist === "idea_threads")!;
    expect(p).toBeDefined();
    expect(p.detail).toContain("tension");
    expect(p.plan?.steps[0]?.tool).toBe("create_draft");

    const acted = await actOnProposal(env, p.id, undefined, new Date(NOW));
    expect(acted.proposal.status).toBe("acted");
    const draft = db.prepare("SELECT visibility, status, body FROM documents WHERE kind = 'writing' AND deleted_at IS NULL").get() as { visibility: string; status: string; body: string };
    expect(draft.visibility).toBe("private");
    expect(draft.status).toBe("draft");
    expect(draft.body).toContain("Ambition requires saying no");

    await undoProposal(env, p.id, new Date(NOW));
    expect((db.prepare("SELECT count(*) AS n FROM documents WHERE kind = 'writing' AND deleted_at IS NULL").get() as { n: number }).n).toBe(0);
  });

  it("flags a multi-day WHOOP body baseline shift and stays silent when within normal range", async () => {
    const { env, db } = setup();
    for (let d = 25; d >= 4; d--) {
      const iso = new Date(NOW - d * DAY_MS).toISOString();
      db.prepare(
        "INSERT INTO whoop_recoveries (sleep_id, cycle_id, whoop_user_id, recovery_score, resting_heart_rate, hrv_rmssd_milliseconds, upstream_created_at, upstream_updated_at, synced_at, raw_json) VALUES (?, ?, 1, 78, 54, 70, ?, ?, ?, '{}')",
      ).run(`base-${d}`, d, iso, iso, iso);
    }
    // First 3 normal recent days -> silent
    for (let d = 2; d >= 0; d--) {
      const iso = new Date(NOW - d * DAY_MS).toISOString();
      db.prepare(
        "INSERT INTO whoop_recoveries (sleep_id, cycle_id, whoop_user_id, recovery_score, resting_heart_rate, hrv_rmssd_milliseconds, upstream_created_at, upstream_updated_at, synced_at, raw_json) VALUES (?, ?, 1, 76, 55, 68, ?, ?, ?, '{}')",
      ).run(`rec-${d}`, 100 + d, iso, iso, iso);
    }
    expect((await maybeRunSpecialists(env, NOW, { force: true })).results.body_baseline).toBe("silent");

    // Shift last 3 days sharply downward -> proposed
    db.prepare("UPDATE whoop_recoveries SET recovery_score = 46, resting_heart_rate = 62, hrv_rmssd_milliseconds = 44 WHERE sleep_id LIKE 'rec-%'").run();
    expect((await maybeRunSpecialists(env, NOW, { force: true })).results.body_baseline).toBe("proposed");

    const p = (await listSpecialistProposals(env)).proposals.find((x) => x.specialist === "body_baseline")!;
    expect(p.detail).toContain("Recovery");
    expect(p.detail).toContain("HRV");
    expect(p.detail).toContain("RHR");
  });

  it("hides money baseline unless ?money=1, never exposes dollar amounts, snoozes dismissals, and tracks outcomes", async () => {
    const { env, db, req } = setup();
    const staleDate = new Date(NOW - 110 * DAY_MS).toISOString();
    const budget = {
      monthly_gross_income: 12000,
      retirement_401k_percent: 10,
      hsa_monthly: 300,
      investment_monthly: 1000,
      hysa_monthly: 0,
      items: [
        { id: "rent", name: "Rent", kind: "spending", amount: 8000 },
        { id: "tax", name: "Taxes", kind: "tax", amount: 3500 },
      ],
    };
    db.prepare("INSERT INTO finance_plan (id, offer_json, budget_json, equity_json, notes, created_at, updated_at) VALUES (1, '{}', ?, '[]', '', ?, ?)")
      .run(JSON.stringify(budget), staleDate, staleDate);

    const runRes = await req("/proposals/run?money=1", { body: { force: true } });
    expect(runRes.status).toBe(200);
    const withMoney = await runRes.json<{ proposals: SpecialistProposal[]; outcomes: SpecialistOutcome[] }>();
    const mp = withMoney.proposals.find((p) => p.specialist === "money_baseline")!;
    expect(mp).toBeDefined();
    expect(mp.title).not.toMatch(/\$|12000|8000|3500/);
    expect(mp.detail).not.toMatch(/\$|12000|8000|3500/);

    // Omitted when ?money=1 is not passed
    const withoutMoney = await (await req("/proposals")).json<{ proposals: SpecialistProposal[] }>();
    expect(withoutMoney.proposals.some((p) => p.specialist === "money_baseline")).toBe(false);

    // Dismiss snoozes same fingerprint
    await dismissProposal(env, mp.id, new Date(NOW));
    const reRun = await maybeRunSpecialists(env, NOW + 60_000, { force: true });
    expect(reRun.results.money_baseline).toBe("snoozed");

    // Outcomes reflect dismissal accurately
    const after = await listSpecialistProposals(env, { includeMoney: true });
    const moneyOutcome = after.outcomes.find((o) => o.specialist === "money_baseline")!;
    expect(moneyOutcome.dismissed).toBe(1);
    expect(moneyOutcome.pending).toBe(0);
    expect(moneyOutcome.acceptance_rate).toBe(0);
  });
});
