import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { testD1 } from "../helpers/d1";
import type { Env } from "../../types/env";
import trainingRoute, { cleanDoneAt, cleanRpe } from "../../routes/training";

function setup() {
  const { db, DB } = testD1({ migrations: ["0031_training", "0063_training_set_rpe"] });
  const root = new Hono<{ Bindings: Env }>();
  root.route("/v1/training", trainingRoute);
  const env = { DB } as Env;
  const request = async (path: string) => root.request(path, {}, env);
  const get = async <T>(path: string) => (await request(path)).json() as Promise<T>;
  const post = (body: unknown) =>
    root.request("/v1/training/sets", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }, env);
  const putRoutine = (body: unknown) =>
    root.request("/v1/training/routines/r", { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }, env);
  return { db, request, get, post, putRoutine };
}

type Row = { day: string; exercise: string; set_number: number; reps: number | null; weight: number | null; rpe: number | null; done_at: string };

it("keeps all 40 exercises and rejects a 41st before replacing a routine", async () => {
  const { get, putRoutine } = setup();
  const exercises = Array.from({ length: 40 }, (_, i) => ({ name: `Move ${i + 1}` }));
  expect((await putRoutine({ name: "Original", exercises })).status).toBe(200);
  const rejected = await putRoutine({ name: "Replacement", exercises: [...exercises, { name: "Extra" }] });
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { code: "invalid", message: expect.stringMatching(/exercises.*40/) } });
  const saved = await get<{ routines: { name: string; exercises: { name: string }[] }[] }>("/v1/training/routines");
  expect(saved.routines[0].name).toBe("Original");
  expect(saved.routines[0].exercises.map((e) => e.name)).toEqual(exercises.map((e) => e.name));
});

describe("training sets: RPE and edits", () => {
  it("cleans RPE to 1–10 in half steps and drops anything that isn't a number", () => {
    expect(cleanRpe(8)).toBe(8);
    expect(cleanRpe(7.3)).toBe(7.5);
    expect(cleanRpe(14)).toBe(10);
    expect(cleanRpe(0)).toBe(1);
    expect(cleanRpe("8")).toBeNull();
    expect(cleanRpe(null)).toBeNull();
    expect(cleanRpe(Number.NaN)).toBeNull();
  });

  it("takes an edit's own time only when it's a real date", () => {
    expect(cleanDoneAt("2026-11-20T18:04:00Z")).toBe("2026-11-20T18:04:00.000Z");
    expect(cleanDoneAt("2026-11-20T19:04:00+01:00")).toBe("2026-11-20T18:04:00.000Z");
    expect(cleanDoneAt("yesterday")).toBeNull();
    expect(cleanDoneAt(12)).toBeNull();
    expect(cleanDoneAt(undefined)).toBeNull();
  });

  it("keeps RPE with the set, and a set ticked without one has none", async () => {
    const { get, post } = setup();
    expect((await post({ day: "2026-11-20", exercise: "Squat", set_number: 1, reps: 5, weight: 100, unit: "kg", rpe: 8.5 })).status).toBe(200);
    await post({ day: "2026-11-20", exercise: "Squat", set_number: 2, reps: 5, weight: 100, unit: "kg" });
    const day = await get<{ sets: Row[] }>("/v1/training/day?day=2026-11-20");
    expect(day.sets.map((s) => s.rpe)).toEqual([8.5, null]);
    const later = await get<{ last: Row[] }>("/v1/training/day?day=2026-11-24");
    expect(later.last.map((s) => s.rpe)).toEqual([8.5, null]);
  });

  it("corrects a past set in place, keeping its time when the edit sends it", async () => {
    const { get, post } = setup();
    await post({ day: "2026-11-20", exercise: "Bench", set_number: 1, reps: 8, weight: 60, unit: "kg", done_at: "2026-11-20T18:00:00Z" });
    await post({ day: "2026-11-20", exercise: "Bench", set_number: 1, reps: 10, weight: 62.5, unit: "kg", rpe: 9, done_at: "2026-11-20T18:00:00Z" });
    const day = await get<{ sets: Row[] }>("/v1/training/day?day=2026-11-20");
    expect(day.sets).toHaveLength(1);
    expect(day.sets[0]).toMatchObject({ reps: 10, weight: 62.5, rpe: 9, done_at: "2026-11-20T18:00:00.000Z" });
    // An edit that clears the RPE clears it.
    await post({ day: "2026-11-20", exercise: "Bench", set_number: 1, reps: 10, weight: 62.5, unit: "kg", rpe: null, done_at: "2026-11-20T18:00:00Z" });
    expect((await get<{ sets: Row[] }>("/v1/training/day?day=2026-11-20")).sets[0].rpe).toBeNull();
  });

  it("stamps a tick now when it sends no time", async () => {
    const { get, post } = setup();
    const before = Date.now();
    await post({ day: "2026-11-20", exercise: "Row", set_number: 1, reps: 8 });
    const [set] = (await get<{ sets: Row[] }>("/v1/training/day?day=2026-11-20")).sets;
    expect(Date.parse(set.done_at)).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("GET /v1/training/sets", () => {
  it("lists sets since a day, oldest first, and one exercise when asked", async () => {
    const { db, get } = setup();
    const insert = db.prepare("INSERT INTO training_sets (day, exercise, set_number, reps, weight, unit, rpe, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run("2026-10-01", "Squat", 1, 5, 90, "kg", null, "2026-10-01T18:00:00Z");
    insert.run("2026-11-08", "Squat", 1, 5, 100, "kg", 8, "2026-11-08T18:00:00Z");
    insert.run("2026-11-01", "Squat", 2, 5, 95, "kg", null, "2026-11-01T18:05:00Z");
    insert.run("2026-11-01", "Squat", 1, 5, 95, "kg", null, "2026-11-01T18:00:00Z");
    insert.run("2026-11-01", "Bench", 1, 8, 60, "kg", null, "2026-11-01T18:20:00Z");
    const all = await get<{ items: Row[]; next_cursor: null }>("/v1/training/sets?since=2026-11-01");
    expect(all.items.map((s) => [s.day, s.exercise, s.set_number])).toEqual([
      ["2026-11-01", "Bench", 1], ["2026-11-01", "Squat", 1], ["2026-11-01", "Squat", 2], ["2026-11-08", "Squat", 1],
    ]);
    expect(all.next_cursor).toBeNull();
    const squat = await get<{ items: Row[] }>("/v1/training/sets?since=2026-01-01&exercise=Squat");
    expect(squat.items.map((s) => s.weight)).toEqual([90, 95, 95, 100]);
    expect(squat.items[3].rpe).toBe(8);
  });

  it("refuses a since that isn't a day", async () => {
    const { request } = setup();
    expect((await request("/v1/training/sets?since=last-week")).status).toBe(400);
  });
});
