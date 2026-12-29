import { Hono } from "hono";
import type { Env } from "../types/env";
import { appErrors, body, fail, ok, parse } from "../lib/http";
import { apiTags, authSecurity, okSchema, openApiJsonRequestBody, openApiRegistry, structuredOkResponses } from "../schemas/openapi";
import { practiceMark, practicePatch, practiceQuery, practiceSnapshot } from "../schemas/practice";
import { readPractice, recordPractice, setPhotoPick, setPracticeGoals } from "../services/practice";
import { dayInZone } from "../utils/date";

const app = appErrors(new Hono<{ Bindings: Env }>(), "Practice request");
const tags = ["Practice"];
apiTags.push({
  name: tags[0],
  description: "Owner-only practice goals, completed days and private photo shortlist. "
    + "Fetch a year in the owner's time zone. Send only the calendar day and kind for speaking, reflection or manual writing. "
    + "Audio stays on the device. Picking a photo never publishes it or changes the website.",
});
openApiRegistry.registerPath({
  method: "get", path: "/v1/practice", tags, security: authSecurity,
  summary: "Practice days for a year, including the preceding six days for New Year weeks",
  description: "Only days with activity. Days recorded as dates are preserved. Book time is split across local dates and overlaps count once. Book time, writing saves and publication times use tz (IANA, default UTC). "
    + "Writing revisions count from the installation of practice tracking. Publications count currently published posts. Goals and Picks apply across years.",
  request: { query: practiceQuery }, responses: structuredOkResponses(practiceSnapshot),
});
openApiRegistry.registerPath({
  method: "patch", path: "/v1/practice", tags, security: authSecurity,
  summary: "Set goals, or select or remove one private photo pick",
  description: "Send only changed goals. Minutes (1–120, default 30) is the shared daily target in Today, Inbox and Practice. Weekly day and monthly publishing targets can be disabled with zero.",
  request: { body: openApiJsonRequestBody(practicePatch) }, responses: structuredOkResponses(okSchema),
});
openApiRegistry.registerPath({
  method: "put", path: "/v1/practice/day", tags, security: authSecurity,
  summary: "Mark a completed practice on a local calendar day. Repeating it is safe.",
  request: { body: openApiJsonRequestBody(practiceMark) }, responses: structuredOkResponses(okSchema),
});

app.get("/", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const { year, tz } = parse(practiceQuery, c.req.query());
  let localDay;
  try { localDay = dayInZone(tz ?? "UTC"); }
  catch { return fail(c, 400, "Unknown time zone"); }
  return ok(c, await readPractice(c.env, year, localDay));
});

app.patch("/", async (c) => {
  const patch = await body(c, practicePatch);
  if ("goals" in patch) await setPracticeGoals(c.env, patch.goals);
  else if (!await setPhotoPick(c.env, patch.pick.id, patch.pick.selected)) return fail(c, 404, "Photo not found");
  return ok(c, { ok: true });
});

app.put("/day", async (c) => {
  await recordPractice(c.env, await body(c, practiceMark));
  return ok(c, { ok: true });
});

export default app;
