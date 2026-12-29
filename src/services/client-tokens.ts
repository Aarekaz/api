import type { Env } from "../types/env";
import { DocumentError } from "./documents";
import { ulid } from "./documents-core";
import { createOAuthState, hashOAuthState } from "./oauth-crypto";

// Revocable, narrowly scoped bearer tokens for browser extensions and local
// capture helpers. Raw tokens are returned once on creation and never stored.

export const CLIENT_TOKEN_PREFIX = "aos_ext_";
export const CLIENT_TOKEN_SCOPES = ["capture"] as const;
export type ClientTokenScope = (typeof CLIENT_TOKEN_SCOPES)[number];

export interface ClientTokenCaller {
  id: string;
  name: string;
  scope: ClientTokenScope;
}

export interface ClientTokenRecord {
  id: string;
  name: string;
  token_prefix: string;
  scope: ClientTokenScope;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreatedClientToken extends ClientTokenRecord {
  token: string;
}

const TOKEN_CACHE_MS = 2 * 60 * 1000;
const LAST_USED_THROTTLE_MS = 15 * 60 * 1000;

type CacheEntry = { caller: ClientTokenCaller; expiresAt: number };
const tokenCache = new Map<string, CacheEntry>();
const lastUsedCache = new Map<string, number>();

export function clearClientTokenCache(): void {
  tokenCache.clear();
  lastUsedCache.clear();
}

const missingTable = (error: unknown) =>
  error instanceof Error && /no such table:\s*client_tokens/i.test(error.message);

function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Allowlist for `scope === "capture"`. Scoped extension tokens may read and
 * save private links, highlights, notes, drafts, and run private memory/Ask,
 * but cannot publish to anuragd.me, delete documents, manage tokens, or read
 * sensitive spaces (finance, health, journal CRUD, vault, admin, exports).
 */
export function isCaptureTokenAllowed(method: string, rawPath: string): boolean {
  const m = method.toUpperCase();
  const path = normalizePath(rawPath);

  if (m === "GET" && path === "/v1/auth/tokens/me") return true;

  if (m === "GET") {
    return (
      path === "/v1/links" ||
      path === "/v1/links/lookup" ||
      path === "/v1/links/tags" ||
      /^\/v1\/links\/(?!stats$|files$)[^/]+$/.test(path) ||
      path === "/v1/highlights" ||
      path === "/v1/documents" ||
      /^\/v1\/documents\/(?!photos$)[^/]+$/.test(path) ||
      path === "/v1/intelligence/models" ||
      path === "/v1/books"
    );
  }

  if (m === "POST") {
    return (
      path === "/v1/links" ||
      path === "/v1/links/files" ||
      /^\/v1\/links\/[^/]+\/(page|book|archive|unarchive|read|unread|progress)$/.test(path) ||
      path === "/v1/highlights" ||
      path === "/v1/capture" ||
      path === "/v1/documents" ||
      path === "/v1/intelligence/resonate" ||
      path === "/v1/intelligence/ask" ||
      path === "/v1/books"
    );
  }

  if (m === "PUT") {
    return /^\/v1\/links\/[^/]+\/progress$/.test(path);
  }

  if (m === "PATCH") {
    return (
      /^\/v1\/links\/(?!files$)[^/]+$/.test(path) ||
      /^\/v1\/highlights\/[^/]+$/.test(path)
    );
  }

  if (m === "DELETE") {
    return /^\/v1\/highlights\/[^/]+$/.test(path);
  }

  return false;
}

export async function createClientToken(
  env: Env,
  input: { name: string; scope?: ClientTokenScope },
  now = new Date(),
): Promise<CreatedClientToken> {
  const name = input.name.trim();
  if (!name || name.length > 80) {
    throw new DocumentError("Token name must be between 1 and 80 characters", 400);
  }
  const scope: ClientTokenScope = input.scope ?? "capture";
  const secret = await createOAuthState(48);
  const rawToken = `${CLIENT_TOKEN_PREFIX}${secret}`;
  const tokenPrefix = rawToken.slice(0, 14);
  const tokenHash = await hashOAuthState(rawToken);
  const id = ulid(now.getTime());
  const createdAt = now.toISOString();

  await env.DB.prepare(
    `INSERT INTO client_tokens (id, name, token_hash, token_prefix, scope, created_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).bind(id, name, tokenHash, tokenPrefix, scope, createdAt).run();

  return {
    id,
    name,
    token: rawToken,
    token_prefix: tokenPrefix,
    scope,
    created_at: createdAt,
    last_used_at: null,
    revoked_at: null,
  };
}

export async function listClientTokens(env: Env): Promise<ClientTokenRecord[]> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, name, token_prefix, scope, created_at, last_used_at, revoked_at
       FROM client_tokens
       ORDER BY created_at DESC, id DESC`,
    ).all<ClientTokenRecord>();
    return results ?? [];
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
}

export async function revokeClientToken(env: Env, id: string, now = new Date()): Promise<void> {
  const result = await env.DB.prepare(
    "UPDATE client_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
  ).bind(now.toISOString(), id).run();
  if ((result.meta?.changes ?? 0) !== 1) {
    throw new DocumentError("Token not found", 404);
  }
  clearClientTokenCache();
}

export async function verifyClientToken(
  env: Env,
  rawToken: string,
  now = Date.now(),
): Promise<ClientTokenCaller | null> {
  if (!env.DB || !rawToken.startsWith(CLIENT_TOKEN_PREFIX) || rawToken.length < 32) {
    return null;
  }
  const tokenHash = await hashOAuthState(rawToken);
  const cached = tokenCache.get(tokenHash);
  if (cached && cached.expiresAt > now) {
    return cached.caller;
  }
  try {
    const row = await env.DB.prepare(
      "SELECT id, name, scope FROM client_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    ).bind(tokenHash).first<{ id: string; name: string; scope: string }>();
    if (!row || !(CLIENT_TOKEN_SCOPES as readonly string[]).includes(row.scope)) {
      tokenCache.delete(tokenHash);
      return null;
    }
    const caller: ClientTokenCaller = {
      id: row.id,
      name: row.name,
      scope: row.scope as ClientTokenScope,
    };
    if (tokenCache.size > 64) tokenCache.clear();
    tokenCache.set(tokenHash, { caller, expiresAt: now + TOKEN_CACHE_MS });
    return caller;
  } catch (error) {
    if (missingTable(error)) return null;
    throw error;
  }
}

export async function touchClientToken(env: Env, id: string, now = Date.now()): Promise<void> {
  const prev = lastUsedCache.get(id);
  if (prev && now - prev < LAST_USED_THROTTLE_MS) return;
  if (lastUsedCache.size > 64) lastUsedCache.clear();
  lastUsedCache.set(id, now);
  try {
    await env.DB.prepare("UPDATE client_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(new Date(now).toISOString(), id).run();
  } catch {
    // Non-critical usage timestamp; never fail the request over it.
  }
}
