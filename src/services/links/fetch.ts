import type { Env } from "../../types/env";
import { uniqueSlug } from "../documents";
import { slugify, ulid } from "../documents-core";
import { type Article, canonicalUrl, cleanTitle, extractArticle, EXTRACTOR_VERSION, isAvatar } from "./extract";
import { describeNonArticle, describeXSource } from "./nonarticles";
import { checkedArticle } from "./integrity";
import { extractTrailArticle, siteOf, trailTitle } from "../discover/sources";
import { mirrorArticleMedia } from "./media";
import {
  archivedSource, bodyHash, discardSource, enqueue, finishJob, importJob, laterAt, PENDING, storeSource, WEEK,
  type ArticleSource, type ImportJob,
} from "./archive";
import { getLink, type LinkRow } from "./store";
import { linkKind, normalizeUrl } from "./urls";
import { linkFileSha } from "./files";

// Saving a link and fetching its page: once on save (after the reply when it can),
// again on request or with the page a device fetched; non-articles are filled in after.

/** Only files and videos need metadata after the page fetch. */
async function enrich(env: Env, id: string): Promise<void> {
  const link = await getLink(env, id);
  const extra = await describeNonArticle(link);
  if (!extra) return;
  const fm = link.frontmatter_json ? JSON.parse(link.frontmatter_json) : {};
  const image = extra.image && (!fm.image || isAvatar(String(fm.image))) ? { image: extra.image } : {};
  await env.DB.batch([
    env.DB.prepare("UPDATE links SET site = COALESCE(?, site) WHERE document_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND version = ? AND deleted_at IS NULL)")
      .bind(extra.site ?? null, id, id, link.version),
    env.DB.prepare("UPDATE documents SET title = ?, frontmatter_json = ?, version = version + 1 WHERE id = ? AND version = ? AND deleted_at IS NULL")
      .bind(extra.title.slice(0, 300), JSON.stringify(withoutAvatarCover({ ...fm, ...image })), id, link.version),
  ]);
}

/** A cover saved before avatars were told apart from pictures comes off. */
function withoutAvatarCover(fm: Record<string, unknown>): Record<string, unknown> {
  if (typeof fm.image === "string" && isAvatar(fm.image)) { const { image: _, ...rest } = fm; return rest; }
  return fm;
}

/** Too little text to be the article: a bot check, a login wall, or a page built in the browser. */
export const THIN_PAGE = "Too little text came back (the site may block servers)";

// A prefix can look like a complete article. Read a bounded response or fail
// the whole attempt. Apply the same budget to a device or canonical page.
const HTML_BYTES = 10 * 1024 * 1024;
const TOO_LARGE = "Page exceeds the reader size limit";
async function readPage(response: Response): Promise<string> {
  if (response.status === 206 || response.headers.has("Content-Range")) {
    await response.body?.cancel().catch(() => {});
    throw new Error("The site returned a partial page");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  const chunks: string[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > HTML_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(TOO_LARGE);
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  return chunks.join("") + decoder.decode();
}

function plain(text: string) {
  // The reader draws list markers and punctuation spacing itself. Fold those so
  // highlights and prose integrity checks survive legitimate Markdown upgrades.
  return text
    .replace(/!\[([^\]]*)\]\([^)]*(?:\s+"(?:\\.|[^"])*")?\)/g, "$1")
    .replace(/^\s*(?:> ?)*(?:\d+\.|[-*])\s+/gm, "")
    .replace(/^\s*(?:> ?)+/gm, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizedProse(text: string) {
  return plain(text).replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

// Preserve the old copy when a source cuts off early, or drops a marked
// passage. Even an accepted revision keeps the previous body in history.
async function losesText(env: Env, link: LinkRow, next: string): Promise<boolean> {
  if (!link.body || link.body === next) return false;
  const before = normalizedProse(link.body), after = normalizedProse(next);
  if (!after || (after.length < before.length && before.startsWith(after))) return true;
  if (linkKind(link.url) === "post") {
    // A partial response can have all the prose but none of the attachments.
    for (const pattern of [/!\[[^\]]*\]\(/g, /^```/gm, /\[Watch the video on X\]/g]) {
      if ((next.match(pattern)?.length ?? 0) < (link.body.match(pattern)?.length ?? 0)) return true;
    }
  }
  if (after.length < before.length * 0.8) return true;
  const { results } = await env.DB.prepare(
    "SELECT text FROM highlights WHERE document_id = ? AND deleted_at IS NULL AND text != ''",
  ).bind(link.id).all<{ text: string }>();
  return results.some(({ text }) => {
    const quote = normalizedProse(text);
    return quote && before.includes(quote) && !after.includes(quote);
  });
}

/** Cloudflare's, Substack's and others' "are you a person" pages. */
export function isBotCheck(text: string): boolean {
  return /just a moment|enable javascript and cookies|checking (if the site connection is secure|your browser)|verify (you are|you're) (a )?human|access denied|are you a robot|attention required/i.test(text);
}

type DevicePage = { html: string; url?: string };

async function readPageSource(link: LinkRow, page?: DevicePage): Promise<Extract<ArticleSource, { kind: "html" }>> {
  let html: string, pageUrl: string;
  if (page) {
    if (page.html.length > HTML_BYTES || new TextEncoder().encode(page.html).length > HTML_BYTES) throw new Error(TOO_LARGE);
    html = page.html;
    pageUrl = page.url && /^https?:\/\//.test(page.url) ? page.url : link.url;
  } else {
    const response = await fetch(link.url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; anurag-os-reader/1.0)", Accept: "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`The site answered ${response.status}`);
    const type = response.headers.get("content-type") ?? "";
    if (!/html|xml/i.test(type)) throw new Error(`Not a web page (${type.split(";")[0] || "unknown type"})`);
    html = await readPage(response);
    pageUrl = response.url || link.url;
  }
  // A share or preview link (Substack's /p/<uuid>) is a different page from the post: follow its canonical address.
  const canonical = canonicalUrl(html, pageUrl);
  if (canonical && new URL(canonical).pathname !== new URL(pageUrl).pathname && /\/p\/[0-9a-f-]{36}\b/i.test(pageUrl)) {
    const again = await fetch(canonical, { headers: { "User-Agent": "Mozilla/5.0 (compatible; anurag-os-reader/1.0)", Accept: "text/html" },
      redirect: "follow", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (again?.ok) { html = await readPage(again); pageUrl = again.url || canonical; }
  }
  return { kind: "html", html, url: pageUrl };
}

function isXPost(url: string) {
  return linkKind(url) === "post" && /^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/i.test(new URL(url).hostname);
}

function canArchive(url: string) {
  return linkKind(url) === "article" || isXPost(url);
}

// Semantic prose retention check: rejects replacements that drop or swap a real
// saved paragraph, while allowing legitimate extractor upgrades (fixed quote
// spacing, un-flattened nested blockquotes/lists, restored links/code fences).
export function preservesSavedProse(before: string, after: string): boolean {
  const afterNorm = normalizedProse(after);
  let cursor = 0;
  for (const block of before.split(/\n{2,}/)) {
    const saved = normalizedProse(block);
    if (saved.length < 20) continue;
    const start = afterNorm.indexOf(saved, cursor);
    if (start < 0) return false;
    cursor = start + saved.length;
  }
  return true;
}

async function readArticle(link: LinkRow, remember: (source: ArticleSource) => void, page?: DevicePage, replay?: ArticleSource) {
  if (replay && (replay.kind === "x") !== isXPost(link.url)) throw new Error("Unexpected archive type");
  if (isXPost(link.url)) {
    const post = replay?.kind === "x" ? describeXSource(replay.post, link.url) : await describeNonArticle(link);
    const source: ArticleSource | null = replay ?? (post && "source" in post && post.source ? { kind: "x", post: post.source } : null);
    if (source) remember(source);
    if (!post?.body) throw new Error(link.body ? "Saved copy kept" : THIN_PAGE);
    const article: Article = {
      title: post.title, site: post.site ?? link.site, markdown: post.body,
      excerpt: post.excerpt ?? null, image: post.image ?? null, icon: null,
      words: post.body.split(/\s+/).filter(Boolean).length,
    };
    return { article, incomplete: !source || !post.whole || !!post.incomplete };
  }
  const source = replay?.kind === "html" ? replay : await readPageSource(link, page);
  if (linkKind(link.url) !== "article") {
    return { article: extractArticle(source.html, source.url), incomplete: false };
  }
  remember(source);
  const title = trailTitle(link.frontmatter_json);
  if (title) {
    const trail = extractTrailArticle(source.html, { url: link.url, site: siteOf(link.url), title });
    if (!trail) throw new Error("Saved copy kept");
    return { article: trail.article, incomplete: false };
  }
  const { article, incomplete } = checkedArticle(source.html, source.url);
  if (article.words < 200 && isBotCheck(article.markdown + " " + (article.title ?? ""))) throw new Error(THIN_PAGE);
  return { article, incomplete: incomplete || article.words < 15 };
}

/** Server fetch, browser recovery and offline replay all pass through the same versioned commit. */
export async function fetchArticle(env: Env, id: string, now = new Date(), page?: DevicePage, scheduled?: ImportJob): Promise<LinkRow> {
  const link = await getLink(env, id);
  if (linkFileSha(env, link.url)) return link;
  const stamp = now.toISOString();
  const managed = canArchive(link.url);
  const job = scheduled ?? (managed && env.R2_PRIVATE ? await importJob(env, id) : null);
  const upgrade = !!job && (job.extractor_version ?? 1) < EXTRACTOR_VERSION;
  const audit = !!scheduled && scheduled.state !== "pending" && !!scheduled.source_key;
  let newKey: string | null = null;
  let source: ArticleSource | undefined;
  try {
    if (job?.body_hash && job.body_hash !== await bodyHash(link.body)) {
      // Someone edited the underlying document. A background task has no authority to undo it.
      if (job.state === "pending") {
        await env.DB.batch([
          env.DB.prepare(`UPDATE links SET fetch_error = NULL WHERE document_id = ? AND fetch_error = ?
            AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND version = ?)`).bind(id, PENDING, id, link.version),
          env.DB.prepare(`UPDATE article_imports SET state = 'warning', next_at = ?
            WHERE document_id = ? AND state = 'pending' AND body_hash = ?`)
            .bind(laterAt(now, WEEK), id, job.body_hash),
        ]);
        return getLink(env, id);
      }
      return link;
    }
    const replay = audit ? await archivedSource(env, scheduled) : undefined;
    if (audit && !replay) throw new Error("Archive unavailable");
    const { article: extracted, incomplete } = await readArticle(link, value => { source = value; }, page, replay ?? undefined);
    // Mirror external article images into R2_PRIVATE (no-op when R2 head isn't available).
    // On follow-up passes for already-upgraded articles with >25 images, continue from
    // link.body so images 1-25 aren't re-fetched on every tick.
    const mediaInput = !upgrade && audit && extracted.markdown === link.body
      ? null
      : (!upgrade && job?.state === "pending" && link.body?.includes("/v1/links/media/") && preservesSavedProse(extracted.markdown, link.body)
        ? link.body
        : extracted.markdown);
    const mirrored = managed && !incomplete && mediaInput !== null
      ? await mirrorArticleMedia(env, mediaInput, source?.kind === "html" ? source.url : link.url)
      : { markdown: extracted.markdown, pending: false };
    const fresh: Article = mirrored.markdown === extracted.markdown ? extracted : { ...extracted, markdown: mirrored.markdown };
    if (managed && fresh.markdown.length > 950_000) throw new Error(TOO_LARGE);
    if (managed && link.body) {
      if (await losesText(env, link, fresh.markdown)) throw new Error("Saved copy kept");
      if (incomplete && !(audit && fresh.markdown === link.body) &&
          (job?.state === "ready" || !job || fresh.markdown.length <= link.body.length)) throw new Error("Saved copy kept");
      // An explicitly incomplete loading message or oEmbed teaser need not
      // survive a full render. The highlight and attachment guards still apply.
      const preview = job?.body_hash && job.state !== "ready" && !incomplete &&
        (link.body.split(/\s+/).length < 15 || link.body.includes("[Read the whole post on X]("));
      if (job && !preview && !preservesSavedProse(link.body, fresh.markdown)) {
        throw new Error("Saved copy kept");
      }
    }
    const article = !managed && link.body?.length > 600 && fresh.markdown.length < link.body.length / 2
      ? { ...fresh, markdown: link.body, title: link.title, excerpt: link.excerpt ?? fresh.excerpt } : fresh;
    const title = link.body && link.fetch_error !== THIN_PAGE && managed && (!job?.body_hash || job.state === "ready")
      ? link.title : cleanTitle(article.title ?? link.title).slice(0, 300);
    let archiveFailed = false;
    if (job && source && !audit) {
      try { newKey = await storeSource(env, id, source); }
      catch {
        console.error("Reader source archive unavailable");
        if (job.state === "ready") throw new Error("Saved copy kept");
        archiveFailed = true;
      }
    }
    const finished = job ? finishJob(env, link, now, job, newKey, await bodyHash(article.markdown), incomplete || archiveFailed || mirrored.pending, audit && !upgrade) : null;
    const error = finished ? finished.error : incomplete ? THIN_PAGE : null;
    if (audit && !upgrade && finished && article.markdown === link.body && error === link.fetch_error) {
      await finished.statement.run();
      return link;
    }
    const results = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO document_versions (document_id,version,title,body,frontmatter_json,saved_at)
        SELECT id,version,title,body,frontmatter_json,updated_at FROM documents
        WHERE id = ? AND version = ? AND deleted_at IS NULL AND body != '' AND body != ?`)
        .bind(id, link.version, article.markdown),
      env.DB.prepare(`UPDATE links SET site = ?, excerpt = ?, reading_minutes = ?, fetched_at = ?, fetch_error = ?
        WHERE document_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND version = ? AND deleted_at IS NULL)`)
        .bind(article.site, article.excerpt, Math.max(1, Math.round(article.words / 230)), stamp, error, id, id, link.version),
      ...(finished ? [finished.statement] : []),
      env.DB.prepare("UPDATE documents SET title = ?, body = ?, frontmatter_json = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ? AND deleted_at IS NULL")
        .bind(title, article.markdown,
          JSON.stringify(withoutAvatarCover({ ...(link.frontmatter_json ? JSON.parse(link.frontmatter_json) : {}), url: link.url,
            ...(article.image ? { image: article.image } : {}), ...(article.icon ? { icon: article.icon } : {}) })),
          stamp, id, link.version),
    ]);
    if (newKey && job) {
      if (!results.at(-1)?.meta.changes) await discardSource(env, newKey);
      else if (job.source_key !== job.original_key) await discardSource(env, job.source_key);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : THIN_PAGE;
    const pdf = job && !link.body && /application\/pdf/i.test(message);
    const saved = !!link.body && job?.state === "ready";
    // A new format can defeat both parsers. Keep the first bounded response
    // so a later extractor can recover it, without archiving a bot challenge.
    if (job && !audit && !link.body && !job.source_key && !newKey && source && message !== THIN_PAGE) {
      newKey = await storeSource(env, id, source).catch(() => null);
    }
    const finish = job && !saved && !pdf ? finishJob(env, link, now, job, newKey, job.body_hash, true, audit) : null;
    const error = saved ? "Saved copy kept" : finish?.error ?? message.slice(0, 300);
    if (!saved || !audit) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE links SET fetch_error = ?, fetched_at = ? WHERE document_id = ?
          AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND version = ? AND deleted_at IS NULL)`)
          .bind(error, stamp, id, id, link.version),
        ...(finish ? [finish.statement] : []),
        ...(pdf ? [env.DB.prepare(`DELETE FROM article_imports WHERE document_id = ? AND source_key IS NULL
          AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND version = ? AND deleted_at IS NULL)`)
          .bind(id, id, link.version)] : []),
      ]);
    }
    if (newKey && (await importJob(env, id))?.source_key !== newKey) await discardSource(env, newKey);
  }
  if (["pdf", "video"].includes(linkKind(link.url))) try { await enrich(env, id); } catch { /* the page as fetched is still saved */ }
  return getLink(env, id);
}

/**
 * Saves a URL once. Saving it again returns the same link (and brings it back if it was deleted).
 * A new link's page is fetched before this returns, unless `later` is given (the request's
 * waitUntil): then it's fetched after the reply and the link comes back with fetched_at null.
 */
export async function saveLink(
  env: Env,
  rawUrl: string,
  now = new Date(),
  later?: (work: Promise<unknown>) => void,
  options?: { foundViaUrl?: string },
): Promise<LinkRow> {
  const url = normalizeUrl(rawUrl);
  let foundViaUrl: string | undefined;
  if (options?.foundViaUrl) {
    try {
      const normalizedRef = normalizeUrl(options.foundViaUrl);
      if (normalizedRef !== url) foundViaUrl = normalizedRef;
    } catch {
      // Ignore malformed referrer rather than failing a valid save.
    }
  }
  const lookup = () => env.DB.prepare("SELECT document_id, fetch_error FROM links WHERE url = ?")
    .bind(url).first<{ document_id: string; fetch_error: string | null }>();
  const persistFoundVia = async (documentId: string) => {
    if (!foundViaUrl) return;
    const row = await env.DB.prepare("SELECT frontmatter_json FROM documents WHERE id = ? AND deleted_at IS NULL")
      .bind(documentId).first<{ frontmatter_json: string | null }>();
    if (!row) return;
    let fm: Record<string, unknown> = {};
    try { fm = row.frontmatter_json ? JSON.parse(row.frontmatter_json) : {}; } catch { fm = {}; }
    if (typeof fm.found_via_url === "string" && fm.found_via_url) return;
    await env.DB.prepare("UPDATE documents SET frontmatter_json = ? WHERE id = ? AND deleted_at IS NULL")
      .bind(JSON.stringify({ ...fm, found_via_url: foundViaUrl }), documentId).run();
  };
  const promote = async (existing: { document_id: string; fetch_error: string | null }) => {
    // Preserve progress, notes and exact highlight anchors when a private
    // Reader copy becomes a deliberate save. Only a trail receipt can do this.
    await env.DB.batch([
      env.DB.prepare(`UPDATE links SET read_at=NULL WHERE document_id=? AND EXISTS
        (SELECT 1 FROM documents WHERE id=? AND source GLOB 'trail:*')`)
        .bind(existing.document_id, existing.document_id),
      env.DB.prepare(`UPDATE documents SET deleted_at=NULL,updated_at=?,
        source=CASE WHEN source GLOB 'trail:*' THEN NULL ELSE source END
        WHERE id=? AND (deleted_at IS NOT NULL OR source GLOB 'trail:*')`)
        .bind(now.toISOString(), existing.document_id),
    ]);
    await persistFoundVia(existing.document_id);
    if (env.R2_PRIVATE && canArchive(url) && linkKind(url, existing.fetch_error) !== "pdf") {
      const queued = await enqueue(env, existing.document_id, now).run();
      // Saving an older, untracked URL explicitly opts it into checks. A
      // duplicate delivery of an already managed save does not start a second job.
      if (queued.meta.changes) {
        if (!later) return fetchArticle(env, existing.document_id, now);
        later(fetchArticle(env, existing.document_id, now).catch(() => console.error("Reader refresh failed")));
      }
    }
    return getLink(env, existing.document_id);
  };
  const existing = await lookup();
  if (existing) return promote(existing);
  const host = new URL(url).hostname.replace(/^www\./, "");
  const id = ulid(now.getTime());
  const slug = await uniqueSlug(env, slugify(host));
  const stamp = now.toISOString();
  const initialMeta = foundViaUrl ? { url, found_via_url: foundViaUrl } : { url };
  // Atomic with the unique URL insert. If another device opened/saved the
  // URL since lookup(), roll back everything and promote the winning copy.
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents (id,kind,title,slug,folder,frontmatter_json,created_at,updated_at)
        VALUES (?, 'link', ?, CASE WHEN EXISTS (SELECT 1 FROM documents WHERE slug=?) THEN ? ELSE ? END, 'Links', ?, ?, ?)`)
        .bind(id, host, slug, slug + "-" + id.toLowerCase(), slug, JSON.stringify(initialMeta), stamp, stamp),
      env.DB.prepare("INSERT INTO links (document_id, url, site) VALUES (?, ?, ?)").bind(id, url, host),
      ...(env.R2_PRIVATE && canArchive(url) ? [enqueue(env, id, now)] : []),
    ]);
  } catch (error) {
    const winner = await lookup();
    if (!winner) throw error;
    return promote(winner);
  }
  if (!later) return fetchArticle(env, id, now);
  later(fetchArticle(env, id, now).catch(() => console.error("Reader fetch failed")));
  return getLink(env, id);
}
