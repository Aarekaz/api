import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { appErrors, body, fail, ok } from "../lib/http";
import { clientTokenCaller, isScopedClientToken } from "../middleware/auth";
import {
  authSecurity,
  okSchema,
  openApiJsonRequestBody,
  openApiRegistry,
  structuredCreatedResponses,
  structuredOkResponses,
} from "../schemas/openapi";
import {
  CLIENT_TOKEN_SCOPES,
  createClientToken,
  listClientTokens,
  revokeClientToken,
} from "../services/client-tokens";

// /v1/auth/tokens: revocable scoped personal tokens for browser extensions
// and local capture clients. Scoped tokens may only inspect /me.
const app = appErrors(new Hono<{ Bindings: Env }>(), "Client tokens request");

const tokenRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  token_prefix: z.string(),
  scope: z.enum(CLIENT_TOKEN_SCOPES),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});

const createdTokenSchema = tokenRecordSchema.extend({
  token: z.string().openapi({ description: "Returned once on creation; store securely." }),
});

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  scope: z.enum(CLIENT_TOKEN_SCOPES).default("capture"),
}).strict();

const idParams = z.object({ id: z.string().min(1).max(64) });

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/auth/tokens/me",
  tags: ["Inbox"],
  summary: "Inspect the current caller's token kind and scope",
  security: authSecurity,
  responses: structuredOkResponses(
    z.object({
      ok: z.literal(true),
      kind: z.enum(["owner", "client_token"]),
      id: z.string().optional(),
      name: z.string().optional(),
      scope: z.string(),
    }),
  ),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/auth/tokens",
  tags: ["Inbox"],
  summary: "List revocable extension and capture tokens (owner only)",
  security: authSecurity,
  responses: structuredOkResponses(z.object({ items: z.array(tokenRecordSchema) })),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/auth/tokens",
  tags: ["Inbox"],
  summary: "Create a revocable scoped capture token (owner only)",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(createBodySchema) },
  responses: structuredCreatedResponses(createdTokenSchema),
});

openApiRegistry.registerPath({
  method: "delete",
  path: "/v1/auth/tokens/{id}",
  tags: ["Inbox"],
  summary: "Revoke a client token immediately (owner only)",
  security: authSecurity,
  request: { params: idParams },
  responses: structuredOkResponses(okSchema),
});

// Registered before /:id so Hono resolves /me cleanly.
app.get("/me", (c) => {
  c.header("Cache-Control", "private, no-store");
  const caller = clientTokenCaller(c);
  if (caller) {
    return ok(c, {
      ok: true as const,
      kind: "client_token" as const,
      id: caller.id,
      name: caller.name,
      scope: caller.scope,
    });
  }
  return ok(c, {
    ok: true as const,
    kind: "owner" as const,
    scope: "all",
  });
});

app.get("/", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) return fail(c, 403, "Only the owner session can manage tokens");
  return ok(c, { items: await listClientTokens(c.env) });
});

app.post("/", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) return fail(c, 403, "Only the owner session can create tokens");
  const input = await body(c, createBodySchema);
  return c.json(await createClientToken(c.env, input), 201);
});

app.delete("/:id", async (c) => {
  c.header("Cache-Control", "private, no-store");
  if (isScopedClientToken(c)) return fail(c, 403, "Only the owner session can revoke tokens");
  await revokeClientToken(c.env, c.req.param("id"));
  return ok(c, { ok: true });
});

export default app;
