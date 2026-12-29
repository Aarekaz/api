import { JOURNAL_WHEN } from "./journal-words";
import type { Env } from "../types/env";
import { activePassageQuery, linkedDraftQuery, recentPassage, type Passage } from "./writing-signal";
import { publishNotePhotos, removeUnusedNotePhotos } from "./note-photos";
import {
  type DocumentKind,
  type DocumentStatus,
  type Visibility,
  KINDS,
  VISIBILITIES,
  slugify,
  ulid,
} from "./documents-core";

export interface DocumentRow {
  id: string;
  kind: DocumentKind;
  folder: string;
  title: string;
  slug: string;
  body: string;
  frontmatter_json: string | null;
  visibility: Visibility;
  status: DocumentStatus | null;
  post_id: number | null;
  source: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  deleted_at: string | null;
}

export class DocumentError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

const LIST_COLUMNS = "id, kind, folder, title, slug, visibility, status, post_id, source, created_at, updated_at, version";

export function present(row: DocumentRow, includeBody = true) {
  return {
    id: row.id,
    kind: row.kind,
    folder: row.folder,
    title: row.title,
    slug: row.slug,
    ...(includeBody ? { body: row.body, frontmatter: row.frontmatter_json ? JSON.parse(row.frontmatter_json) : {} } : {}),
    visibility: row.visibility,
    status: row.status,
    post_id: row.post_id,
    source: row.source,
    created_at: row.created_at,
    updated_at: row.updated_at,
    version: row.version,
  };
}

/**
 * Documents, most recently updated first: `limit + 1` of them, so the caller
 * can tell another page follows. `after` is the last page's [updated_at, id].
 */
export async function listDocuments(env: Env, query: {
  kind?: string; folder?: string; updatedSince?: string; includeBody?: boolean; includeDeleted?: boolean; limit?: number;
  after?: [string, string] | null;
}) {
  // Reading Trail opens stay in Discover/Finished until explicitly saved.
  // A direct Reader or highlight lookup by document ID remains possible.
  const where: string[] = ["(source IS NULL OR source NOT GLOB 'trail:*')"];
  const binds: unknown[] = [];
  if (!query.includeDeleted) where.push("deleted_at IS NULL");
  if (query.kind && (KINDS as string[]).includes(query.kind)) { where.push("kind = ?"); binds.push(query.kind); }
  if (query.folder !== undefined) { where.push("folder = ?"); binds.push(query.folder); }
  if (query.updatedSince) { where.push("updated_at > ?"); binds.push(query.updatedSince); }
  if (query.after) { where.push("(updated_at < ? OR (updated_at = ? AND id < ?))"); binds.push(query.after[0], query.after[0], query.after[1]); }
  const columns = query.includeBody ? "*" : LIST_COLUMNS;
  const limit = Math.min(Math.max(query.limit ?? 2000, 1), 5000) + 1;
  const sql = `SELECT ${columns}${query.includeDeleted ? ", deleted_at" : ""} FROM documents ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC, id DESC LIMIT ${limit}`;
  const { results } = await env.DB.prepare(sql).bind(...binds).all<DocumentRow>();
  return results;
}

export async function getDocument(env: Env, id: string): Promise<DocumentRow> {
  const row = await env.DB.prepare("SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL").bind(id).first<DocumentRow>();
  if (!row) throw new DocumentError("Document not found", 404);
  return row;
}

/**
 * `base`, else the first free `base-2` … `base-499`, else `base-` and a random
 * tail. One read of the taken slugs (a range on the unique slug index: every
 * slug starting `base-` sorts below `base.`), not one per candidate.
 */
export async function uniqueSlug(env: Env, base: string): Promise<string> {
  const { results } = await env.DB.prepare("SELECT slug FROM documents WHERE slug = ? OR (slug >= ? AND slug < ?)")
    .bind(base, `${base}-`, `${base}.`).all<{ slug: string }>();
  const taken = new Set(results.map((row) => row.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 500; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${ulid().slice(-6).toLowerCase()}`;
}

export interface DocumentInput {
  kind?: unknown; title?: unknown; body?: unknown; folder?: unknown;
  frontmatter?: unknown; visibility?: unknown; status?: unknown; version?: unknown;
  practice_start?: unknown;
}

function asString(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) throw new DocumentError(`${field} must be a string under ${max} characters`, 400);
  return value;
}

export async function createDocument(env: Env, input: DocumentInput, now = new Date(), captureID?: string): Promise<DocumentRow> {
  if (input.practice_start !== undefined && input.practice_start !== false) {
    const sources = (input.frontmatter as { readingSources?: unknown } | null)?.readingSources;
    if (input.practice_start !== true || captureID || input.kind !== "writing" || input.visibility !== "private"
      || !Array.isArray(sources) || sources.length !== 1 || input.title !== "Untitled"
      || input.body !== "# Untitled\n\n" || input.folder !== "Writing/Drafts") {
      throw new DocumentError("Expected an empty private Practice draft", 400);
    }
    const mark = await recentPassage(env.DB, now.getTime());
    if (!mark || mark.document_id !== sources[0]?.link || mark.highlight_id !== sources[0]?.passage) {
      throw new DocumentError("This passage has changed", 409);
    }
    const frontmatter = { readingSources: [{ link: mark.document_id, passage: mark.highlight_id }] };
    return (await insertDocument(env, { ...input, frontmatter }, now, null, mark)).row;
  }
  return (await insertDocument(env, input, now, captureID ? "capture:" + captureID.toLowerCase() : null)).row;
}

/** Only server-generated, namespaced receipts go into the unique source column. */
export async function insertDocument(env: Env, input: DocumentInput, now: Date, source: string | null, practice?: Passage) {
  const kind = (input.kind ?? "note") as DocumentKind;
  if (!KINDS.includes(kind)) throw new DocumentError("Unknown kind", 400);
  const title = asString(input.title, 300, "title")?.trim() || (kind === "journal" ? now.toISOString().slice(0, 10) : "Untitled");
  const body = asString(input.body, 1_000_000, "body") ?? "";
  const folder = asString(input.folder, 200, "folder") ?? (kind === "journal" ? "Journal" : kind === "writing" ? "Writing" : "");
  let visibility = (input.visibility ?? (kind === "journal" ? "locked" : "private")) as Visibility;
  if (!VISIBILITIES.includes(visibility)) throw new DocumentError("Unknown visibility", 400);
  if (kind === "journal") visibility = "locked";
  if (visibility === "public") visibility = "private";
  const status: DocumentStatus | null = kind === "writing" ? "draft" : null;
  const frontmatter = input.frontmatter && typeof input.frontmatter === "object" ? JSON.stringify(input.frontmatter) : null;

  const id = ulid(now.getTime());
  const slug = await uniqueSlug(env, slugify(title));
  const stamp = now.toISOString();
  // Check and insert in one statement. Two devices starting the same exercise
  // converge without adding a permanent lock on future, explicitly new drafts.
  const values = "?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1";
  const insert = practice
    ? `SELECT ${values} WHERE EXISTS (${activePassageQuery}) AND NOT EXISTS (${linkedDraftQuery})`
    : `VALUES (${values})`;
  const refs = practice ? [practice.document_id, practice.highlight_id] : [];
  const result = await env.DB.prepare(
    `INSERT INTO documents (id, kind, folder, title, slug, body, frontmatter_json, visibility, status, post_id, source, created_at, updated_at, version)
     ${insert}
     ON CONFLICT(source) DO NOTHING`,
  ).bind(id, kind, folder, title, slug, body, frontmatter, visibility, status, source, stamp, stamp,
    ...refs, ...refs).run();
  if (practice && !result.meta.changes) {
    const existing = await env.DB.prepare(`SELECT * FROM documents WHERE id=(${linkedDraftQuery}) AND EXISTS (${activePassageQuery})`)
      .bind(...refs, ...refs).first<DocumentRow>();
    if (!existing) throw new DocumentError("This draft has changed", 409);
    return { row: existing, created: false };
  }
  if (source && !result.meta.changes) {
    const existing = await env.DB.prepare("SELECT * FROM documents WHERE source = ? AND deleted_at IS NULL").bind(source).first<DocumentRow>();
    if (!existing || existing.kind !== kind) throw new DocumentError("Document not found", 404);
    return { row: existing, created: false };
  }
  return { row: await getDocument(env, id), created: true };
}

/**
 * Saves with optimistic concurrency: `version` must be the one you loaded.
 * The previous version is kept in document_versions first.
 */
export async function saveDocument(env: Env, id: string, input: DocumentInput, now = new Date()): Promise<DocumentRow> {
  const expected = typeof input.version === "number" ? input.version : NaN;
  if (!Number.isInteger(expected)) throw new DocumentError("version is required (the one you loaded)", 400);
  const current = await getDocument(env, id);
  if (current.version !== expected) throw new DocumentError("This document changed since you loaded it", 409);

  const title = asString(input.title, 300, "title")?.trim() || current.title;
  const body = asString(input.body, 1_000_000, "body") ?? current.body;
  const folder = asString(input.folder, 200, "folder") ?? current.folder;

  // A page can change what it is: note, journal or writing. Live writing has to
  // be unpublished first, so nothing disappears from the site by accident.
  const kind = (input.kind ?? current.kind) as DocumentKind;
  const pages: DocumentKind[] = ["note", "journal", "writing"];
  if (kind !== current.kind && (!pages.includes(kind) || !pages.includes(current.kind))) {
    throw new DocumentError("Only notes, journal entries and writing can change into each other", 400);
  }
  if (kind !== current.kind && current.kind === "writing" && current.status === "published") {
    throw new DocumentError("Unpublish this piece before changing what it is", 400);
  }
  const status: DocumentStatus | null = kind === current.kind ? current.status : kind === "writing" ? "draft" : null;

  let visibility = (input.visibility ?? current.visibility) as Visibility;
  if (!VISIBILITIES.includes(visibility)) throw new DocumentError("Unknown visibility", 400);
  if (kind === "journal") visibility = "locked";
  else if (current.kind === "journal" && visibility === "locked") visibility = "private";
  if (status === "published") visibility = "public";
  else if (visibility === "public") visibility = "agents";
  const frontmatter = input.frontmatter && typeof input.frontmatter === "object"
    ? JSON.stringify(input.frontmatter) : current.frontmatter_json;
  const stamp = now.toISOString();

  const [, update] = await env.DB.batch<DocumentRow>([
    env.DB.prepare(
      "INSERT OR IGNORE INTO document_versions (document_id, version, title, body, frontmatter_json, saved_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(id, current.version, current.title, current.body, current.frontmatter_json, current.updated_at),
    env.DB.prepare(
      `UPDATE documents SET kind = ?, status = ?, title = ?, body = ?, folder = ?, visibility = ?, frontmatter_json = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND version = ? AND deleted_at IS NULL RETURNING *`,
    ).bind(kind, status, title, body, folder, visibility, frontmatter, stamp, id, expected),
  ]);
  const saved = update.results[0];
  if (!saved) throw new DocumentError("This document changed since you loaded it", 409);
  if (saved.kind !== "writing" || saved.status !== "published" || !saved.post_id) return saved;

  // Image work can outlive a later save or unpublish. Only refresh the still-live
  // post of this exact revision. An autosave can never set published_at.
  try {
    const content = await publishNotePhotos(env, postContent(saved.body), () => stillCurrent(env, saved));
    const result = await env.DB.prepare(
      `UPDATE posts SET title = ?, summary = ?, content = ?, updated_at = ?
       WHERE id = ? AND published_at IS NOT NULL AND EXISTS (${reviewedWriting})`,
    ).bind(saved.title, summarize(saved.body), content, stamp, saved.post_id, ...revision(saved)).run();
    return result.meta.changes ? saved : getDocument(env, id);
  } finally {
    await removeUnusedNotePhotos(env, current.body, saved.body);
  }
}

export async function deleteDocument(env: Env, id: string, now = new Date()) {
  const result = await env.DB.prepare(
    `UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL
     AND status IS NOT 'published'
     AND NOT EXISTS (SELECT 1 FROM posts WHERE id = documents.post_id AND published_at IS NOT NULL)`,
  ).bind(now.toISOString(), now.toISOString(), id).run();
  if (!result.meta.changes) {
    const doc = await getDocument(env, id);
    throw new DocumentError(`Unpublish “${doc.title}” before deleting it.`, 409);
  }
}

/** First paragraph of plain text, for the post summary. */
export function summarize(body: string): string | null {
  const paragraph = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith("#") && !p.startsWith("!["));
  if (!paragraph) return null;
  const text = paragraph.replace(/[*_`>#\[\]]/g, "").replace(/\s+/g, " ").trim();
  return text.length > 220 ? text.slice(0, 217).trimEnd() + "…" : text;
}

/** Body without a leading `# Title` line, which the site renders separately. */
export function postContent(body: string): string {
  return body.replace(/^#\s+.*\n+/, "");
}

const reviewedWriting = `SELECT 1 FROM documents WHERE id = ? AND version = ? AND kind = 'writing'
  AND status IS ? AND post_id IS ? AND deleted_at IS NULL`;
const revision = (doc: DocumentRow) => [doc.id, doc.version, doc.status, doc.post_id];
const stillCurrent = async (env: Env, doc: DocumentRow) =>
  Boolean(await env.DB.prepare(reviewedWriting).bind(...revision(doc)).first());

/** The post and its document change in one transaction, both conditional on the reviewed revision. */
export async function setPublished(env: Env, id: string, published: boolean, version?: number, now = new Date()): Promise<DocumentRow> {
  const doc = await getDocument(env, id);
  if (doc.kind !== "writing") throw new DocumentError("Only writing can be published", 400);
  if (version !== undefined && version !== doc.version) throw new DocumentError("This document changed since you loaded it", 409);
  const stamp = now.toISOString();
  // A first publication can still be preparing images. Even a hide that
  // finds no post must invalidate that pending publication's revision.
  if (!published && !doc.post_id) {
    const hidden = await env.DB.prepare(
      "UPDATE documents SET version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND deleted_at IS NULL RETURNING *",
    ).bind(stamp, id, doc.version).first<DocumentRow>();
    if (!hidden) throw new DocumentError("This document changed since you loaded it", 409);
    return hidden;
  }
  try {
    const content = published ? await publishNotePhotos(env, postContent(doc.body), () => stillCurrent(env, doc)) : postContent(doc.body);
    let write: D1PreparedStatement;
    if (doc.post_id) {
      write = env.DB.prepare(
        `UPDATE posts SET title = ?, summary = ?, content = ?,
         published_at = CASE WHEN ? THEN COALESCE(published_at, ?) ELSE NULL END, updated_at = ?
         WHERE id = ? AND EXISTS (${reviewedWriting})`,
      ).bind(doc.title, summarize(doc.body), content, Number(published), stamp, stamp, doc.post_id, ...revision(doc));
    } else {
      const clash = await env.DB.prepare("SELECT id FROM posts WHERE slug = ?").bind(doc.slug).first();
      const slug = clash ? `${doc.slug}-${id.slice(-4).toLowerCase()}` : doc.slug;
      write = env.DB.prepare(
        `INSERT INTO posts (slug, title, summary, content, published_at, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${reviewedWriting})`,
      ).bind(slug, doc.title, summarize(doc.body), content, stamp, stamp, stamp, ...revision(doc));
    }
    // changes() is the preceding post write in this transaction. A losing
    // publish must neither attach another post nor advance the document.
    const [, result] = await env.DB.batch<DocumentRow>([
      write,
      env.DB.prepare(
        `UPDATE documents SET status = ?, visibility = ?, post_id = COALESCE(post_id, last_insert_rowid()),
         updated_at = ?, version = version + 1 WHERE id = ? AND changes() = 1 RETURNING *`,
      ).bind(published ? "published" : "draft", published ? "public" : "agents", stamp, id),
    ]);
    if (!result.results[0]) throw new DocumentError("This document changed since you loaded it", 409);
    return result.results[0];
  } finally {
    await removeUnusedNotePhotos(env, doc.body);
  }
}

// Direct owner search keeps its existing scope. Ask has a narrower, explicit
// scope applied before FTS snippets are returned or the result limit is used.
export function searchStatement(env: Env, q: string, limit: number, ask?: { journal: boolean }) {
  const terms = q.replace(/["*()^:]/g, " ").split(/\s+/).filter(Boolean).slice(0, 8);
  if (terms.length === 0) return env.DB.prepare("SELECT 1 WHERE 0");
  const match = terms.map((t) => `"${t}"*`).join(" ");
  return env.DB.prepare(
    `SELECT d.id, d.kind, d.folder, d.title, d.slug, d.visibility, d.status, d.updated_at,
            ${ask?.journal ? `CASE WHEN d.kind='journal' THEN ${JOURNAL_WHEN} END AS happened_at,` : ""}
            snippet(documents_fts, 1, '[', ']', '…', 12) AS snippet
       FROM documents_fts JOIN documents d ON d.rowid = documents_fts.rowid
      WHERE documents_fts MATCH ? AND d.deleted_at IS NULL
        ${ask ? `AND ((d.kind != 'journal' AND d.visibility != 'locked') ${ask.journal ? "OR d.kind='journal'" : ""})` : ""}
        AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
      ORDER BY rank LIMIT ?`,
  ).bind(match, Math.min(limit, 100));
}

export async function searchDocuments(env: Env, q: string, limit = 30) {
  return (await searchStatement(env, q, limit).all()).results;
}

export const INBOX_FOLDER = "Inbox";

/**
 * A capture becomes its own note in the Inbox section: the first line is the
 * title, the rest is the body. Sort it, move it or turn it into writing later.
 * Shared photos (their addresses, from POST /v1/documents/photos) follow the
 * words, one to a paragraph. With no words to name it, or only a link, the
 * note is called "Photo" ("3 photos") and the link stays in its body.
 */
export async function captureToInbox(env: Env, text: string, now = new Date(),
  options: { photos?: string[]; textIsLink?: boolean; captureID?: string } = {}): Promise<DocumentRow> {
  const trimmed = text.trim();
  const photos = options.photos ?? [];
  if (!trimmed && photos.length === 0) throw new DocumentError("text is required", 400);
  let title: string;
  let remainder: string;
  if (trimmed && !(photos.length > 0 && options.textIsLink)) {
    const [first, ...rest] = trimmed.split("\n");
    const line = first.replace(/^#+\s*/, "").trim();
    title = line.length > 80 ? line.slice(0, 77).trimEnd() + "…" : line;
    remainder = (line.length > 80 ? trimmed : rest.join("\n")).trim();
  } else {
    title = photos.length === 1 ? "Photo" : `${photos.length} photos`;
    remainder = trimmed;
  }
  const content = [remainder, ...photos.map((url) => `![](${url})`)].filter(Boolean).join("\n\n");
  const body = `# ${title}\n\n${content}${content ? "\n" : ""}`;
  return createDocument(env, { kind: "note", title, body, folder: INBOX_FOLDER }, now, options.captureID);
}
