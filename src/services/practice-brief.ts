import type { readPractice } from "./practice";
import { shiftDay } from "../utils/date";

type History = Awaited<ReturnType<typeof readPractice>>;
type Action = "read" | "write" | "speak" | "reflect";

// These are days with activity, never completions of the owner's goals.
// Restrict observations to closed local days. No causal claim about which
// activity came first or whether a recorded day improved anyone's writing.
export function practiceBrief(history: History, day: string, action: Action, measured: ReadonlySet<string>) {
  const start = shiftDay(day, -7);
  const days = history.days.filter(d => d.day >= start && d.day < day);
  const read = days.filter(d => measured.has(d.day)).length;
  const written = days.filter(d => d.written).length;
  const spoken = days.filter(d => d.spoken).length;
  const goals = history.goals;
  if (action === "write" && goals.reading && goals.writing && read >= 3 && read > written && written > 0) {
    return `You read on ${read} of the past 7 days and wrote on ${written}.`;
  }
  if (action === "speak" && goals.writing && goals.speaking && written >= 2 && written > spoken && spoken > 0) {
    return `You wrote on ${written} of the past 7 days and practiced speaking on ${spoken}.`;
  }
  if (action === "reflect" && goals.reflection && goals.writing && goals.speaking) {
    const paired = days.filter(d => d.written && d.spoken).length;
    if (paired >= 2) return `You wrote and practiced speaking on ${paired} of the past 7 days.`;
  }
  return undefined;
}
