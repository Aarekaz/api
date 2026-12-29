import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import clientTokensRoute from "../../routes/client-tokens";
import linksRoute from "../../routes/links";
import highlightsRoute from "../../routes/highlights";
import documentsRoute, { captureRoute } from "../../routes/documents";
import intelligenceRoute from "../../routes/intelligence";
import { clearClientTokenCache, isCaptureTokenAllowed } from "../../services/client-tokens";
import { testD1 } from "../helpers/d1";

function setup() {
  const { DB } = testD1({ migrations: "all" });
  const env = { DB, API_TOKEN: "owner-secret", SITE_TOKEN: "site-secret" } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/auth/tokens", clientTokensRoute);
  app.route("/v1/links", linksRoute);
  app.route("/v1/highlights", highlightsRoute);
  app.route("/v1/documents", documentsRoute);
  app.route("/v1/capture", captureRoute);
  app.route("/v1/intelligence", intelligenceRoute);
  app.get("/v1/finance/summary", (c) => c.json({ ok: true }));
  app.get("/v1/health/whoop/overview", (c) => c.json({ ok: true }));
  app.post("/v1/documents/:id/publish", (c) => c.json({ ok: true }));
  app.delete("/v1/documents/:id", (c) => c.json({ ok: true }));
  app.put("/v1/documents/:id", (c) => c.json({ ok: true }));

  const req = (path: string, method = "GET", token = "owner-secret", payload?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      },
      env,
    );

  return { env, req };
}

describe("client tokens", () => {
  beforeEach(() => clearClientTokenCache());

  it("enforces a tight allowlist for capture tokens", () => {
    expect(isCaptureTokenAllowed("GET", "/v1/auth/tokens/me")).toBe(true);
    expect(isCaptureTokenAllowed("GET", "/v1/links/lookup")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/links")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/links/abc/page")).toBe(true);
    expect(isCaptureTokenAllowed("PUT", "/v1/links/abc/progress")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/highlights")).toBe(true);
    expect(isCaptureTokenAllowed("PATCH", "/v1/highlights/h1")).toBe(true);
    expect(isCaptureTokenAllowed("DELETE", "/v1/highlights/h1")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/capture")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/documents")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/intelligence/resonate")).toBe(true);
    expect(isCaptureTokenAllowed("POST", "/v1/intelligence/ask")).toBe(true);

    // Strictly disallowed
    expect(isCaptureTokenAllowed("GET", "/v1/auth/tokens")).toBe(false);
    expect(isCaptureTokenAllowed("POST", "/v1/auth/tokens")).toBe(false);
    expect(isCaptureTokenAllowed("DELETE", "/v1/auth/tokens/t1")).toBe(false);
    expect(isCaptureTokenAllowed("GET", "/v1/finance/summary")).toBe(false);
    expect(isCaptureTokenAllowed("GET", "/v1/health/whoop/overview")).toBe(false);
    expect(isCaptureTokenAllowed("GET", "/v1/journal")).toBe(false);
    expect(isCaptureTokenAllowed("GET", "/v1/vault/tree")).toBe(false);
    expect(isCaptureTokenAllowed("POST", "/v1/documents/d1/publish")).toBe(false);
    expect(isCaptureTokenAllowed("DELETE", "/v1/documents/d1")).toBe(false);
    expect(isCaptureTokenAllowed("PUT", "/v1/documents/d1")).toBe(false);
    expect(isCaptureTokenAllowed("GET", "/v1/links/stats")).toBe(false);
    expect(isCaptureTokenAllowed("GET", "/v1/documents/photos")).toBe(false);
  });

  it("creates, lists without hashes, authenticates, blocks out-of-scope routes, blocks publishing, and revokes", async () => {
    const { env, req } = setup();

    // Owner creates a token
    const createdRes = await req("/v1/auth/tokens", "POST", "owner-secret", { name: "Chrome MacBook" });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { id: string; name: string; token: string; token_prefix: string; scope: string };
    expect(created.token.startsWith("aos_ext_")).toBe(true);
    expect(created.scope).toBe("capture");
    expect(created.token_prefix).toBe(created.token.slice(0, 14));

    // Stored hashed only
    const dbRow = await env.DB.prepare("SELECT token_hash FROM client_tokens WHERE id = ?")
      .bind(created.id)
      .first<{ token_hash: string }>();
    expect(dbRow?.token_hash).toBeTruthy();
    expect(dbRow?.token_hash).not.toBe(created.token);

    // Owner list omits raw token and hash
    const listRes = await req("/v1/auth/tokens", "GET", "owner-secret");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { items: Record<string, unknown>[] };
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).not.toHaveProperty("token");
    expect(listed.items[0]).not.toHaveProperty("token_hash");

    // Token works on /me and capture/lookup routes
    const meRes = await req("/v1/auth/tokens/me", "GET", created.token);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ ok: true, kind: "client_token", id: created.id, name: "Chrome MacBook", scope: "capture" });

    const lookupRes = await req("/v1/links/lookup?url=https%3A%2F%2Fexample.com%2Fmissing", "GET", created.token);
    expect(lookupRes.status).toBe(200);
    expect(await lookupRes.json()).toEqual({ saved: false, link: null, highlights: [] });

    // Token is forbidden from managing tokens, reading finance/health, or publishing/deleting docs
    expect((await req("/v1/auth/tokens", "GET", created.token)).status).toBe(403);
    expect((await req("/v1/auth/tokens", "POST", created.token, { name: "Escalation" })).status).toBe(403);
    expect((await req("/v1/finance/summary", "GET", created.token)).status).toBe(403);
    expect((await req("/v1/health/whoop/overview", "GET", created.token)).status).toBe(403);
    expect((await req("/v1/documents/abc/publish", "POST", created.token, { version: 1 })).status).toBe(403);
    expect((await req("/v1/documents/abc", "DELETE", created.token)).status).toBe(403);

    // Token can create a note via capture and create a highlight, but CANNOT publish links/highlights
    const capRes = await req("/v1/capture", "POST", created.token, { text: "A reading thought\nDetails here" });
    expect(capRes.status).toBe(201);
    const capJson = (await capRes.json()) as { document: { id: string } };
    const hlRes = await req("/v1/highlights", "POST", created.token, { document_id: capJson.document.id, text: "Quoted line" });
    expect(hlRes.status).toBe(201);
    const hlJson = (await hlRes.json()) as { id: string };

    expect((await req(`/v1/highlights/${hlJson.id}`, "PATCH", created.token, { published: true })).status).toBe(403);
    expect((await req(`/v1/highlights/${hlJson.id}`, "PATCH", created.token, { note: "Private note ok" })).status).toBe(200);

    // Seed a link directly via DB so we don't hit network
    const now = "2026-12-29T12:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO documents (id, kind, title, slug, folder, body, visibility, created_at, updated_at) VALUES (?, 'link', ?, ?, 'Links', 'body', 'private', ?, ?)",
      ).bind("link-private-1", "Private Essay", "private-essay", now, now),
      env.DB.prepare(
        "INSERT INTO links (document_id, url, site) VALUES (?, ?, ?)",
      ).bind("link-private-1", "https://example.com/private-essay", "example.com"),
    ]);
    expect((await req("/v1/links/link-private-1", "PATCH", created.token, { published: true })).status).toBe(403);
    expect((await req("/v1/links/link-private-1", "PATCH", created.token, { share_notes: true })).status).toBe(403);
    expect((await req("/v1/links/link-private-1", "PATCH", created.token, { starred: true })).status).toBe(200);

    // Revoking immediately rejects the token
    expect((await req(`/v1/auth/tokens/${created.id}`, "DELETE", "owner-secret")).status).toBe(200);
    expect((await req("/v1/auth/tokens/me", "GET", created.token)).status).toBe(401);
  });
});
