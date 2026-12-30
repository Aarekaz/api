import { testD1 } from "../helpers/d1";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import visitsRoute from "../../routes/visits";

function setup() {
  const { db, DB } = testD1({
    migrations: [
      "0007_location",
      "0027_visits",
      "0028_place_names",
      "0029_journeys",
      "0032_place_categories",
      "0039_saved_places",
      "0040_saved_place_notes",
      "0041_visit_guess",
      "0042_utc_offset",
      "0043_recorded_departure",
      "0044_visit_corrections",
      "0046_data_versions",
      "0048_local_date",
      "0061_place_answers",
      "0075_saved_place_privacy",
    ],
    sql: "ALTER TABLE location_history ADD COLUMN updated_at TEXT",
  });
  const root = new Hono<{ Bindings: Env }>();
  root.route("/v1/visits", visitsRoute);
  const req = (method: string, path: string, body?: unknown) =>
    root.request(
      path,
      {
        method,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      },
      { DB } as Env,
    );
  return { db, req };
}

describe("visit time adjustments and saved place privacy", () => {
  it("adjusts arrived_at and departed_at, updates local_date, and rejects departed_at < arrived_at", async () => {
    const { db, req } = setup();
    const post = await req("POST", "/v1/visits", {
      visits: [{
        latitude: 38.898,
        longitude: -77.048,
        arrived_at: "2026-11-24T16:44:00Z",
        departed_at: "2026-11-24T21:10:00Z",
        place: "GWU SEH",
        source: "visit",
        utc_offset: -300,
      }],
    });
    expect(post.status).toBe(200);
    const row = db.prepare("SELECT id FROM visits LIMIT 1").get() as { id: number };

    // Reject inverted range against body or stored row
    expect((await req("PATCH", `/v1/visits/${row.id}`, {
      arrived_at: "2026-11-24T22:00:00Z",
    })).status).toBe(400);
    expect((await req("PATCH", `/v1/visits/${row.id}`, {
      arrived_at: "2026-11-24T18:00:00Z",
      departed_at: "2026-11-24T17:00:00Z",
    })).status).toBe(400);
    expect((await req("PATCH", `/v1/visits/${row.id}`, {
      arrived_at: "not-a-date",
    })).status).toBe(400);

    // Valid shift crossing local midnight (UTC-5): 2026-11-25T04:00Z -> 2026-11-24 23:00 local,
    // 2026-11-24T04:00Z -> 2026-11-23 23:00 local
    const patched = await req("PATCH", `/v1/visits/${row.id}`, {
      arrived_at: "2026-11-24T04:00:00Z",
      departed_at: "2026-11-24T19:00:00Z",
    });
    expect(patched.status).toBe(200);
    const body = await patched.json() as { arrived_at: string; departed_at: string; local_date: string };
    expect(body.arrived_at).toBe("2026-11-24T04:00:00.000Z");
    expect(body.departed_at).toBe("2026-11-24T19:00:00.000Z");
    expect(body.local_date).toBe("2026-11-23");

    // Clear departed_at with null
    const cleared = await req("PATCH", `/v1/visits/${row.id}`, { departed_at: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json() as { departed_at: string | null }).departed_at).toBeNull();
  });

  it("stores, defaults, updates, and validates privacy on saved places", async () => {
    const { req } = setup();
    const created = await req("POST", "/v1/visits/saved", {
      name: "Home",
      kind: "home",
      latitude: 38.861,
      longitude: -77.054,
      radius_m: 75,
    });
    expect(created.status).toBe(201);
    const place = await created.json() as { id: number; privacy: string };
    expect(place.privacy).toBe("normal");

    const updated = await req("PATCH", `/v1/visits/saved/${place.id}`, { privacy: "sensitive" });
    expect(updated.status).toBe(200);
    expect((await updated.json() as { privacy: string }).privacy).toBe("sensitive");

    const hiddenKind = await req("POST", "/v1/visits/saved", {
      name: "Highway Exit",
      kind: "hidden",
      latitude: 38.865,
      longitude: -77.06,
    });
    expect(hiddenKind.status).toBe(201);
    expect((await hiddenKind.json() as { privacy: string }).privacy).toBe("hidden");

    expect((await req("PATCH", `/v1/visits/saved/${place.id}`, { privacy: "bogus" })).status).toBe(400);
  });
});
