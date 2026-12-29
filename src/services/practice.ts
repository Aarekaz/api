import type { z } from "zod";
import type { practiceGoals, practiceMark, practiceSnapshot } from "../schemas/practice";
import type { Env } from "../types/env";
import { earlierReadingQuery } from "./links/stats";
import { isDay, shiftDay } from "../utils/date";

type Goals = z.infer<typeof practiceGoals>;
type Mark = z.infer<typeof practiceMark>;
type Snapshot = z.infer<typeof practiceSnapshot>;
type Day = Snapshot["days"][number];
const defaults: Goals = { minutes: 30, reading: 5, writing: 3, speaking: 2, reflection: 1, publishing: 1 };

/** One snapshot for all devices. Preserve recorded calendar days. Attribute
 * elapsed book time to local dates, counting overlapping devices once. */
export async function readPractice(env: Env, year: number, localDay: (at: string) => string): Promise<Snapshot> {
  return (await practiceEvidence(env, year, localDay, 6)).snapshot;
}

// Practice goals include legacy estimates. Only measured minutes support
// statements about a habit. Carry a full week for the January 1 brief.
export async function practiceEvidence({ DB }: Env, year: number, localDay: (at: string) => string, carry: 6 | 7 = 7) {
  const from = shiftDay(`${year}-01-01`, -carry), until = `${year + 1}-01-01`;
  const padStart = shiftDay(from, -1), padEnd = shiftDay(until, 1);
  const [goals, picks, marks, links, earlier, books, writing, posts] = await DB.batch([
    DB.prepare("SELECT minutes, reading, writing, speaking, reflection, publishing FROM practice_goals WHERE id = 1"),
    DB.prepare("SELECT photo_id FROM practice_picks ORDER BY photo_id"),
    DB.prepare("SELECT day, kind FROM practice_marks WHERE day >= ? AND day < ?").bind(from, until),
    DB.prepare("SELECT day, SUM(minutes) AS minutes FROM reading_days WHERE day >= ? AND day < ? GROUP BY day").bind(from, until),
    earlierReadingQuery(DB, from),
    DB.prepare("SELECT started_at, ended_at FROM book_sessions WHERE ended_at > ? AND started_at < ?").bind(padStart, padEnd),
    DB.prepare("SELECT at FROM practice_writing WHERE at >= ? AND at < ?").bind(padStart, padEnd),
    DB.prepare("SELECT published_at FROM posts WHERE published_at >= ? AND published_at < ?").bind(padStart, padEnd),
  ]);

  const days = new Map<string, Day>();
  function entry(stamp: string): Day | undefined {
    if (!Number.isFinite(Date.parse(stamp))) return;
    const day = isDay(stamp) ? stamp : localDay(stamp);
    if (day < from || day >= until) return;
    const existing = days.get(day);
    if (existing) return existing;
    const fresh = { day, minutes: 0, written: false, spoken: false, reflected: false, published: false, publications: 0 };
    days.set(day, fresh);
    return fresh;
  }

  for (const { day, kind } of marks.results as Mark[]) {
    const row = entry(day);
    if (row) row[kind] = true;
  }
  const measured = new Set<string>();
  for (const { day, minutes } of links.results as { day: string; minutes: number }[]) {
    if (minutes >= 1) measured.add(day);
  }
  for (const { day, minutes } of [...links.results, ...earlier.results] as { day: string; minutes: number }[]) {
    const row = entry(day);
    if (row && minutes > 0) row.minutes += minutes;
  }
  // Today uses the union of session intervals. Work in elapsed milliseconds
  // until the final division so multiple short reads cannot lose a minute.
  const intervals = (books.results as { started_at: string; ended_at: string }[])
    .map(s => ({ start: Date.parse(s.started_at), end: Date.parse(s.ended_at) }))
    .filter(s => s.end > s.start && s.end - s.start <= 86_400_000)
    .sort((a, b) => a.start - b.start);
  const elapsed = new Map<string, number>();
  const stamp = (time: number) => localDay(new Date(time).toISOString());
  let through = -Infinity;
  for (const { start, end } of intervals) {
    let cursor = Math.max(start, through);
    through = Math.max(through, end);
    while (cursor < end) {
      const day = stamp(cursor);
      let boundary = end;
      // Search only the rare crossing. Local midnight need not be 24 hours
      // after the previous one, and some time zones skip midnight entirely.
      if (stamp(end - 1) !== day) {
        let lo = cursor;
        while (boundary - lo > 1) {
          const mid = Math.floor((lo + boundary) / 2);
          if (stamp(mid) === day) lo = mid;
          else boundary = mid;
        }
      }
      elapsed.set(day, (elapsed.get(day) ?? 0) + (boundary - cursor));
      cursor = boundary;
    }
  }
  for (const [day, millis] of elapsed) {
    const row = entry(day);
    if (row) {
      if (millis >= 60_000) measured.add(day);
      row.book_minutes = millis / 60_000;
      row.minutes += row.book_minutes;
    }
  }
  for (const { at } of writing.results as { at: string }[]) {
    const row = entry(at);
    if (row) row.written = true;
  }
  for (const { published_at } of posts.results as { published_at: string }[]) {
    const row = entry(published_at);
    if (row) {
      row.published = true;
      row.publications++;
    }
  }
  const snapshot: Snapshot = {
    goals: (goals.results[0] as Goals | undefined) ?? defaults,
    picks: (picks.results as { photo_id: number }[]).map((row) => row.photo_id),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
  return { snapshot, measured };
}

export async function setPracticeGoals({ DB }: Env, patch: Partial<Goals>) {
  // A reading dial and an open goals editor can save on different devices.
  // Initialize once and update only supplied fields, using trusted column names.
  const goals = { ...defaults, ...patch };
  const updates = (Object.keys(defaults) as (keyof Goals)[])
    .filter(key => patch[key] !== undefined)
    .map(key => `${key} = excluded.${key}`);
  await DB.prepare(`INSERT INTO practice_goals (id, minutes, reading, writing, speaking, reflection, publishing)
      VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}`)
    .bind(goals.minutes, goals.reading, goals.writing, goals.speaking, goals.reflection, goals.publishing).run();
}

export async function setPhotoPick({ DB }: Env, id: number, selected: boolean) {
  if (!selected) {
    await DB.prepare("DELETE FROM practice_picks WHERE photo_id = ?").bind(id).run();
    return true;
  }
  const result = await DB.prepare(`INSERT INTO practice_picks (photo_id)
    SELECT id FROM photos WHERE id = ?
    ON CONFLICT(photo_id) DO UPDATE SET photo_id = excluded.photo_id RETURNING photo_id`).bind(id).first();
  return result !== null;
}

export async function recordPractice({ DB }: Env, mark: Mark) {
  await DB.prepare("INSERT INTO practice_marks (day, kind) VALUES (?, ?) ON CONFLICT(day, kind) DO NOTHING")
    .bind(mark.day, mark.kind).run();
}
