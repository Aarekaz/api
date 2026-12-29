/**
 * Bundle with esbuild from api/ and run with API_TOKEN, an IANA zone and a
 * local end date (exclusive). Fetch only aggregate Practice days. The two
 * passage states are counterfactual checks, never impression or uplift counts.
 */
import { practiceSnapshot } from "../src/schemas/practice";
import { nextPractice } from "../src/services/intelligence";
import { dayInZone, isDay, shiftDay } from "../src/utils/date";

const [zone, end] = process.argv.slice(2);
const token = process.env.API_TOKEN;
if (!token || !zone || !isDay(end ?? "") || end > dayInZone(zone)(Date.now())) {
  throw new Error("Supply API_TOKEN, a time zone and the first day to exclude, no later than today");
}

async function snapshot(year: string) {
  const query = new URLSearchParams({ year, tz: zone });
  const response = await fetch("https://api.anuragd.me/v1/practice?" + query, {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Practice read failed: " + response.status);
  const parsed = practiceSnapshot.safeParse(await response.json());
  if (!parsed.success) throw new Error("Incomplete Practice snapshot");
  return parsed.data;
}

async function replay() {
  const dates = Array.from({ length: 28 }, (_, i) => shiftDay(end, -1 - i));
  const totals = {
    days: dates.length, recorded: 0, withReading: 0, written: 0, spoken: 0, writtenAndSpoken: 0,
    checks: 0, completedOffered: 0, staleIfReused: 0,
  };
  for (const year of new Set(dates.map((date) => date.slice(0, 4)))) {
    // Each response includes six days of carry-in for the first Monday week.
    const history = await snapshot(year);
    for (const date of dates.filter((value) => value.startsWith(year))) {
      const row = history.days.find((day) => day.day === date);
      if (row) totals.recorded++;
      if (row && row.minutes > 0) totals.withReading++;
      if (row?.written) totals.written++;
      if (row?.spoken) totals.spoken++;
      if (row?.written && row.spoken) totals.writtenAndSpoken++;
      function completed(action: ReturnType<typeof nextPractice>) {
        if (!row) return false;
        switch (action) {
          case "read": return row.minutes >= history.goals.minutes;
          case "passage":
          case "write": return row.written;
          case "explain":
          case "speak": return row.spoken;
          case "reflect": return row.reflected;
          case null: return false;
        }
      }
      const morning = { ...history, days: history.days.filter((day) => day.day < date) };
      for (const hasPassage of [false, true]) {
        totals.checks++;
        if (completed(nextPractice(history, date, hasPassage))) totals.completedOffered++;
        if (completed(nextPractice(morning, date, hasPassage))) totals.staleIfReused++;
      }
    }
  }
  console.log(JSON.stringify(totals));
  if (totals.completedOffered) process.exitCode = 1;
}

replay().catch(() => {
  console.error("Practice replay could not be verified. No personal records were saved.");
  process.exitCode = 1;
});
