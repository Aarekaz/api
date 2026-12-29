import { enrich } from "./features";
import { Parser } from "htmlparser2";
import type { Env } from "../../types/env";
import { checkedArticle } from "../links/integrity";
import { isAvatar, isBoilerplate } from "../links/extract";
import { normalizeUrl } from "../links/urls";
import { classify, type Pick } from "./model";

// Fetch publisher syndication directly. No private taste, saved URLs, tokens
// or history are sent to publishers. Each feed may only nominate its own site.
export const feeds = [
  ["https://www.henrikkarlsson.xyz/feed", "Writing", "Escaping Flatland"],
  ["https://www.seangoedecke.com/rss.xml", "Engineering", "Sean Goedecke"],
  ["https://www.experimental-history.com/feed", "Science", "Experimental History"],
  ["https://www.nngroup.com/feed/rss/", "Design", "Nielsen Norman Group"],
  ["https://simonwillison.net/atom/entries/", "Artificial intelligence", "Simon Willison’s Weblog"],
  ["https://perell.com/feed/", "Writing", "David Perell"],
  ["https://fs.blog/feed/", "Learning", "Farnam Street"],
  ["https://www.benkuhn.net/index.xml", "Work", "Ben Kuhn"],
  ["https://www.quantamagazine.org/feed/", "Science", "Quanta Magazine"],
  ["https://www.joshwcomeau.com/rss.xml", "Design", "Josh Comeau"],
  ["https://www.construction-physics.com/feed", "Engineering", "Construction Physics"],
  ["https://austinkleon.com/feed/", "Writing", "Austin Kleon"],
  ["https://www.raptitude.com/feed/", "Learning", "Raptitude"],
  ["https://www.themarginalian.org/feed/", "Culture", "The Marginalian"],
  ["https://www.noemamag.com/?feed=noemarss", "Culture", "Noema"],
  ["https://jvns.ca/atom.xml", "Engineering", "Julia Evans"],
  ["https://www.strangeloopcanon.com/feed", "Business", "Strange Loop Canon"],
  ["https://www.smashingmagazine.com/feed/", "Design", "Smashing Magazine"],
  ["https://www.theintrinsicperspective.com/feed", "Science", "The Intrinsic Perspective"],
  ["https://www.kalzumeus.com/feed.xml", "Business", "Kalzumeus Software"],
  ["https://registerspill.thorstenball.com/feed", "Engineering", "Register Spill"],
  ["https://www.cold-takes.com/rss/", "Learning", "Cold Takes"],
  ["https://craigmod.com/index.xml", "Culture", "Craig Mod"],
] as const;
export type Feed = (typeof feeds)[number];
export function siteOf(url: string) {
  return new URL(url).hostname.replace(/^www\./, "");
}
// Supply publication credits without contacting a third-party favicon service.
const sites = new Map(feeds.map(([url, , publisher]) => [siteOf(url), publisher]));
export function publisherOf(site: string) {
  return sites.get(site) ?? site;
}

export function keyOf(url: string) {
  try {
    const u = new URL(normalizeUrl(url));
    return siteOf(url) + u.pathname.replace(/\/+$/, "") + u.search;
  } catch {
    return "";
  }
}
export function trusted(raw: string, site: string) {
  try {
    const u = new URL(normalizeUrl(raw));
    if (u.protocol !== "https:" || u.username || u.password || u.port || !sites.has(site) || siteOf(u.href) !== site)
      return;
    return u.href;
  } catch {
    return;
  }
}
async function idFor(key: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return Array.from(bytes.subarray(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Only return publisher artwork and known image CDNs. Don't forward arbitrary
// third-party pixel URLs, publisher credentials, or active image formats.
function artwork(raw: string | undefined, page: string): string | null {
  if (!raw || raw.length > 2048 || isAvatar(raw)) return null;
  try {
    const u = new URL(raw, page);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    const site = siteOf(page);
    const allowed =
      siteOf(u.href) === site ||
      (/^i[012]\.wp\.com$/.test(u.hostname) && u.pathname.split("/")[1]?.replace(/^www\./, "") === site) ||
      (u.hostname === "noemamag.imgix.net" && site === "noemamag.com") ||
      (u.hostname === "substackcdn.com" && u.pathname.startsWith("/image/fetch/"));
    if (!allowed || !/\.(avif|webp|jpe?g|png)$/i.test(u.pathname)) return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

function prose(html: string, image?: (url?: string) => void) {
  let text = "",
    skip = 0;
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (skip || /^(script|style|svg|iframe|form|nav|footer|noscript)$/.test(tag)) skip++;
      else if (
        tag === "img" &&
        image &&
        !isAvatar(attrs.src || "", attrs.alt) &&
        ![attrs.width, attrs.height].some((v) => Number.parseInt(v, 10) < 96)
      ) {
        image(attrs["data-src"] || attrs.src);
      } else if (/^(p|li|br|h[1-6]|blockquote|div)$/.test(tag)) text += "\n";
    },
    onclosetag() {
      if (skip) skip--;
    },
    ontext(value) {
      if (!skip) text += value;
    },
  });
  parser.end(html);
  return text
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(
      (line) =>
        line &&
        !isBoilerplate(line) &&
        !/^(view (this )?(post|email)|read (it |more )?on |share this|subscribe\b|listen now|continue reading|the post .*appeared first on)/i.test(
          line,
        ),
    )
    .join("\n\n");
}

// RSS 2 and Atom. Parse XML as XML so links, quoted markup and CDATA don't
// escape into the UI. A summary is never passed off as the full essay.
export async function parseFeed(xml: string, [url, fallback]: Feed, now: number): Promise<Pick[]> {
  const site = siteOf(url);
  const rows: Record<string, string>[] = [];
  let record: Record<string, string> | undefined,
    field = "",
    depth = 0;
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (!record && (name === "item" || name === "entry")) {
          record = Object.create(null) as Record<string, string>;
          depth = 1;
        } else if (record && ++depth === 2) {
          field =
            /^(title|description|content:encoded|content|summary|published|updated|pubDate|link|author|dc:creator)$/.test(
              name,
            )
              ? name
              : "";
          if (name === "link" && attrs.href && (!attrs.rel || attrs.rel === "alternate")) record.link = attrs.href;
          if (
            attrs.url &&
            (/^media:(content|thumbnail)$/.test(name) || (name === "enclosure" && attrs.type?.startsWith("image/")))
          )
            record.art ??= attrs.url;
        } else if (record && depth === 3 && field === "author") {
          field = name === "name" ? "authorName" : "";
        }
      },
      ontext(data) {
        if (record && field) record[field] = (record[field] ?? "") + data;
      },
      onclosetag() {
        if (!record) return;
        if (--depth === 0) {
          if (rows.length < 40) rows.push(record);
          record = undefined;
        }
        if (depth < 2 || (depth === 2 && field === "authorName")) field = "";
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.end(xml);
  const items = new Map<string, Pick>();
  for (const row of rows) {
    if (items.size >= 12) break;
    const href = trusted(row.link?.trim() ?? "", site);
    if (!href || href.length > 1600 || new URL(href).pathname === "/") continue;
    const title = prose(row.title ?? "")
      .replace(/\s+/g, " ")
      .slice(0, 240);
    if (
      !title ||
      /^(job opening:|ux conference .*announced|paid post|podcast:|video:|sponsored[: ]|top \d+ .*videos |reading list \d|upcoming meetups |.* meetups .*: times and places)/i.test(
        title,
      )
    )
      continue;
    const content = row["content:encoded"] || row.content || row.summary || "";
    let image = artwork(row.art, href);
    const takeImage = (url?: string) => {
      image ??= artwork(url, href);
    };
    const cleaned = prose(content, takeImage);
    const summary = cleaned.length > 240 ? cleaned : prose(row.description || row.summary || "", takeImage) || cleaned;
    const author = prose(row["dc:creator"] || row.authorName || row.author || "")
      .replace(/\s+/g, " ")
      .trim();
    if (/\bfeatured clips\b|\blisten to this episode\b|\bepisode transcript\b/i.test(summary.slice(0, 800))) continue;
    if (/^(?:this (?:article|post) (?:is |was )?(?:a )?)?sponsored (?:by|post)\b/i.test(summary)) continue;
    // Quanta appends a separate link back to this same page to every excerpt.
    const text = trimIntro(site === "quantamagazine.org" ? summary.replace(/\n\nSource$/, "") : summary, title, site);
    if (
      text.length < 70 ||
      /^(this (page|post) is (for|only)|subscribe to (continue|read))|join to read|upgrade to paid to/i.test(
        text.slice(0, 800),
      )
    )
      continue;
    const excerpt = text.length > 640 ? text.slice(0, 640).replace(/\s+\S*$/, "") + "…" : text;
    const published = Date.parse(row.published || row.pubDate || row.updated);
    const key = keyOf(href);
    items.set(key, {
      id: await idFor(key),
      url: href,
      site,
      title,
      topic: classify(title, excerpt, fallback),
      author: author && !/@|https?:/i.test(author) ? author.slice(0, 128) : null,
      image_url: image,
      excerpt,
      minutes: cleaned.length > 2500 ? Math.ceil(cleaned.split(/\s+/).length / 230) : null,
      published_at: Number.isFinite(published) && published <= now ? published : null,
    });
  }
  return [...items.values()];
}

async function download(url: string, site: string, headers: HeadersInit, max: number) {
  const signal = AbortSignal.timeout(9500);
  for (let hop = 0; hop < 4; hop++) {
    const safe = trusted(url, site);
    if (!safe) throw new Error("Invalid publisher");
    let response = await fetch(safe, { headers, redirect: "manual", signal });
    // Some caches serve compressed responses as byte ranges even without a
    // Range request. Discard that payload. Only accept a fresh, complete 200.
    if (response.status === 206 || response.headers.has("Content-Range")) {
      await response.body?.cancel();
      const retryHeaders = new Headers(headers);
      retryHeaders.set("Accept-Encoding", "identity");
      response = await fetch(safe, { headers: retryHeaders, redirect: "manual", signal });
    }
    if (response.status === 304) return { response, text: "" };
    if (response.status >= 300 && response.status < 400 && response.headers.get("Location")) {
      await response.body?.cancel();
      url = new URL(response.headers.get("Location")!, safe).href;
      continue;
    }
    if (
      response.status !== 200 ||
      !response.body ||
      response.headers.has("Content-Range") ||
      Number(response.headers.get("Content-Length")) > max
    ) {
      await response.body?.cancel();
      throw new Error("No complete response");
    }
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let n = 0,
      text = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) {
        await reader.cancel();
        throw new Error("Over size limit");
      }
      text += decoder.decode(value, { stream: true });
    }
    return { response, text: text + decoder.decode() };
  }
  throw new Error("Too many redirects");
}

type Stamp = { url: string; checked_at: number; etag: string | null; modified: string | null };
const hour = 3600000;
export async function ingest(db: D1Database, feed: Feed, now: number, last?: Stamp) {
  const [url] = feed;
  const headers = new Headers({ Accept: "application/atom+xml, application/rss+xml, application/xml, text/xml" });
  if (last?.etag) headers.set("If-None-Match", last.etag);
  if (last?.modified) headers.set("If-Modified-Since", last.modified);
  const { text, response } = await download(url, siteOf(url), headers, 2_500_000);
  const unchanged = response.status === 304;
  const items = unchanged ? [] : await parseFeed(text, feed, now);
  if (!unchanged && !items.length) throw new Error("No usable entries");
  const statements = items.map((item) =>
    db
      .prepare(
        `
    INSERT INTO discover_items (id,url,site,title,topic,excerpt,minutes,published_at,imported_at,author,image_url)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
      author=excluded.author, image_url=excluded.image_url,
      topic=excluded.topic, excerpt=excluded.excerpt, minutes=excluded.minutes, published_at=excluded.published_at
    WHERE title IS NOT excluded.title OR excerpt IS NOT excluded.excerpt OR topic IS NOT excluded.topic
      OR minutes IS NOT excluded.minutes OR published_at IS NOT excluded.published_at
      OR author IS NOT excluded.author OR image_url IS NOT excluded.image_url`,
      )
      .bind(
        item.id,
        item.url,
        item.site,
        item.title,
        item.topic,
        item.excerpt,
        item.minutes,
        item.published_at,
        now,
        item.author ?? null,
        item.image_url ?? null,
      ),
  );
  statements.push(
    db
      .prepare("INSERT OR REPLACE INTO discover_sources(url,checked_at,etag,modified) VALUES(?,?,?,?)")
      .bind(
        url,
        now,
        unchanged ? (last?.etag ?? null) : response.headers.get("etag"),
        unchanged ? (last?.modified ?? null) : response.headers.get("last-modified"),
      ),
  );
  await db.batch(statements);
  return items.length;
}

// On first rollout warm four different publishers on the first tick. Rotate
// thereafter, and leave all previously imported essays intact on errors.
export async function refreshDiscover(env: Env, now: number) {
  const { DB } = env;
  const stamps = new Map(
    (await DB.prepare("SELECT * FROM discover_sources").all<Stamp>()).results.map((row) => [row.url, row]),
  );
  const due = feeds
    .filter(([url]) => (stamps.get(url)?.checked_at ?? 0) < now - 12 * hour)
    .sort(([a], [b]) => (stamps.get(a)?.checked_at ?? 0) - (stamps.get(b)?.checked_at ?? 0));
  for (const source of due.slice(0, stamps.size ? 1 : 4)) {
    try {
      await ingest(DB, source, now, stamps.get(source[0]));
    } catch {
      await DB.prepare(
        `INSERT INTO discover_sources(url,checked_at) VALUES(?,?)
        ON CONFLICT(url) DO UPDATE SET checked_at=excluded.checked_at`,
      )
        .bind(source[0], now - 11 * hour)
        .run();
      console.warn("Could not refresh publisher", siteOf(source[0]));
    }
  }
  await checkEditions(env, now).catch(() => console.warn("Discover availability check deferred"));
  if (new Date(now).getUTCHours() === 4 && new Date(now).getUTCMinutes() < 5) {
    await DB.batch([
      DB.prepare("DELETE FROM discover_impressions WHERE shown_at < ?").bind(now - 30 * 24 * hour),
      DB.prepare("DELETE FROM discover_feedback WHERE action = 'view' AND created_at < ?").bind(now - 30 * 24 * hour),
      DB.prepare(
        `DELETE FROM discover_items WHERE imported_at < ? AND id NOT IN
        (SELECT item_id FROM discover_feedback) AND NOT EXISTS
        (SELECT 1 FROM documents WHERE source = 'trail:' || discover_items.id AND deleted_at IS NULL) AND rowid NOT IN
        (SELECT rowid FROM (SELECT rowid,row_number() OVER (PARTITION BY site ORDER BY imported_at DESC,rowid DESC) AS n
        FROM discover_items) WHERE n <= 24)`,
      ).bind(now - 90 * 24 * hour),
    ]);
  }
}

// Remove recognizable publisher controls only at the beginning. Never trim
// to a long paragraph, which can erase a heading, a formula or a short lead.
function introLabel(block: string) {
  // Compare labels without mutating the retained Markdown. An image whose
  // alt text repeats the title must still appear in the article.
  return block
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(\- )?\[([^\]]+)\]\([^)]+\)$/, "$1$2")
    .replace(/^\*\*([^*\n]+)\*\*$/, "$1");
}
export function trimIntro(text: string, title: string, site: string) {
  const blocks = text.trim().split(/\n{2,}/);
  while (blocks.length > 1) {
    const first = introLabel(blocks[0]);
    if (
      first === title ||
      first === "www." + site ||
      first === "Post image for " + title ||
      /^(?:- (?:about|archives|experiments|courses|contact|best posts|comments|read later)|CONNECT|Tumblr)$/i.test(
        first,
      ) ||
      /^(?:sponsored by:|this site participates in the Amazon Affiliates program)/i.test(first) ||
      (/^summary: /i.test(first) && blocks[1].toLowerCase().startsWith(first.slice(9, 36).toLowerCase()))
    ) {
      blocks.shift();
    } else break;
  }
  if (blocks[1] && /^by .{1,90}$/i.test(introLabel(blocks[0])) && introLabel(blocks[1]) === title) blocks.splice(1, 1);
  return blocks.join("\n\n");
}

export async function readArticle(item: { url: string; site: string; title: string }) {
  const { text, response } = await download(item.url, item.site, { Accept: "text/html" }, 3_000_000);
  if (!/text\/html|application\/xhtml/i.test(response.headers.get("content-type") ?? "")) return null;
  return extractTrailArticle(text, item);
}

// Reuse the publisher boundaries when Save archives a Reader copy, including
// background replay. Hold on to the original title even after a user rename.
export function trailTitle(frontmatter: string | null): string | null {
  try {
    const title = frontmatter && JSON.parse(frontmatter)?.trail_title;
    return typeof title === "string" && title ? title : null;
  } catch {
    return null;
  }
}

function editorialBody(markdown: string, site: string) {
  // The publisher rotates the obfuscated "EMAIL ARTICLE" URL on each page
  // request. Require all the footer controls before excluding that block.
  if (site === "themarginalian.org") {
    const banner = markdown.lastIndexOf("\n\n# www.themarginalian.org\n\n");
    const start = markdown.lastIndexOf("\n\n![BP](https://www.themarginalian.org/wp-content/", banner);
    if (
      start > 0 &&
      banner > start &&
      !markdown.slice(start + 2, banner).includes("\n") &&
      markdown.includes("\n\n#### PRINT ARTICLE\n\n#### [EMAIL ARTICLE]", start) &&
      markdown.includes("\n\n# View Full Site", start)
    )
      return markdown.slice(0, start);
  }
  if (site === "quantamagazine.org") {
    const start = markdown.lastIndexOf("\n\n*Get highlights of the most important news");
    if (
      start > 0 &&
      markdown.includes("\n\n## Also in ", start) &&
      markdown.includes("\n\n## Comment on this article\n\n", start)
    )
      return markdown.slice(0, start);
  }
  return markdown;
}

export function extractTrailArticle(text: string, item: { url: string; site: string; title: string }) {
  // This publisher puts the biography, newsletter and sponsor blocks inside
  // <article>. Only use its explicit editorial boundaries when both are present.
  let html = text;
  if (item.site === "smashingmagazine.com") {
    const intro = /<section\b[^>]*\bclass=["']?article__summary\b[^>]*>[\s\S]*?<\/section>\s*<\/div>/i.exec(text);
    const end = text.lastIndexOf("<div class=signature>");
    if (intro && end > intro.index + intro[0].length) {
      const body = text.slice(intro.index + intro[0].length, end);
      if (body.trimStart().startsWith("<p>")) html = "<article>" + body + "</article>";
    }
  }
  const { article, incomplete } = checkedArticle(html, item.url);
  if (
    incomplete ||
    article.words < 80 ||
    /just a moment|verify you are human|enable javascript and cookies/i.test(text.slice(0, 1000))
  )
    return null;
  // The inline edition is plain text. Keep the source available for media,
  // complex typesetting and pages where the integrity check was inconclusive.
  const markdown = trimIntro(editorialBody(article.markdown, item.site), item.title, item.site);
  const plain = markdown
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const textOnly = trimIntro(plain, item.title, item.site);
  if (
    textOnly.length < 220 ||
    /(?:this post is for paid subscribers|subscribe to (?:keep|continue) reading|upgrade to paid to read)/i.test(
      textOnly,
    )
  )
    return null;
  const words = textOnly.split(/\s+/).length;
  return { article: { ...article, markdown, words }, textOnly, minutes: Math.ceil(words / 230) };
}

export async function readEssay(item: { url: string; site: string; title: string }) {
  return (await readArticle(item))?.textOnly ?? null;
}

// A publisher's feed can contain a convincing lead even when the rest is
// gated. Cache readability, retry time and duration without storing the text.
// The scheduler checks public candidates independently of the owner's habits.
const editionsKey = "discover/availability-v1.json";
type Editions = Record<string, { readable: boolean; retryAt: number; minutes?: number }>;

export async function editions(bucket: Env["R2_PRIVATE"]): Promise<Editions> {
  if (!bucket) return {};
  const object = await bucket.get(editionsKey);
  return object ? object.json<Editions>() : {};
}

export async function checkEditions(env: Env, now: number) {
  const { DB, R2_PRIVATE: bucket } = env;
  if (!bucket) return;
  const state = await editions(bucket);
  const { results } = await DB.prepare(
    `SELECT id,site,title,url FROM (
    SELECT id,site,title,url,published_at,
      row_number() OVER (PARTITION BY site ORDER BY imported_at DESC,published_at DESC,id) AS n
    FROM discover_items
  ) WHERE n <= 24 ORDER BY n,published_at DESC,id`,
  ).all<Pick>();
  const current = new Set(results.map((row) => row.id));
  const due = results.filter(({ id }) => {
    const prior = state[id];
    // Older successful checks predate full-text durations. Refresh them once,
    // within the usual batch limit, without bypassing failed publishers' backoff.
    return !prior || prior.retryAt <= now || (prior.readable && prior.minutes == null);
  }).slice(0, 12);
  if (!due.length) return;
  for (const id of Object.keys(state)) if (!current.has(id)) delete state[id];
  const checked: { id: string; title: string; article: string }[] = [];
  // At most three fetches in flight. A temporary publisher error can only
  // hide a recommendation, never an open document or an existing saved copy.
  for (let i = 0; i < due.length; i += 3) {
    await Promise.all(
      due.slice(i, i + 3).map(async (item) => {
        try {
          const edition = await readArticle(item);
          const readable = !!edition;
          if (edition && env.AI && trusted(item.url, item.site)) {
            checked.push({ id: item.id, title: item.title, article: edition.textOnly });
          }
          state[item.id] = { readable, retryAt: now + (readable ? 24 : 6) * hour, minutes: edition?.minutes };
        } catch {
          state[item.id] = { readable: false, retryAt: now + hour };
        }
      }),
    );
  }
  await bucket.put(editionsKey, JSON.stringify(state), { httpMetadata: { contentType: "application/json" } });
  await enrich(env, checked, current, now).catch(() => console.warn("Discover classification deferred"));
}
