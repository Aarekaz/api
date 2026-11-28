import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import type { Env } from "../../types/env";
import { testD1, type TestD1 } from "../helpers/d1";
import experienceRoute from "../../routes/experience";
import educationRoute from "../../routes/education";
import skillsRoute from "../../routes/skills";
import usesRoute from "../../routes/uses";
import projectsRoute from "../../routes/projects";
import photosRoute from "../../routes/photos";
import shelfRoute from "../../routes/shelf";

// Private by default: a create that leaves out `published` is hidden, and a
// PUT that leaves it out keeps what is stored, so nothing reaches anuragd.me
// unless `published: true` is sent.
const CASES: Array<{ name: string; route: Hono<{ Bindings: Env }>; table: string; body: Record<string, unknown> }> = [
  { name: "experience", route: experienceRoute, table: "experience", body: { company: "Acme", role: "Engineer" } },
  { name: "education", route: educationRoute, table: "education", body: { institution: "School" } },
  { name: "skills", route: skillsRoute, table: "skills", body: { category: "Languages", items: ["Go"] } },
  { name: "uses", route: usesRoute, table: "uses_items", body: { category: "Desk", name: "Chair" } },
  { name: "projects", route: projectsRoute, table: "projects", body: { title: "Thing" } },
  { name: "photos", route: photosRoute, table: "photos", body: { url: "https://media.example.com/sky.jpg" } },
  { name: "shelf", route: shelfRoute, table: "shelf_items", body: { type: "book", title: "Dune" } },
];

let d1: TestD1;
let env: Env;

beforeEach(() => {
  d1 = testD1({ migrations: "all" });
  env = { DB: d1.DB } as Env;
});

afterEach(() => d1.db.close());

describe.each(CASES)("$name: published", ({ route, table, body }) => {
  const call = (method: string, path: string, json?: unknown) =>
    route.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: json === undefined ? undefined : JSON.stringify(json),
    }, env);
  const lastId = () => (d1.db.prepare(`SELECT MAX(id) AS id FROM ${table}`).get() as { id: number }).id;
  const stored = (id: number) => (d1.db.prepare(`SELECT published FROM ${table} WHERE id = ?`).get(id) as { published: number }).published;

  it("creates hidden when published is left out", async () => {
    expect((await call("POST", "/", body)).status).toBe(201);
    expect(stored(lastId())).toBe(0);
  });

  it("creates published only when asked", async () => {
    expect((await call("POST", "/", { ...body, published: true })).status).toBe(201);
    expect(stored(lastId())).toBe(1);
  });

  it("keeps the stored value on a PUT that leaves it out", async () => {
    await call("POST", "/", body);
    const hidden = lastId();
    expect((await call("PUT", `/${hidden}`, body)).status).toBe(200);
    expect(stored(hidden)).toBe(0);

    await call("POST", "/", { ...body, published: true });
    const shown = lastId();
    expect((await call("PUT", `/${shown}`, body)).status).toBe(200);
    expect(stored(shown)).toBe(1);

    expect((await call("PUT", `/${shown}`, { ...body, published: false })).status).toBe(200);
    expect(stored(shown)).toBe(0);
  });
});
