// Read-only, local holdout. This estimates elapsed time given a known activity,
// never a recommendation to exercise or a guess about which routine was done.
import { pathToFileURL } from "node:url";

export function compare(records, asOf) {
  const unique = new Map();
  for (const row of records) {
    const start = Date.parse(row.start_at), end = Date.parse(row.end_at);
    if (!row.workout_id || !Number.isInteger(row.sport_id) || row.sport_id < 0 ||
        !(start < end && end <= asOf)) continue;
    unique.set(row.workout_id, {
      start, end, sport: row.sport_id, minutes: (end - start) / 60000,
      available: Math.max(end, Date.parse(row.synced_at), Date.parse(row.updated_at)),
    });
  }
  const sessions = [...unique.values()].sort((a, b) => a.end - b.end);
  function replay(checkSync) {
    const methods = {
      last: (prior) => prior.at(-1).minutes,
      median5: (_, ordered) => ordered[2],
      upper5: (_, ordered) => ordered[3],
    };
    const metrics = Object.fromEntries(Object.keys(methods).map(k => [k, { error: 0, overruns: 0, missedFits: 0, falseFits: 0 }]));
    let trials = 0;
    for (const item of sessions) {
      const prior = sessions.filter(other => other.sport === item.sport &&
        (checkSync ? other.available : other.end) < item.start).slice(-5);
      if (prior.length < 5) continue;
      trials++;
      const ordered = prior.map(s => s.minutes).sort((a, b) => a - b);
      for (const [method, estimate] of Object.entries(methods)) {
        const predicted = estimate(prior, ordered), score = metrics[method];
        score.error += Math.abs(item.minutes - predicted);
        if (item.minutes - predicted > 5) score.overruns++;
        for (const slot of [30, 45, 60, 90]) {
          if (predicted <= slot && item.minutes > slot) score.falseFits++;
          if (predicted > slot && item.minutes <= slot) score.missedFits++;
        }
      }
    }
    const scores = {};
    if (trials) for (const [method, {error, ...counts}] of Object.entries(metrics)) {
      scores[method] = { meanAbsoluteMinutes: +(error / trials).toFixed(2), ...counts };
    }
    return { trials, skipped: sessions.length - trials, scores };
  }
  // A later resync can hide historical availability. Report that separately.
  return { rows: records.length, usable: sessions.length, strict: replay(true), retrospective: replay(false) };
}

async function run() {
  const token = process.env.API_TOKEN;
  if (!token) throw Error("API_TOKEN required");
  const rows = [], seen = new Set();
  const asOf = Date.now();
  let cursor;
  do {
    const url = new URL("https://api.anuragd.me/v1/health/whoop/workouts");
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url, { headers: { Authorization: "Bearer " + token },
      redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw Error("Workout read failed " + res.status);
    const page = await res.json();
    if (!Array.isArray(page.records) || !(page.next_cursor === null || typeof page.next_cursor === "string" && page.next_cursor.length > 0)) throw Error("Incomplete workout page");
    rows.push(...page.records);
    cursor = page.next_cursor;
    if (seen.has(cursor) || (cursor && seen.size >= 99)) throw Error("Incomplete workout history");
    seen.add(cursor);
  } while (cursor);
  console.log(JSON.stringify(compare(rows, asOf), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
