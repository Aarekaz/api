import { testD1 } from "../helpers/d1";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import visitsRoute from "../../routes/visits";

function setup() {
  const { db, DB } = testD1({ migrations: ["0061_place_answers"] });
  const root = new Hono<{ Bindings: Env }>();
  root.route("/v1/visits", visitsRoute);
  const get = (path: string) => root.request(path, {}, { DB } as Env);
  const put = (body: unknown) =>
    root.request("/v1/visits/answers", { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }, { DB } as Env);
  return { db, get, put };
}

const studio = {
  latitude: 38.80612, longitude: -77.05834, started_at: "2026-11-24T14:00:00Z", ended_at: "2026-11-24T16:30:00Z",
  answer: "yes", evidence: "photo",
};

describe("answers to guesses", () => {
  it("keeps an answer with the map's key for the place", async () => {
    const { get, put } = setup();
    const saved = await put(studio);
    expect(saved.status).toBe(200);
    const { answers } = await (await get("/v1/visits/answers")).json() as { answers: Array<Record<string, unknown>> };
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ place_key: "38.806,-77.058", answer: "yes", evidence: "photo", started_at: "2026-11-24T14:00:00.000Z" });
  });

  it("changes the answer when asked again for the same place and start", async () => {
    const { db, put } = setup();
    await put(studio);
    await put({ ...studio, answer: "no", evidence: undefined });
    const rows = db.prepare("SELECT answer, evidence FROM place_answers").all() as Array<{ answer: string; evidence: string }>;
    expect(rows).toEqual([{ answer: "no", evidence: "photo" }]);
  });

  it("refuses an answer that isn't yes or no, or a stay that ends before it starts", async () => {
    const { db, put } = setup();
    expect((await put({ ...studio, answer: "maybe" })).status).toBe(400);
    expect((await put({ ...studio, ended_at: "2026-11-24T13:00:00Z" })).status).toBe(400);
    expect((await put({ ...studio, latitude: 200 })).status).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS n FROM place_answers").get()).toEqual({ n: 0 });
  });
});
