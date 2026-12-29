import { Hono } from "hono";
import { appErrors, fail, ok } from "../lib/http";
import { aniListSnapshot, readAniList } from "../services/anilist";
import { authSecurity, openApiRegistry, openApiResponse, structuredErrorSchema, structuredOkResponses } from "../schemas/openapi";
import type { Env } from "../types/env";

const app = appErrors(new Hono<{ Bindings: Env }>(), "AniList request");
openApiRegistry.registerPath({
  method: "get", path: "/v1/anilist", tags: ["Shelf"], security: authSecurity,
  summary: "Owner's last complete AniList snapshot. Progress counts chapters or episodes and scores are out of 100.",
  responses: { ...structuredOkResponses(aniListSnapshot), 503: openApiResponse(structuredErrorSchema, "No completed sync yet") },
});

app.get("/", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const data = await readAniList(c.env);
  return data ? ok(c, data) : fail(c, 503, "AniList is unavailable");
});

export default app;
