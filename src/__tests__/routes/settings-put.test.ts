import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../types/env";
import { testD1, type TestD1 } from "../helpers/d1";
import settingsRoute from "../../routes/settings";

// The dashboard saves settings from two pages, each sending only its own
// fields: the settings form (public_fields, theme, flags) and the shelf page
// (shelf_config). Neither may clear what the other saved.
describe("PUT /v1/settings", () => {
  let d1: TestD1;
  let env: Env;

  const put = (body: unknown) =>
    settingsRoute.request("/", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, env);
  const get = async () => (await (await settingsRoute.request("/", undefined, env)).json()) as Record<string, unknown>;

  beforeEach(() => {
    d1 = testD1({ migrations: "all" });
    env = { DB: d1.DB } as Env;
  });

  afterEach(() => d1.db.close());

  const sections = { links: { visible: true }, books: { visible: false }, movies: { visible: true }, shows: { visible: false } };

  it("keeps shelf_config when the settings form saves", async () => {
    expect((await put({ shelf_config: { sections } })).status).toBe(200);
    expect((await put({ public_fields: ["name"], theme: "ink", flags: { a: true } })).status).toBe(200);
    const settings = await get();
    expect(settings.shelf_config).toEqual({ sections });
    expect(settings.public_fields).toEqual(["name"]);
    expect(settings.theme).toBe("ink");
  });

  it("keeps the other fields when the shelf page saves, and every section it sends", async () => {
    await put({ public_fields: ["name"], theme: "ink", flags: { a: true } });
    await put({ shelf_config: { sections } });
    const settings = await get();
    expect(settings.public_fields).toEqual(["name"]);
    expect(settings.theme).toBe("ink");
    expect(settings.flags).toEqual({ a: true });
    expect((settings.shelf_config as { sections: unknown }).sections).toEqual(sections);
  });

  it("clears a field sent as null", async () => {
    await put({ theme: "ink", shelf_config: { sections } });
    await put({ theme: null });
    const settings = await get();
    expect(settings.theme).toBeNull();
    expect(settings.shelf_config).toEqual({ sections });
  });
});
