import { practiceBrief } from "./practice-brief";
import type { Env } from "../types/env";
import { dayInZone, shiftDay } from "../utils/date";
import { type readPractice, practiceEvidence } from "./practice";
import {
  authored,
  writingOutcomes,
  ownText,
  type WritingSample,
  linkedDraft,
  passageChoice,
  voice,
  writtenDraft,
} from "./writing-signal";
import { phrase } from "./brief-language";

// Count one start per writing day. A burst of autosaves isn't a habit.
// Abstain on a tie or diffuse evidence. Do not move a chosen reminder.
export function writingHour(times: string[], tz: string) {
  const local = dayInZone(tz);
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" });
  const days = new Map<string, number>();
  for (const stamp of times.slice().sort()) {
    const date = new Date(stamp);
    if (!Number.isFinite(+date)) continue;
    if (!days.has(local(stamp))) days.set(local(stamp), Number(clock.format(date)));
  }
  if (days.size < 5) return null;
  const hours = [...days.values()].sort((a, b) => a - b);
  const median = hours[Math.floor(hours.length / 2)];
  if (hours[Math.floor((hours.length - 1) / 2)] !== median) return null;
  return hours.filter((h) => Math.abs(h - median) <= 1).length >= days.size * 0.6 ? median : null;
}

export function nextPractice({ days, goals }: Awaited<ReturnType<typeof readPractice>>, day: string, hasMark: boolean, measured?: ReadonlySet<string>) {
  const weekday = new Date(day + "T00:00:00Z").getUTCDay();
  const start = shiftDay(day, -((weekday + 6) % 7));
  const week = days.filter((d) => d.day >= start && d.day <= day);
  const today = week.find((d) => d.day === day);
  const read =
    (today?.minutes ?? 0) < goals.minutes && week.filter((d) => d.minutes >= goals.minutes).length < goals.reading;
  const writingLeft = goals.writing - week.filter((d) => d.written).length;
  const write = !today?.written && writingLeft > 0;
  const speak = !today?.spoken && week.filter((d) => d.spoken).length < goals.speaking;
  const left = goals.reflection - week.filter((d) => d.reflected).length;
  const reflect = !today?.reflected && left > 0;
  if (speak && today?.written) return "explain";
  if (write && hasMark) return "passage";
  if (weekday === 0 && reflect) return "reflect";
  // When writing will need every remaining day this week, a fresh reading
  // session should not be a prerequisite. Never displace a same-day explanation.
  const daysLeft = 7 - ((weekday + 6) % 7);
  const due = writingLeft >= daysLeft && week.some(d => measured?.has(d.day));
  if (write && (today?.minutes || due)) return "write";
  if (read) return "read";
  if (write) return "write";
  if (speak) return "speak";
  if (reflect && left > 1) return "reflect";
  return null;
}

export async function intelligence(env: Env, tz: string, now = Date.now()) {
  const local = dayInZone(tz),
    day = local(now);
  const { snapshot: practice, measured } = await practiceEvidence(env, Number(day.slice(0, 4)), local);
  const [drafts, choice, times] = await Promise.all([
    env.DB.prepare(authored).all<WritingSample>(),
    passageChoice(env.DB, now),
    env.DB.prepare("SELECT at FROM practice_writing WHERE at >= ? AND at <= ? ORDER BY at DESC LIMIT 2500")
      .bind(new Date(now - 56 * 86400000).toISOString(), new Date(now).toISOString())
      .all<{ at: string }>(),
  ]);
  const active_hour =
    times.results.length === 2500
      ? null
      : writingHour(
          times.results.map((v) => v.at),
          tz,
        );
  const passage = choice?.mark;
  let intent: ReturnType<typeof nextPractice> = nextPractice(practice, day, !!passage, measured);
  let context;
  if (intent === "passage" && passage) {
    context = { ...passage, draft_id: await linkedDraft(env.DB, passage) };
  } else if (intent === "explain") {
    context = await writtenDraft(env.DB, now, local);
    if (!context) intent = "speak";
  }
  const action = intent === "passage" ? "write" : intent === "explain" ? "speak" : intent;
  const exercise = intent === "passage" && choice ? choice.reason : intent;
  const focus = action && exercise ? {
    action, ...(await phrase(env, exercise, now)), context,
    lead: practiceBrief(practice, day, action, measured),
    ...(exercise === "compare" && choice?.related ? { related: choice.related } : {}),
  } : null;
  return {
    day,
    focus,
    writing: { ...voice(drafts.results.map(ownText)), active_hour },
    reminder_hour:
      action === "write" && active_hour != null && active_hour >= 8 && active_hour <= 20 ? active_hour : null,
  };
}

// Compare a fixed 24-hour outcome window, including immediate exits. Use
// only mature assignments inside the shortest retention period (views).
export async function results({ DB }: Env, now = Date.now()) {
  const rows = await DB.prepare(
    `WITH trials AS (
    SELECT i.trial,substr(i.trial,1,instr(i.trial,'.')-1) AS arm,
      max(CASE WHEN f.action='view' AND f.opened=1 AND f.dwell_ms>=15000 AND f.depth>=0.50 THEN 1 ELSE 0 END) AS deep,
      (SELECT v.action FROM discover_feedback v WHERE v.trial=i.trial AND v.item_id=i.item_id
        AND v.action IN ('more','less') AND v.created_at BETWEEN i.shown_at-60000 AND i.shown_at+86400000
        ORDER BY v.created_at DESC,v.rowid DESC LIMIT 1) AS vote,
      max(CASE WHEN f.action='save' THEN 1 ELSE 0 END) AS saved
    FROM discover_impressions i LEFT JOIN discover_feedback f ON f.trial=i.trial AND f.item_id=i.item_id
      AND f.created_at BETWEEN i.shown_at-60000 AND i.shown_at+86400000
    WHERE i.shown_at BETWEEN ? AND ? GROUP BY i.trial
  ) SELECT arm,count(*) AS observed,sum(deep) AS deep,sum(saved) AS saved,
    total(vote='more') AS liked,total(vote='less') AS disliked
    FROM trials GROUP BY arm ORDER BY arm`,
  )
    .bind(now - 28 * 86400000, now - 86400000)
    .all();
  const [writing, direct_writing, writing_notes] = await Promise.all([
    writingOutcomes(DB, now),
    writingOutcomes(DB, now, "direct"),
    writingOutcomes(DB, now, "notes"),
  ]);
  return { arms: rows.results, writing, direct_writing, writing_notes };
}
