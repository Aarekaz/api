import type { Env } from "../types/env";
import { versionedBatch } from "./data-versions";
import { PLACE_KEY, str, visitDay } from "./places";

/**
 * Places v2: Living Memory Spine, Ghost Places (place_eras), 13-year ERA5 atmosphere,
 * batch unnamed-cluster repair, and real 3D OSM/DEM city assets from private R2.
 */

export const ERA_STATUSES = ["open", "closed", "moved", "demolished"] as const;
export type EraStatus = (typeof ERA_STATUSES)[number];

const KEY = "printf('%.3f,%.3f', latitude, longitude)";
const KEY_V = "printf('%.3f,%.3f', v.latitude, v.longitude)";

export function wmoLabel(code: number | null): string | null {
  if (code == null || !Number.isFinite(code)) return null;
  if (code === 0) return "Clear";
  if (code === 1) return "Mostly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Showers";
  if (code >= 85 && code <= 86) return "Snow showers";
  if (code >= 95) return "Storm";
  return "Cloudy";
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isWeakPlaceName(name: string | null | undefined, city: string | null | undefined, country: string | null | undefined): boolean {
  const clean = (name ?? "").trim();
  if (!clean) return true;
  if (city && clean.toLowerCase() === city.trim().toLowerCase()) return true;
  if (country && clean.toLowerCase() === country.trim().toLowerCase()) return true;
  if (/^\d{1,5}\s/.test(clean)) return true; // raw street address
  if (/^-?\d+\.\d+,\s*-?\d+\.\d+$/.test(clean)) return true;
  return false;
}

function inferCityKey(visits: Array<{ latitude?: number; longitude?: number }>): string | null {
  const pts = visits.filter((v) => typeof v.latitude === "number" && typeof v.longitude === "number");
  if (!pts.length) return null;
  const avgLat = pts.reduce((s, p) => s + (p.latitude as number), 0) / pts.length;
  const avgLng = pts.reduce((s, p) => s + (p.longitude as number), 0) / pts.length;
  if (avgLat >= 26 && avgLat <= 31 && avgLng >= 80 && avgLng <= 89) return "kathmandu";
  if (avgLat >= 38 && avgLat <= 40 && avgLng >= -78 && avgLng <= -76) return "arlington";
  return null;
}

export interface AtmosphereRow {
  city_key: string;
  day: string;
  latitude: number;
  longitude: number;
  elevation_m: number | null;
  weather_code: number | null;
  weather_label: string | null;
  temp_max_c: number | null;
  temp_min_c: number | null;
  precip_mm: number | null;
  sunrise_utc: string | null;
  sunset_utc: string | null;
  source: string;
}

function formatAtmosphere(row: Record<string, unknown> | null): AtmosphereRow | null {
  if (!row) return null;
  const code = typeof row.weather_code === "number" ? row.weather_code : null;
  return {
    city_key: String(row.city_key),
    day: String(row.day),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    elevation_m: typeof row.elevation_m === "number" ? row.elevation_m : null,
    weather_code: code,
    weather_label: wmoLabel(code),
    temp_max_c: typeof row.temp_max_c === "number" ? row.temp_max_c : null,
    temp_min_c: typeof row.temp_min_c === "number" ? row.temp_min_c : null,
    precip_mm: typeof row.precip_mm === "number" ? row.precip_mm : null,
    sunrise_utc: typeof row.sunrise_utc === "string" ? row.sunrise_utc : null,
    sunset_utc: typeof row.sunset_utc === "string" ? row.sunset_utc : null,
    source: typeof row.source === "string" ? row.source : "open-meteo-era5",
  };
}

async function lookupAtmosphere(env: Env, day: string, preferredCity: string | null): Promise<AtmosphereRow | null> {
  if (preferredCity) {
    const exact = await env.DB.prepare(
      "SELECT * FROM day_atmosphere WHERE city_key = ? AND day = ?",
    ).bind(preferredCity, day).first<Record<string, unknown>>();
    if (exact) return formatAtmosphere(exact);
  }
  const any = await env.DB.prepare(
    "SELECT * FROM day_atmosphere WHERE day = ? ORDER BY CASE city_key WHEN 'arlington' THEN 0 WHEN 'kathmandu' THEN 1 ELSE 2 END LIMIT 1",
  ).bind(day).first<Record<string, unknown>>();
  return formatAtmosphere(any);
}

/** Complete Connected Day context: stays + moves + ERA5 atmosphere + cross-space memories. */
export async function dayContext(env: Env, date: string, offset: number) {
  const day = await visitDay(env, date, offset);
  const visits = day.visits as Array<{ id?: number; latitude?: number; longitude?: number }>;
  const visitIds = visits.map((v) => v.id).filter((id): id is number => typeof id === "number" && Number.isInteger(id));
  const cityKey = inferCityKey(visits);

  const [
    atmosphere,
    photosRes,
    booksRes,
    highlightsRes,
    journalRes,
    musicRes,
    codingRow,
    recoveryRow,
    sleepRow,
    cycleRow,
    companionsRes,
  ] = await Promise.all([
    lookupAtmosphere(env, date, cityKey),
    env.DB.prepare(
      `SELECT id, title, url, thumb_url, shot_at, location
       FROM photos
       WHERE shot_at >= ?1 AND shot_at < ?2
       ORDER BY shot_at ASC LIMIT 24`,
    ).bind(day.start, day.end).all<{ id: number; title: string | null; url: string; thumb_url: string | null; shot_at: string; location: string | null }>(),
    env.DB.prepare(
      `SELECT s.id, s.book_id, b.title, s.started_at, s.ended_at
       FROM book_sessions s JOIN books b ON b.id = s.book_id
       WHERE b.deleted_at IS NULL AND s.started_at < ?2 AND s.ended_at > ?1
       ORDER BY s.started_at ASC LIMIT 16`,
    ).bind(day.start, day.end).all<{ id: string; book_id: string; title: string; started_at: string; ended_at: string }>(),
    env.DB.prepare(
      `SELECT h.id, substr(trim(h.text), 1, 220) AS text, h.stance, h.note, h.created_at, b.id AS book_id, l.document_id AS link_id
       FROM highlights h
       LEFT JOIN documents d ON d.id = h.document_id AND d.kind = 'link' AND d.deleted_at IS NULL
       LEFT JOIN links l ON l.document_id = d.id
       LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
       WHERE h.deleted_at IS NULL AND h.kind = 'highlight' AND trim(h.text) != ''
         AND h.created_at >= ?1 AND h.created_at < ?2
         AND (b.id IS NOT NULL OR l.document_id IS NOT NULL)
       ORDER BY h.created_at ASC LIMIT 20`,
    ).bind(day.start, day.end).all<{ id: string; text: string; stance: string | null; note: string | null; created_at: string; book_id: string | null; link_id: string | null }>(),
    env.DB.prepare(
      `SELECT id, substr(trim(body), 1, 240) AS excerpt, json_extract(frontmatter_json, '$.happened_at') AS at
       FROM documents
       WHERE kind = 'journal' AND deleted_at IS NULL
         AND json_extract(frontmatter_json, '$.happened_at') >= ?1
         AND json_extract(frontmatter_json, '$.happened_at') < ?2
       ORDER BY at ASC LIMIT 10`,
    ).bind(day.start, day.end).all<{ id: string; excerpt: string; at: string }>(),
    env.DB.prepare(
      `SELECT track, artists, played_at
       FROM music_plays
       WHERE played_at >= ?1 AND played_at < ?2
       ORDER BY played_at ASC LIMIT 12`,
    ).bind(day.start, day.end).all<{ track: string; artists: string | null; played_at: string }>(),
    env.DB.prepare(
      "SELECT total_minutes FROM wakatime_days WHERE date = ? LIMIT 1",
    ).bind(date).first<{ total_minutes: number | null }>(),
    env.DB.prepare(
      `SELECT r.recovery_score, r.hrv_rmssd_milliseconds, r.resting_heart_rate
       FROM whoop_recoveries r
       JOIN whoop_cycles c ON c.cycle_id = r.cycle_id
       WHERE r.deleted_at IS NULL AND c.deleted_at IS NULL
         AND substr(c.start_at, 1, 10) = ?
       ORDER BY c.start_at DESC LIMIT 1`,
    ).bind(date).first<{ recovery_score: number | null; hrv_rmssd_milliseconds: number | null; resting_heart_rate: number | null }>(),
    env.DB.prepare(
      `SELECT stage_light_milliseconds, stage_slow_wave_milliseconds, stage_rem_milliseconds
       FROM whoop_sleeps
       WHERE deleted_at IS NULL AND COALESCE(nap, 0) = 0
         AND substr(COALESCE(end_at, start_at), 1, 10) = ?
       ORDER BY end_at DESC LIMIT 1`,
    ).bind(date).first<{ stage_light_milliseconds: number | null; stage_slow_wave_milliseconds: number | null; stage_rem_milliseconds: number | null }>(),
    env.DB.prepare(
      `SELECT strain FROM whoop_cycles
       WHERE deleted_at IS NULL AND substr(start_at, 1, 10) = ?
       ORDER BY start_at DESC LIMIT 1`,
    ).bind(date).first<{ strain: number | null }>(),
    visitIds.length > 0
      ? env.DB.prepare(
          `SELECT visit_id, person_name FROM visit_companions WHERE visit_id IN (${visitIds.slice(0, 60).map(() => "?").join(",")})`,
        ).bind(...visitIds.slice(0, 60)).all<{ visit_id: number; person_name: string }>()
      : Promise.resolve({ results: [] as Array<{ visit_id: number; person_name: string }> }),
  ]);

  const books = booksRes.results.map((b) => {
    const startMs = Math.max(Date.parse(b.started_at), Date.parse(day.start));
    const endMs = Math.min(Date.parse(b.ended_at), Date.parse(day.end));
    return { ...b, minutes: Math.max(1, Math.round((endMs - startMs) / 60_000)) };
  });

  const sleepMs = sleepRow
    ? (sleepRow.stage_light_milliseconds ?? 0) +
      (sleepRow.stage_slow_wave_milliseconds ?? 0) +
      (sleepRow.stage_rem_milliseconds ?? 0)
    : 0;
  const body =
    recoveryRow || sleepMs > 0 || cycleRow?.strain != null
      ? {
          recovery_score: recoveryRow?.recovery_score ?? null,
          hrv_ms: recoveryRow?.hrv_rmssd_milliseconds ?? null,
          resting_hr: recoveryRow?.resting_heart_rate ?? null,
          sleep_hours: sleepMs > 0 ? Math.round((sleepMs / 3_600_000) * 10) / 10 : null,
          strain: cycleRow?.strain != null ? Math.round(cycleRow.strain * 10) / 10 : null,
        }
      : null;

  const companions: Record<string, string[]> = {};
  for (const row of companionsRes.results) {
    const k = String(row.visit_id);
    if (!companions[k]) companions[k] = [];
    companions[k].push(row.person_name);
  }

  return {
    ...day,
    atmosphere,
    memories: {
      photos: photosRes.results,
      books,
      highlights: highlightsRes.results,
      journal: journalRes.results,
      music: musicRes.results.map((m) => ({
        track_name: m.track,
        artist_name: m.artists,
        played_at: m.played_at,
      })),
      coding_minutes: typeof codingRow?.total_minutes === "number" ? codingRow.total_minutes : null,
      body,
      companions,
    },
  };
}

/** Rich print-style Place Field Sheet: Ghost Place eras + weather-stamped visits + linked memories. */
export async function placeField(env: Env, key: string) {
  const [nameRow, statsRow, visitsRes, erasRes, audioRes] = await Promise.all([
    env.DB.prepare("SELECT * FROM place_names WHERE key = ?").bind(key).first<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS visits,
              ROUND(SUM(MIN(MAX(COALESCE((julianday(departed_at) - julianday(arrived_at)) * 1440, 15), 1), 1440))) AS minutes,
              MIN(arrived_at) AS first,
              MAX(arrived_at) AS last,
              AVG(latitude) AS lat,
              AVG(longitude) AS lng
       FROM shown_visits WHERE ${KEY} = ?`,
    ).bind(key).first<{ visits: number; minutes: number | null; first: string | null; last: string | null; lat: number | null; lng: number | null }>(),
    env.DB.prepare(
      `SELECT id, latitude, longitude, arrived_at, departed_at, local_date, place, city, country, source, note
       FROM shown_visits WHERE ${KEY} = ? ORDER BY arrived_at DESC LIMIT 40`,
    ).bind(key).all<{
      id: number; latitude: number; longitude: number; arrived_at: string; departed_at: string | null;
      local_date: string | null; place: string | null; city: string | null; country: string | null; source: string; note: string | null;
    }>(),
    env.DB.prepare(
      "SELECT * FROM place_eras WHERE place_key = ? ORDER BY COALESCE(valid_from, '0000') DESC, id DESC",
    ).bind(key).all<Record<string, unknown>>(),
    env.DB.prepare(
      "SELECT id, recorded_at, duration_s, transcript, ambient_tags_json, kind FROM place_audio_notes WHERE place_key = ? ORDER BY recorded_at DESC LIMIT 20",
    ).bind(key).all<Record<string, unknown>>(),
  ]);

  const visits = visitsRes.results;
  const preferredCity = inferCityKey(visits);
  const days = Array.from(new Set(visits.map((v) => v.local_date ?? v.arrived_at.slice(0, 10)).filter(Boolean)));

  const atmosphereByDay = new Map<string, AtmosphereRow>();
  if (days.length > 0) {
    const placeholders = days.map(() => "?").join(",");
    const atmoRes = await env.DB.prepare(
      `SELECT * FROM day_atmosphere WHERE day IN (${placeholders})`,
    ).bind(...days).all<Record<string, unknown>>();
    for (const row of atmoRes.results) {
      const d = String(row.day);
      const ck = String(row.city_key);
      if (!atmosphereByDay.has(d) || (preferredCity && ck === preferredCity)) {
        const formatted = formatAtmosphere(row);
        if (formatted) atmosphereByDay.set(d, formatted);
      }
    }
  }

  const recentVisitIds = visits.map((v) => v.id);
  const compMap = new Map<number, string[]>();
  if (recentVisitIds.length > 0) {
    const compRes = await env.DB.prepare(
      `SELECT visit_id, person_name FROM visit_companions WHERE visit_id IN (${recentVisitIds.map(() => "?").join(",")})`,
    ).bind(...recentVisitIds).all<{ visit_id: number; person_name: string }>();
    for (const row of compRes.results) {
      const arr = compMap.get(row.visit_id) ?? [];
      arr.push(row.person_name);
      compMap.set(row.visit_id, arr);
    }
  }

  const recentVisits = visits.slice(0, 25).map((v) => {
    const d = v.local_date ?? v.arrived_at.slice(0, 10);
    return {
      ...v,
      atmosphere: atmosphereByDay.get(d) ?? null,
      companions: compMap.get(v.id) ?? [],
    };
  });

  // Linked cross-space memories overlapping the recent 40 visits (bounded window query).
  const linkedMemories: Array<{ kind: string; id: string; title: string; subtitle: string | null; at: string; stance?: string | null; book_id?: string | null; link_id?: string | null }> = [];
  if (visits.length > 0) {
    const windows = visits.map((v) => {
      const s = Date.parse(v.arrived_at) - 10 * 60_000;
      const e = (v.departed_at ? Date.parse(v.departed_at) : Date.parse(v.arrived_at) + 2 * 3_600_000) + 10 * 60_000;
      return { s, e };
    });
    const minIso = new Date(Math.min(...windows.map((w) => w.s))).toISOString();
    const maxIso = new Date(Math.max(...windows.map((w) => w.e))).toISOString();
    const overlaps = (iso: string) => {
      const ms = Date.parse(iso);
      return Number.isFinite(ms) && windows.some((w) => ms >= w.s && ms <= w.e);
    };

    const [hlRes, bRes, jRes, pRes] = await Promise.all([
      env.DB.prepare(
        `SELECT h.id, substr(trim(h.text), 1, 200) AS text, h.stance, h.created_at, b.id AS book_id, l.document_id AS link_id
         FROM highlights h
         LEFT JOIN documents d ON d.id = h.document_id AND d.kind = 'link' AND d.deleted_at IS NULL
         LEFT JOIN links l ON l.document_id = d.id
         LEFT JOIN books b ON h.document_id LIKE 'book:%' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
         WHERE h.deleted_at IS NULL AND h.kind = 'highlight' AND h.created_at >= ?1 AND h.created_at <= ?2
           AND (b.id IS NOT NULL OR l.document_id IS NOT NULL)
         ORDER BY h.created_at DESC LIMIT 80`,
      ).bind(minIso, maxIso).all<{ id: string; text: string; stance: string | null; created_at: string; book_id: string | null; link_id: string | null }>(),
      env.DB.prepare(
        `SELECT s.id, s.book_id, b.title, s.started_at, s.ended_at
         FROM book_sessions s JOIN books b ON b.id = s.book_id
         WHERE b.deleted_at IS NULL AND s.started_at <= ?2 AND s.ended_at >= ?1
         ORDER BY s.started_at DESC LIMIT 60`,
      ).bind(minIso, maxIso).all<{ id: string; book_id: string; title: string; started_at: string; ended_at: string }>(),
      env.DB.prepare(
        `SELECT id, substr(trim(body), 1, 180) AS excerpt, json_extract(frontmatter_json, '$.happened_at') AS at
         FROM documents
         WHERE kind = 'journal' AND deleted_at IS NULL
           AND json_extract(frontmatter_json, '$.happened_at') >= ?1
           AND json_extract(frontmatter_json, '$.happened_at') <= ?2
         ORDER BY at DESC LIMIT 40`,
      ).bind(minIso, maxIso).all<{ id: string; excerpt: string; at: string }>(),
      env.DB.prepare(
        `SELECT id, title, url, thumb_url, shot_at
         FROM photos WHERE shot_at >= ?1 AND shot_at <= ?2
         ORDER BY shot_at DESC LIMIT 60`,
      ).bind(minIso, maxIso).all<{ id: number; title: string | null; url: string; thumb_url: string | null; shot_at: string }>(),
    ]);

    for (const h of hlRes.results) {
      if (overlaps(h.created_at)) {
        linkedMemories.push({ kind: "highlight", id: h.id, title: h.text, subtitle: h.stance, at: h.created_at, stance: h.stance, book_id: h.book_id, link_id: h.link_id });
      }
    }
    for (const b of bRes.results) {
      if (overlaps(b.started_at) || overlaps(b.ended_at)) {
        linkedMemories.push({ kind: "book", id: b.id, title: b.title, subtitle: null, at: b.started_at, book_id: b.book_id });
      }
    }
    for (const j of jRes.results) {
      if (j.at && overlaps(j.at)) {
        linkedMemories.push({ kind: "journal", id: j.id, title: j.excerpt, subtitle: null, at: j.at });
      }
    }
    for (const p of pRes.results) {
      if (overlaps(p.shot_at)) {
        linkedMemories.push({ kind: "photo", id: String(p.id), title: p.title || "Photo", subtitle: p.thumb_url || p.url, at: p.shot_at });
      }
    }
    linkedMemories.sort((a, b) => (a.at < b.at ? 1 : -1));
  }

  return {
    key,
    name: nameRow ?? null,
    stats: {
      visits: statsRow?.visits ?? 0,
      minutes: statsRow?.minutes ?? 0,
      first: statsRow?.first ?? null,
      last: statsRow?.last ?? null,
      lat: statsRow?.lat ?? null,
      lng: statsRow?.lng ?? null,
    },
    eras: erasRes.results,
    recent_visits: recentVisits,
    linked_memories: linkedMemories.slice(0, 24),
    audio_notes: audioRes.results,
  };
}

/** Cluster repeated unnamed/weakly-named grid keys within 180 m for 1-tap batch repair. */
export async function unnamedClusters(env: Env) {
  const [groupsRes, savedRes] = await Promise.all([
    env.DB.prepare(
      `SELECT ${KEY_V} AS key,
              AVG(v.latitude) AS lat,
              AVG(v.longitude) AS lng,
              COUNT(*) AS visits,
              ROUND(SUM(MIN(MAX(COALESCE((julianday(v.departed_at) - julianday(v.arrived_at)) * 1440, 15), 1), 1440))) AS minutes,
              MIN(v.arrived_at) AS first,
              MAX(v.arrived_at) AS last,
              COALESCE(n.name, MAX(v.place)) AS sample_label,
              COALESCE(n.city, MAX(v.city)) AS city,
              COALESCE(n.country, MAX(v.country)) AS country,
              n.name AS stored_name
       FROM shown_visits v
       LEFT JOIN place_names n ON n.key = ${KEY_V}
       GROUP BY key
       HAVING visits >= 3
       ORDER BY visits DESC
       LIMIT 400`,
    ).all<{
      key: string; lat: number; lng: number; visits: number; minutes: number | null;
      first: string; last: string; sample_label: string | null; city: string | null; country: string | null; stored_name: string | null;
    }>(),
    env.DB.prepare("SELECT latitude, longitude, radius_m FROM saved_places").all<{ latitude: number; longitude: number; radius_m: number }>(),
  ]);

  const saved = savedRes.results;
  const unnamed = groupsRes.results.filter((g) => {
    if (!isWeakPlaceName(g.stored_name ?? g.sample_label, g.city, g.country)) return false;
    // Skip spots already covered by a saved place geofence.
    const covered = saved.some((s) => haversineMeters(g.lat, g.lng, s.latitude, s.longitude) <= Math.max(s.radius_m ?? 150, 120));
    return !covered;
  });

  const used = new Set<string>();
  const clusters: Array<{
    cluster_id: string; lead_key: string; keys: string[]; lat: number; lng: number;
    total_visits: number; total_minutes: number; sample_label: string | null;
    city: string | null; country: string | null; first: string; last: string;
  }> = [];

  for (const seed of unnamed) {
    if (used.has(seed.key)) continue;
    const members = [seed];
    used.add(seed.key);
    for (const cand of unnamed) {
      if (used.has(cand.key)) continue;
      if (haversineMeters(seed.lat, seed.lng, cand.lat, cand.lng) <= 180) {
        members.push(cand);
        used.add(cand.key);
      }
    }
    const totalVisits = members.reduce((s, m) => s + m.visits, 0);
    const totalMinutes = members.reduce((s, m) => s + (m.minutes ?? 0), 0);
    const wLat = members.reduce((s, m) => s + m.lat * m.visits, 0) / totalVisits;
    const wLng = members.reduce((s, m) => s + m.lng * m.visits, 0) / totalVisits;
    clusters.push({
      cluster_id: `cluster:${seed.key}`,
      lead_key: seed.key,
      keys: members.map((m) => m.key),
      lat: wLat,
      lng: wLng,
      total_visits: totalVisits,
      total_minutes: Math.round(totalMinutes),
      sample_label: seed.sample_label,
      city: seed.city,
      country: seed.country,
      first: members.map((m) => m.first).sort()[0],
      last: members.map((m) => m.last).sort().at(-1) ?? seed.last,
    });
    if (clusters.length >= 25) break;
  }

  return clusters;
}

/** Rename a batch of place keys atomically and return previous rows for 1-tap Undo. */
export async function batchNamePlaces(
  env: Env,
  input: { keys: string[]; name: string; city?: string | null; country?: string | null; category?: string | null },
  now = new Date(),
) {
  const keys = Array.from(new Set(input.keys.filter((k) => PLACE_KEY.test(k))));
  if (!keys.length) return { updated: 0, previous: [] as Array<Record<string, unknown>> };
  const placeholders = keys.map(() => "?").join(",");
  const prevRes = await env.DB.prepare(
    `SELECT key, name, city, country, category, map_item_id FROM place_names WHERE key IN (${placeholders})`,
  ).bind(...keys).all<Record<string, unknown>>();
  const stamp = now.toISOString();
  const cleanName = str(input.name, 160);
  if (!cleanName) return { updated: 0, previous: prevRes.results };
  const city = str(input.city, 120);
  const country = str(input.country, 120);
  const category = str(input.category, 80);

  const stmts = keys.map((k) =>
    env.DB.prepare(
      `INSERT INTO place_names (key, name, city, country, category, map_item_id, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(key) DO UPDATE SET
         name = excluded.name,
         city = COALESCE(excluded.city, place_names.city),
         country = COALESCE(excluded.country, place_names.country),
         category = COALESCE(excluded.category, place_names.category),
         updated_at = excluded.updated_at`,
    ).bind(k, cleanName, city, country, category, stamp),
  );
  await versionedBatch(env, "places", stmts);
  return { updated: keys.length, previous: prevRes.results };
}

/** Add or update a Ghost Place temporal identity era. */
export async function upsertPlaceEra(
  env: Env,
  input: {
    id?: number | null;
    place_key: string;
    name: string;
    category?: string | null;
    status?: EraStatus;
    valid_from?: string | null;
    valid_to?: string | null;
    note?: string | null;
  },
  now = new Date(),
) {
  const stamp = now.toISOString();
  const status: EraStatus = input.status && ERA_STATUSES.includes(input.status) ? input.status : "open";
  if (input.id && Number.isInteger(input.id)) {
    const [res] = await versionedBatch(env, "places", [
      env.DB.prepare(
        `UPDATE place_eras
         SET name = ?, category = ?, status = ?, valid_from = ?, valid_to = ?, note = ?, updated_at = ?
         WHERE id = ? RETURNING *`,
      ).bind(
        input.name,
        str(input.category, 80),
        status,
        str(input.valid_from, 20),
        str(input.valid_to, 20),
        str(input.note, 500),
        stamp,
        input.id,
      ),
    ]);
    return res.results[0] ?? null;
  }
  const [res] = await versionedBatch(env, "places", [
    env.DB.prepare(
      `INSERT INTO place_eras (place_key, name, category, status, valid_from, valid_to, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    ).bind(
      input.place_key,
      input.name,
      str(input.category, 80),
      status,
      str(input.valid_from, 20),
      str(input.valid_to, 20),
      str(input.note, 500),
      stamp,
      stamp,
    ),
  ]);
  return res.results[0] ?? null;
}

export async function deletePlaceEra(env: Env, id: number): Promise<boolean> {
  const [res] = await versionedBatch(env, "places", [
    env.DB.prepare("DELETE FROM place_eras WHERE id = ?").bind(id),
  ]);
  return (res.meta?.changes ?? 0) > 0;
}

export async function upsertAtmosphereBatch(
  env: Env,
  rows: Array<{
    city_key: string; day: string; latitude: number; longitude: number;
    elevation_m?: number | null; weather_code?: number | null;
    temp_max_c?: number | null; temp_min_c?: number | null; precip_mm?: number | null;
    sunrise_utc?: string | null; sunset_utc?: string | null; source?: string;
  }>,
  now = new Date(),
) {
  const stamp = now.toISOString();
  let count = 0;
  for (let i = 0; i < rows.length; i += 50) {
    const chunk = rows.slice(i, i + 50);
    const stmts = chunk.map((r) =>
      env.DB.prepare(
        `INSERT INTO day_atmosphere
         (city_key, day, latitude, longitude, elevation_m, weather_code, temp_max_c, temp_min_c, precip_mm, sunrise_utc, sunset_utc, source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(city_key, day) DO UPDATE SET
           elevation_m = excluded.elevation_m,
           weather_code = excluded.weather_code,
           temp_max_c = excluded.temp_max_c,
           temp_min_c = excluded.temp_min_c,
           precip_mm = excluded.precip_mm,
           sunrise_utc = excluded.sunrise_utc,
           sunset_utc = excluded.sunset_utc,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      ).bind(
        r.city_key, r.day, r.latitude, r.longitude,
        r.elevation_m ?? null, r.weather_code ?? null,
        r.temp_max_c ?? null, r.temp_min_c ?? null, r.precip_mm ?? null,
        r.sunrise_utc ?? null, r.sunset_utc ?? null,
        r.source ?? "open-meteo-era5", stamp,
      ),
    );
    await versionedBatch(env, "places", stmts);
    count += chunk.length;
  }
  return { saved: count };
}
