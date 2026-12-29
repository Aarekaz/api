import { expect, it } from "vitest";
import { nextPractice } from "../../services/intelligence";
import { practiceBrief } from "../../services/practice-brief";

const goals = { minutes: 30, reading: 5, writing: 3, speaking: 2, reflection: 1, publishing: 1 };
function entry(day: string, written = false, spoken = false) {
  return { day, minutes: 2, written, spoken, reflected: false, published: false, publications: 0 };
}
const history = { goals, picks: [], days: [
  entry("2026-12-24"), entry("2026-12-25", true), entry("2026-12-26", true, true),
  entry("2026-12-27"), entry("2027-01-01", true), entry("2027-01-02", true),
] };

const recorded = new Set(history.days.map(d => d.day));

it("uses closed local dates across New Year and separates activity from goal completion", () => {
  expect(practiceBrief(history, "2027-01-01", "write", new Set())).toBeUndefined();
  expect(practiceBrief(history, "2027-01-01", "write", recorded)).toBe("You read on 3 of the past 7 days and wrote on 2.");
  expect(practiceBrief(history, "2027-01-01", "speak", recorded)).toContain("practiced speaking on 1");
  expect(practiceBrief(history, "2027-01-01", "reflect", recorded)).toBeUndefined();
  expect(practiceBrief({ ...history, goals: { ...goals, reading: 0 } }, "2027-01-01", "write", recorded)).toBeUndefined();
  expect(practiceBrief({ ...history, days: [] }, "2027-01-01", "write", recorded)).toBeUndefined();
});

it("makes room for writing before the week runs out, without interrupting speaking or repeating a completed goal", () => {
  const week = { goals, picks: [], days: [entry("2026-12-28")] };
  expect(nextPractice(week, "2026-12-31", false)).toBe("read");
  expect(nextPractice(week, "2027-01-01", false, new Set())).toBe("read");
  expect(nextPractice(week, "2027-01-01", false, new Set(["2026-12-28"]))).toBe("write");
  expect(nextPractice({ ...week, days: [...week.days, entry("2027-01-01",true)] }, "2027-01-01", false)).toBe("explain");
  expect(nextPractice({ ...week, goals: { ...goals, writing: 0 } }, "2027-01-01", true)).toBe("read");
});
