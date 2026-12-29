import { z } from "zod";

const weekly = z.number().int().min(0).max(7);
export const practiceGoals = z.object({
  minutes: z.number().int().min(1).max(120),
  reading: weekly,
  writing: weekly,
  speaking: weekly,
  reflection: weekly,
  publishing: z.number().int().min(0).max(12),
}).strict();

export const practiceQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  tz: z.string().min(1).max(80).optional(),
});

export const practiceMark = z.object({
  day: z.string().date().regex(/^(20\d\d|2100)-/),
  kind: z.enum(["spoken", "reflected", "written"]),
}).strict();

export const practicePatch = z.union([
  z.object({ goals: practiceGoals.partial().strict().refine(value => Object.keys(value).length > 0) }).strict(),
  z.object({ pick: z.object({ id: z.number().int().positive().safe(), selected: z.boolean() }).strict() }).strict(),
]);

export const practiceSnapshot = z.object({
  days: z.array(z.object({
    day: z.string().date(),
    minutes: z.number(),
    book_minutes: z.number().positive().optional(),
    written: z.boolean(),
    spoken: z.boolean(),
    reflected: z.boolean(),
    published: z.boolean(),
    publications: z.number().int(),
  })),
  goals: practiceGoals,
  picks: z.array(z.number().int()),
});
