import { testD1 } from "../helpers/d1";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import visitsRoute from "../../routes/visits";

function setup() {
  const { db, DB } = testD1({
    migrations: [
      "0002_content",
      "0004_wakatime",
      "0020_whoop",
      "0026_highlights",
      "0027_visits",
      "0028_place_names",
      "0030_music_plays",
      "0039_saved_places",
      "0064_books",
      "0075_saved_place_privacy",
      "0076_highlight_stance",
      "0077_places_v2_memory_spine",
    ],
  });
  // Ensure columns added by later visits/documents/place_names migrations exist.
  const ensure = (sql: string) => { try { db.exec(sql); } catch { /* already present */ } };
  ensure("ALTER TABLE visits ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  ensure("ALTER TABLE visits ADD COLUMN note TEXT");
  ensure("ALTER TABLE visits ADD COLUMN utc_offset INTEGER");
  ensure("ALTER TABLE visits ADD COLUMN local_date TEXT");
  ensure("DROP VIEW IF EXISTS shown_visits; CREATE VIEW shown_visits AS SELECT * FROM visits WHERE hidden = 0");
  ensure("CREATE TABLE IF NOT EXISTS journeys (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, ended_at TEXT, start_lat REAL, start_lng REAL, end_lat REAL, end_lng REAL, distance_m REAL, mode TEXT, points_json TEXT, source TEXT, source_key TEXT, utc_offset INTEGER, local_date TEXT, created_at TEXT)");
  ensure("ALTER TABLE journeys ADD COLUMN utc_offset INTEGER");
  ensure("ALTER TABLE journeys ADD COLUMN local_date TEXT");
  ensure("ALTER TABLE place_names ADD COLUMN category TEXT");
  ensure("ALTER TABLE place_names ADD COLUMN map_item_id TEXT");
  ensure("ALTER TABLE saved_places ADD COLUMN note TEXT");
  ensure("CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, kind TEXT, body TEXT, frontmatter_json TEXT, deleted_at TEXT)");
  ensure("CREATE TABLE IF NOT EXISTS links (document_id TEXT PRIMARY KEY)");

  const r2Map = new Map<string, string>();
  r2Map.set("places/3d/kathmandu.json", JSON.stringify({ city: "kathmandu", buildings: [{ x: 0, z: 0, w: 10, d: 10, h: 12, rot: 0, src: "levels", band: 0 }] }));

  const env = {
    DB,
    R2_PRIVATE: {
      get: async (k: string) => {
        const val = r2Map.get(k);
        return val ? { body: new Response(val).body } : null;
      },
    },
  } as unknown as Env;

  const root = new Hono<{ Bindings: Env }>();
  root.route("/v1/visits", visitsRoute);
  const req = (path: string, init?: RequestInit) => root.request(path, init, env);
  return { db, req };
}

describe("Places v2 endpoints", () => {
  it("serves day-context with ERA5 atmosphere, music, coding, and stays", async () => {
    const { db, req } = setup();
    db.prepare(
      "INSERT INTO visits (latitude, longitude, arrived_at, departed_at, place, city, country, source, source_key, utc_offset, local_date, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(38.8602, -77.0550, "2026-12-29T14:00:00Z", "2026-12-29T16:00:00Z", "Compass Coffee", "Arlington", "US", "visit", "v1", -300, "2026-12-29", "2026-12-29T14:00:00Z");
    db.prepare(
      "INSERT INTO day_atmosphere (city_key, day, latitude, longitude, elevation_m, weather_code, temp_max_c, temp_min_c, precip_mm, source, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run("arlington", "2026-12-29", 38.8602, -77.0550, 18, 0, 11.2, 3.1, 0, "open-meteo-era5", "2026-12-30T00:00:00Z");
    db.prepare(
      "INSERT INTO wakatime_days (date, total_seconds, total_minutes, timezone, created_at) VALUES (?,?,?,?,?)",
    ).run("2026-12-29", 9000, 150, "America/New_York", "2026-12-29T23:00:00Z");
    db.prepare(
      "INSERT INTO music_plays (played_at, track_id, track, artists, created_at) VALUES (?,?,?,?,?)",
    ).run("2026-12-29T14:30:00Z", "t1", "Midnight City", "M83", "2026-12-29T14:30:00Z");

    const res = await req("/v1/visits/day-context?date=2026-12-29&offset=-300");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      atmosphere: { weather_label: string; temp_max_c: number };
      memories: { coding_minutes: number; music: Array<{ track_name: string }> };
      visits: unknown[];
    };
    expect(body.visits).toHaveLength(1);
    expect(body.atmosphere.weather_label).toBe("Clear");
    expect(body.atmosphere.temp_max_c).toBeCloseTo(11.2);
    expect(body.memories.coding_minutes).toBe(150);
    expect(body.memories.music[0].track_name).toBe("Midnight City");
  });

  it("supports Ghost Place eras and place-field dossier", async () => {
    const { db, req } = setup();
    db.prepare(
      "INSERT INTO visits (latitude, longitude, arrived_at, departed_at, place, city, country, source, source_key, utc_offset, local_date, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(27.754, 85.346, "2019-06-15T10:00:00Z", "2019-06-15T12:00:00Z", "Old Cafe", "Kathmandu", "Nepal", "google-timeline", "k1", 345, "2019-06-15", "2019-06-15T10:00:00Z");

    const addEra = await req("/v1/visits/eras", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ place_key: "27.754,85.346", name: "Old Cafe", status: "closed", valid_from: "2017-01", valid_to: "2022-08" }),
    });
    expect(addEra.status).toBe(200);
    const era = (await addEra.json()) as { id: number };

    const fieldRes = await req("/v1/visits/place-field?key=27.754,85.346");
    expect(fieldRes.status).toBe(200);
    const field = (await fieldRes.json()) as { eras: Array<{ status: string; name: string }>; stats: { visits: number } };
    expect(field.stats.visits).toBe(1);
    expect(field.eras[0]).toMatchObject({ name: "Old Cafe", status: "closed" });

    const del = await req(`/v1/visits/eras/${era.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
  });

  it("clusters unnamed repeat places and supports batch-name with Undo payload", async () => {
    const { db, req } = setup();
    for (let i = 0; i < 4; i++) {
      db.prepare(
        "INSERT INTO visits (latitude, longitude, arrived_at, departed_at, place, city, country, source, source_key, utc_offset, local_date, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(38.860, -77.053, `2026-11-0${i + 1}T10:00:00Z`, `2026-11-0${i + 1}T11:00:00Z`, "520 12th St S", "Arlington", "US", "visit", `u${i}`, -300, `2026-11-0${i + 1}`, `2026-11-0${i + 1}T10:00:00Z`);
    }
    const cRes = await req("/v1/visits/unnamed-clusters");
    expect(cRes.status).toBe(200);
    const { clusters } = (await cRes.json()) as { clusters: Array<{ keys: string[]; total_visits: number }> };
    expect(clusters).toHaveLength(1);
    expect(clusters[0].total_visits).toBe(4);

    const rename = await req("/v1/visits/batch-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: clusters[0].keys, name: "Whole Foods Market", city: "Arlington" }),
    });
    expect(rename.status).toBe(200);
    const body = (await rename.json()) as { updated: number; previous: unknown[] };
    expect(body.updated).toBe(1);
    const stored = db.prepare("SELECT name FROM place_names WHERE key = ?").get("38.860,-77.053") as { name: string };
    expect(stored.name).toBe("Whole Foods Market");
  });

  it("streams private 3D city model from R2 and rejects unknown cities", async () => {
    const { req } = setup();
    const okRes = await req("/v1/visits/city-3d?city=kathmandu");
    expect(okRes.status).toBe(200);
    const payload = (await okRes.json()) as { city: string; buildings: unknown[] };
    expect(payload.city).toBe("kathmandu");
    expect(payload.buildings).toHaveLength(1);
    expect((await req("/v1/visits/city-3d?city=tokyo")).status).toBe(400);
  });
});
