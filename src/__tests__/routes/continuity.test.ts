import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { testD1 } from "../helpers/d1";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import continuity from "../../routes/continuity";

function setup() {
  const { DB } = testD1({ migrations: "all" });
  const env = { DB, API_TOKEN: "owner", SITE_TOKEN: "site" } as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/continuity", continuity);
  return (entries?: unknown[], token = "owner") => app.request("/v1/continuity", {
    method: entries ? "PATCH" : "GET", headers: token ? { Authorization: "Bearer " + token } : {},
    body: entries ? JSON.stringify({ entries }) : undefined,
  }, env);
}
const row = (key: string, value: unknown, updated_at = 1) => ({ key, value, updated_at });

describe("Private continuity", () => {
  it("requires owner access even for reads and never sends defaults", async () => {
    const send = setup();
    for (const batch of [undefined, [row("reader.theme", "night")]]) {
      expect((await send(batch, "")).status).toBe(401);
      expect((await send(batch, "site")).status).toBe(403);
    }
    const response = await send();
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ entries: [] });
  });

  it("merges distinct devices per key, holds the first migration and preserves deletion through replay", async () => {
    const send = setup();
    const first = row("cookbook.order", "Newest");
    const second = row("reader.size", 1.05, 42);
    const id = crypto.randomUUID();
    const item = row("kitchen.grocery." + id, { id, text: "Mint", done: false }, 100);
    const deleted = row(item.key, null, 101);
    expect((await send([first, item])).status).toBe(200);
    expect((await send([row(first.key, "Quickest"), deleted, second])).status).toBe(200);
    const replay = await send([item, row(second.key, 0.95, 41)]);
    expect(await replay.json()).toEqual({ entries: [first, deleted, second] });
    expect(await (await send()).json()).toEqual({ entries: [first, deleted, second] });
  });

  it("round trips handoffs with a shared clock, keeping durations in seconds", async () => {
    const send = setup();
    const id = crypto.randomUUID();
    const started = Date.now();
    const entries = [
      row("kitchen.checks.test", [0, 2]), row("kitchen.session", { recipe_id: "test", scale: 0.5, step: 0 }),
      row("kitchen.timer." + id, { id, label: "Simmer", recipe_id: "test", recipe_title: "Soup", end: started + 60000, seconds: 60 }),
      row("reader.font", "slopSans"), row("reader.justify", false), row("reader.layout.book", "paged"),
      row("reader.serif", false), row("spaces.pinned", ["quotes", "books"]),
      row("training.rest", { day: "2026-12-23", exercise: "Press", routine_id: "a", set: 2, started, ends: started + 90000, planned: 90 }),
    ];
    expect(await (await send(entries)).json()).toEqual({ entries });
  });

  it("rejects an entire invalid batch including unknown settings, missing values and implausible clocks", async () => {
    const send = setup();
    const valid = row("reader.size", 1);
    for (const bad of [
      row("microphone", true), row("recordings", null), row("reader.theme", undefined), row("reader.font", "unrecognized"),
      row("cookbook.order", "Newest", Date.now() + 600000), row("spaces.pinned", ["books", "books"]),
      row("kitchen.grocery." + crypto.randomUUID(), { id: crypto.randomUUID(), text: "x", done: false }),
      row("kitchen.checks.test", [-1]), row("reader.layout.article", "book"), valid,
    ]) expect((await send([valid, bad])).status).toBe(400);
    expect(await (await send()).json()).toEqual({ entries: [] });
  });
});
