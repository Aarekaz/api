import assert from "node:assert/strict";
import test from "node:test";
import { compare } from "./workout-replay.mjs";

const times = [10, 20, 30, 40, 50, 45];
function sessions() {
  return times.map((minutes, day) => {
    const start = Date.UTC(2026, 11, day + 1, 14);
    const end = new Date(start + minutes * 60000).toISOString();
    return { workout_id: String(day), sport_id: 1, start_at: new Date(start).toISOString(), end_at: end, updated_at: end, synced_at: end };
  });
}
const asOf = Date.UTC(2026, 11, 7);
test("uses five earlier sessions of the same activity, independent of page order", () => {
  const rows = sessions().reverse();
  const { strict } = compare([...rows, rows[0], { ...rows[1], sport_id: 2, workout_id: "other" }], asOf);
  assert.equal(strict.trials, 1);
  assert.deepEqual(strict.scores.median5, { meanAbsoluteMinutes: 15, overruns: 1, missedFits: 0, falseFits: 1 });
  assert.deepEqual(strict.scores.last, { meanAbsoluteMinutes: 5, overruns: 0, missedFits: 1, falseFits: 0 });
  assert.equal(strict.scores.upper5.overruns, 0);
});
test("a late sync cannot inform a prior decision and an overlapping session is never in its own history", () => {
  const rows = sessions();
  rows[0].synced_at = rows[5].end_at;
  const result = compare(rows, asOf);
  assert.equal(result.strict.trials, 0);
  assert.equal(result.retrospective.trials, 1);
  rows[0].end_at = rows[5].start_at;
  assert.equal(compare(rows, asOf).retrospective.trials, 0);
});
test("abstains for incomplete, in-progress and unclassified sessions", () => {
  for (const change of [{ sport_id: -1 }, { start_at: null }, { end_at: null }, { end_at: new Date(asOf + 100).toISOString() }]) {
    const rows = sessions();
    Object.assign(rows[5], change);
    assert.equal(compare(rows, asOf).retrospective.trials, 0);
  }
});
