import type { Env } from "../../types/env";
import { EXTRACTOR_VERSION } from "./extract";
import type { FxPost } from "./nonarticles";
import type { LinkRow } from "./store";

export type ArticleSource = { kind: "html"; url: string; html: string } | { kind: "x"; post: FxPost };
export interface ImportJob {
  document_id: string;
  state: "pending" | "ready" | "warning";
  attempts: number;
  next_at: string;
  original_key: string | null;
  source_key: string | null;
  body_hash: string | null;
  extractor_version?: number;
}

export const PENDING = "Reader recovery pending";
export const WARNING = "This copy may be incomplete";
export const laterAt = (now: Date, minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
export const WEEK = 7 * 24 * 60;

export function enqueue(env: Env, id: string, now: Date) {
  // waitUntil normally finishes first. This also covers a Worker stopped before it could start.
  return env.DB.prepare("INSERT OR IGNORE INTO article_imports (document_id, next_at, extractor_version) VALUES (?, ?, ?)")
    .bind(id, laterAt(now, 5), EXTRACTOR_VERSION);
}

export async function importJob(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM article_imports WHERE document_id = ?").bind(id).first<ImportJob>();
}

export async function bodyHash(body: string) {
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sum), x => x.toString(16).padStart(2, "0")).join("");
}

// No outgoing headers, reading metadata or notes. The page is data only, never served as HTML.
export async function storeSource(env: Env, id: string, source: ArticleSource) {
  const key = `reader/${id}/${crypto.randomUUID()}.json`;
  const stored = await env.R2_PRIVATE!.put(key, JSON.stringify(source), {
    httpMetadata: { contentType: "application/json", cacheControl: "private, no-store" },
  });
  if (!stored) throw new Error("Could not archive source");
  return key;
}

export async function archivedSource(env: Env, job: ImportJob): Promise<ArticleSource | null> {
  const key = job.source_key;
  if (!key || !key.startsWith(`reader/${job.document_id}/`)) return null;
  const file = await env.R2_PRIVATE!.get(key);
  if (!file) return null;
  return file.json<ArticleSource>();
}

export function finishJob(env: Env, link: LinkRow, now: Date, job: ImportJob,
                          key: string | null, hash: string | null, incomplete: boolean, audit: boolean) {
  const attempts = incomplete ? (audit ? 3 : job.attempts + 1) : 0;
  const state = !incomplete ? "ready" : attempts < 3 ? "pending" : "warning";
  const next = laterAt(now, state === "pending" ? (attempts === 1 ? 5 : 30) : WEEK);
  const statement = env.DB.prepare(`UPDATE article_imports
    SET original_key = COALESCE(original_key, ?), source_key = COALESCE(?, source_key),
        body_hash = ?, state = ?, attempts = ?, next_at = ?, extractor_version = ?
    WHERE document_id = ? AND EXISTS
    (SELECT 1 FROM documents WHERE id = ? AND version = ? AND deleted_at IS NULL)`)
    .bind(key, key, hash, state, attempts, next, EXTRACTOR_VERSION, link.id, link.id, link.version);
  return { statement, error: state === "pending" ? PENDING : state === "warning" ? WARNING : null };
}

// Old source objects can be retired only after the new reading copy commits.
// The first source stays available even when a later device render is better.
export async function discardSource(env: Env, key: string | null) {
  if (!key?.startsWith("reader/")) return;
  try { await env.R2_PRIVATE!.delete(key); }
  catch { console.error("Reader source cleanup failed"); }
}
