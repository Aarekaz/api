import type { Env } from "../types/env";

/**
 * A version number per kind of data (migrations/0046_data_versions.sql),
 * bumped on every write, so reads can send an ETag and answer 304.
 *
 * Both calls tolerate a database without the table (the migration not applied
 * yet): reads then go without an ETag, writes skip the bump.
 */
export type DataName = "places";

/** The current version, 0 before the first write, or null when versions aren't available. */
export async function dataVersion(env: Env, name: DataName): Promise<number | null> {
  try {
    const row = await env.DB.prepare("SELECT version FROM data_versions WHERE name = ?").bind(name).first<{ version: number }>();
    return Number(row?.version ?? 0);
  } catch {
    return null;
  }
}

function versionStatement(env: Env, name: DataName, now = new Date(), singleWrite = false) {
  // changes() describes only the preceding statement. A multi-row batch can
  // finish with a duplicate, so invalidate conservatively in that case.
  return env.DB.prepare(
    `INSERT INTO data_versions (name, version, updated_at)
     SELECT ?, 1, ? WHERE ${singleWrite ? "changes() > 0" : "1"}
     ON CONFLICT(name) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at`,
  ).bind(name, now.toISOString());
}

/** Advance the version in the same transaction as each independently visible group of writes. */
export async function versionedBatch(env: Env, name: DataName, writes: D1PreparedStatement[]) {
  try {
    const results = await env.DB.batch([...writes, versionStatement(env, name, new Date(), writes.length === 1)]);
    return results.slice(0, -1);
  } catch (error) {
    // Only pre-0046 databases have no conditional reads. Other errors must roll back the group.
    if (!/no such table: (?:main\.)?data_versions\b/i.test(String(error))) throw error;
    return env.DB.batch(writes);
  }
}

/** Moves `name` one version on. */
export async function bumpDataVersion(env: Env, name: DataName, now = new Date()): Promise<void> {
  try {
    await versionStatement(env, name, now).run();
  } catch (error) {
    // Before the migration is applied there is nothing to bump; anything else is worth a log line.
    if (!String(error).includes("no such table")) console.error(`data version bump failed (${name})`, error);
  }
}
