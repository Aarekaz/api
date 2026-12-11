import type { Env } from "../../types/env";
import { HttpError } from "../../lib/http";
import { createDocument, deleteDocument } from "../documents";
import { ulid } from "../documents-core";
import { existingBook, getBook, matchShelfItem, privateBucket, type BookRow } from "../books";
import { getLink, type LinkRow } from "./store";

// PDFs shared as files (from Messages, Files, Mail) rather than as links. The
// file lives in the private bucket at links/<sha256>.pdf and the link's URL is
// its own address on this API, /v1/links/files/<sha256>.pdf, read with the
// bearer token like every /v1 route. So a file is a link like any other: it
// lands in the Inbox, keeps progress and highlights, and the same file shared
// twice is the same link. No column is added: the URL carries the fingerprint.
//
// Moving one to Books makes a book of the same stored file (nothing is copied),
// carries its highlights and reading position over, and removes the link.

/** A Worker takes about 100 MB a request; bigger files go to Books, which uploads in parts. */
export const MAX_LINK_FILE = 95 * 1024 * 1024;

const apiBase = (env: Env) => env.API_BASE_URL?.replace(/\/$/, "") || "https://api.anuragd.me";
const FILE_PATH = /^\/v1\/links\/files\/([0-9a-f]{64})\.pdf$/;

export const linkFileKey = (sha256: string) => `links/${sha256}.pdf`;
export const linkFileUrl = (env: Env, sha256: string) => `${apiBase(env)}/v1/links/files/${sha256}.pdf`;

/** The stored file's SHA-256 when this link is a shared file, else null. */
export function linkFileSha(env: Env, url: string): string | null {
  try {
    const u = new URL(url);
    if (u.host !== new URL(apiBase(env)).host) return null;
    return u.pathname.match(FILE_PATH)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const isPDF = (bytes: ArrayBuffer) => {
  const head = new Uint8Array(bytes, 0, Math.min(1024, bytes.byteLength));
  // "%PDF" near the start (some writers put a little junk first, as readers allow).
  for (let i = 0; i + 3 < head.length; i++) if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46) return true;
  return false;
};

/** "Management-Time-Whos-Got-The-Monkey.pdf" → "Management Time Whos Got The Monkey". */
export function titleFromFilename(filename: string | null | undefined): string {
  const base = (filename ?? "").split(/[\\/]/).pop() ?? "";
  const words = base.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return words || "Untitled PDF";
}

export interface LinkFileInput {
  filename?: string | null;
  /** The PDF's own title, read on the device. Wins over the filename. */
  title?: string | null;
  /** The first lines of its text, read on the device, for the Inbox row. */
  excerpt?: string | null;
  /** How many words it has, for the reading time. */
  words?: number | null;
}

/** Saves a PDF file to the Inbox; the same file again answers the link it already is (brought back if deleted). */
export async function saveLinkFile(env: Env, bytes: ArrayBuffer, input: LinkFileInput, now = new Date()): Promise<{ link: LinkRow; created: boolean }> {
  if (bytes.byteLength === 0) throw new HttpError(400, "The file is empty");
  if (bytes.byteLength > MAX_LINK_FILE) throw new HttpError(413, "This PDF is over 95 MB. Add it to Books instead");
  if (!isPDF(bytes)) throw new HttpError(415, "Only PDF files can be saved to the Inbox");
  const bucket = privateBucket(env);
  const sha = await sha256Hex(bytes);
  const url = linkFileUrl(env, sha);
  const stamp = now.toISOString();

  const existing = await env.DB.prepare("SELECT document_id FROM links WHERE url = ?").bind(url).first<{ document_id: string }>();
  if (existing) {
    await env.DB.prepare("UPDATE documents SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL")
      .bind(stamp, existing.document_id).run();
    if (!(await bucket.head(linkFileKey(sha)))) await putFile(bucket, sha, bytes);
    return { link: await getLink(env, existing.document_id), created: false };
  }

  if (!(await bucket.head(linkFileKey(sha)))) await putFile(bucket, sha, bytes);
  const title = (input.title?.trim() || titleFromFilename(input.filename)).slice(0, 300);
  const excerpt = input.excerpt?.replace(/\s+/g, " ").trim().slice(0, 300) || null;
  const minutes = input.words && input.words > 0 ? Math.max(1, Math.round(input.words / 230)) : null;
  const doc = await createDocument(env, { kind: "link", title, body: "", folder: "Links", frontmatter: { url } }, now);
  // Fetched now: there is no page to read on a server, the device opens the file itself.
  await env.DB.prepare("INSERT INTO links (document_id, url, site, excerpt, reading_minutes, fetched_at) VALUES (?, ?, NULL, ?, ?, ?)")
    .bind(doc.id, url, excerpt, minutes, stamp).run();
  return { link: await getLink(env, doc.id), created: true };
}

async function putFile(bucket: R2Bucket, sha: string, bytes: ArrayBuffer) {
  await bucket.put(linkFileKey(sha), bytes, {
    httpMetadata: { contentType: "application/pdf", cacheControl: "private, max-age=31536000, immutable" },
    customMetadata: { sha256: sha },
  });
}

// MARK: Moving to Books

export interface MoveToBooks {
  /** A book the app already uploaded (a PDF saved by its web address); without it, the link's own file becomes the book. */
  book_id?: string;
  title?: string | null;
  author?: string | null;
  page_count?: number | null;
}

/** A PDF locator, the same JSON the app writes for a page (ReadingLocator.pdf). */
export function pdfLocator(page: number, pageCount: number | null, text?: string) {
  const total = !pageCount || pageCount <= 1 ? (pageCount === 1 ? 1 : 0) : Math.min(Math.max(page / (pageCount - 1), 0), 1);
  return {
    href: `#page=${page + 1}`, type: "application/pdf",
    locations: { progression: total, totalProgression: total, position: page, anchor: `page:${page}` },
    ...(text ? { text: { highlight: text } } : {}),
  };
}

/** The page a highlight's anchor names ("pdf:1;p=3;c=…"), else the first. */
export const anchorPage = (prefix: string | null) => Number(prefix?.match(/(?:^|;)p=(\d+)/)?.[1] ?? 0);

/** Makes the link a book: highlights and the reading position go with it, and the link leaves the Inbox. */
export async function moveLinkToBooks(env: Env, id: string, input: MoveToBooks, now = new Date()): Promise<BookRow> {
  const link = await getLink(env, id);
  if (link.published === 1) throw new HttpError(409, "This is on anuragd.me. Take it off the site before moving it to Books");
  const stamp = now.toISOString();
  let book: BookRow;
  if (input.book_id) {
    book = await getBook(env, input.book_id);
  } else {
    const sha = linkFileSha(env, link.url);
    if (!sha) throw new HttpError(400, "This PDF is saved by its web address: upload it to Books first and send its book_id");
    const found = await existingBook(env, sha, now);
    if (found) {
      book = found.book;
    } else {
      const head = await privateBucket(env).head(linkFileKey(sha));
      if (!head) throw new HttpError(404, "The PDF's file is missing");
      const bookId = ulid(now.getTime());
      const title = (input.title?.trim() || link.title).slice(0, 300);
      const author = input.author?.trim() || null;
      await env.DB.prepare(
        `INSERT INTO books (id, title, author, format, file_key, file_size, sha256, page_count, shelf_item_id, collections_json,
          status, progress, added_at, updated_at)
         VALUES (?, ?, ?, 'pdf', ?, ?, ?, ?, ?, '[]', 'unread', 0, ?, ?)`,
      ).bind(bookId, title, author, linkFileKey(sha), head.size, sha, input.page_count ?? null,
        await matchShelfItem(env, title, author), stamp, stamp).run();
      book = await getBook(env, bookId);
    }
  }
  const pages = book.page_count ?? input.page_count ?? null;

  // Highlights: the same anchors ("pdf:1;p=…" in prefix) the book reader uses, plus its locator.
  const { results: marks } = await env.DB.prepare("SELECT id, text, prefix FROM highlights WHERE document_id = ?")
    .bind(id).all<{ id: string; text: string; prefix: string | null }>();
  const moves = marks.map((h) => env.DB.prepare("UPDATE highlights SET document_id = ?, locator = ?, updated_at = ? WHERE id = ?")
    .bind(`book:${book.id}`, JSON.stringify(pdfLocator(anchorPage(h.prefix), pages, h.text)), stamp, h.id));

  // Where you were, when the book has no place of its own yet.
  const page = link.progress_anchor?.match(/^page:(\d+)$/)?.[1];
  if (page !== undefined && !book.locator) {
    const locator = pdfLocator(Number(page), pages);
    const progress = Math.min(Math.max(link.progress ?? locator.locations.totalProgression, 0), 1);
    moves.push(env.DB.prepare(
      `UPDATE books SET locator = ?, progress = ?, position_at = ?, position_device = ?, status = CASE WHEN status = 'unread' AND ? > 0 THEN 'reading' ELSE status END,
        started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?`,
    ).bind(JSON.stringify(locator), progress, link.progress_updated_at ?? stamp, link.progress_device ?? null, progress, stamp, stamp, book.id));
  }
  for (let i = 0; i < moves.length; i += 50) await env.DB.batch(moves.slice(i, i + 50));
  await deleteDocument(env, id, now);
  return getBook(env, book.id);
}
