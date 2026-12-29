import { decodeEntities, extractArticle } from "./extract";
import type { LinkRow } from "./store";
import { arxivId, linkKind } from "./urls";

// Posts, videos and PDFs: what they are, from the place that knows best
// (X's and FixTweet's posts, YouTube's and Vimeo's embeds, file names, arXiv).

/** The words of a post as X's own embed gives them: paragraphs, no media links. */
export function postText(oembedHtml: string): string {
  const p = oembedHtml.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "";
  return decodeEntities(p
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<a[^>]*>(?:pic\.twitter\.com|https?:\/\/t\.co)[^<]*<\/a>/gi, "")
    .replace(/<a[^>]*>([^<]*)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A short title from a post's first line, cut at a word. */
export function titleFromText(text: string, max = 90): string {
  const first = (text.split("\n").map((l) => l.replace(/https?:\/\/\S+/g, "").trim()).find((l) => l.length > 0) ?? "");
  if (first.length <= max) return first.replace(/[:：]\s*$/, "");
  const cut = first.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 40)).replace(/[,;:—-]\s*$/, "") + "…";
}

/** "Some-Paper_v2.pdf" → "Some Paper v2". */
export function titleFromPdfUrl(url: string): string | null {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
    const base = name.replace(/\.pdf$/i, "").replace(/[-_]+/g, " ").trim();
    return base.length >= 3 && !/^\d+(\.\d+)?(v\d+)?$/.test(base) ? base : null;
  } catch { return null; }
}

/** A post as FixTweet's public API gives it: the whole text (long posts too), real photos, the quoted post. */
export interface FxPost {
  id?: string;
  truncated?: boolean;
  text?: string;
  url?: string;
  author?: { name?: string; screen_name?: string };
  media?: { photos?: Array<{ url: string }>; videos?: Array<{ url?: string; thumbnail_url?: string }>; all?: unknown[] };
  quote?: FxPost | null;
  article?: XArticle | null;
}

interface Description {
  title: string;
  site?: string;
  body?: string;
  image?: string;
  excerpt?: string;
  whole?: boolean;
  incomplete?: boolean;
}

// Keep a destination from ending the Markdown link early or introducing a
// second one. A rejected inline link still leaves all its visible words.
function destination(url: unknown): string | undefined {
  if (typeof url !== "string" || !/^https?:\/\/[^\s<>"\\]+$/i.test(url)) return;
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** An X Article as FixTweet gives it: Draft.js blocks, an entity list (links, pictures, posts), the pictures. */
export interface XArticle {
  title?: string;
  cover_media?: { media_info?: { original_img_url?: string } };
  content?: {
    blocks: Array<{ type: string; text: string; inlineStyleRanges?: Array<{ offset: number; length: number; style: string }>;
      entityRanges?: Array<{ offset: number; length: number; key: number | string }> }>;
    entityMap?: Array<{ key: string; value: { type: string; data: Record<string, unknown> } }> | Record<string, { type: string; data: Record<string, unknown> }>;
  };
  media_entities?: Array<{ media_id?: string; media_info?: {
    original_img_url?: string;
    preview_image?: { original_img_url?: string };
    variants?: Array<{ content_type?: string; url?: string }>;
  } }>;
}

function xResources(article: XArticle) {
  const map = article.content?.entityMap ?? [];
  const entities = new Map(Array.isArray(map) ? map.filter((e) => e?.key != null).map((e) => [String(e.key), e.value] as const) : Object.entries(map));
  const media = new Map((article.media_entities ?? []).filter((m) => m?.media_id != null).map((m) => [String(m.media_id), m.media_info]));
  return { entity: (key: number | string) => entities.get(String(key)), media };
}

// Unknown embeds can supply readable captions. Never emit their HTML, arbitrary
// properties or active Markdown links. The original stays available for replay.
function embedLabel(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\s\uFFFC]+/g, " ").replace(/[\[\]<>]/g, "").trim() : "";
}

/** An X Article as the reader's Markdown: headings, lists, quotes, code, bold/italic, links and pictures in place. */
export function xArticleMarkdown(article: XArticle): string {
  const blocks = article.content?.blocks ?? [];
  const { entity, media } = xResources(article);
  const styled = (b: (typeof blocks)[number]) => {
    // Cut the text at every place a style or link starts or ends, then wrap each piece.
    const cuts = new Set([0, b.text.length]);
    for (const r of [...(b.inlineStyleRanges ?? []), ...(b.entityRanges ?? [])]) { cuts.add(r.offset); cuts.add(r.offset + r.length); }
    const points = [...cuts].sort((x, y) => x - y);
    let out = "";
    for (let i = 0; i < points.length - 1; i++) {
      const [from, to] = [points[i], points[i + 1]];
      let piece = b.text.slice(from, to);
      if (!piece.trim()) { out += piece; continue; }
      const within = (r: { offset: number; length: number }) => r.offset <= from && r.offset + r.length >= to;
      const styles = (b.inlineStyleRanges ?? []).filter(within).map((r) => r.style.toLowerCase());
      const lead = piece.match(/^\s*/)![0], trail = piece.match(/\s*$/)![0];
      piece = piece.trim();
      if (styles.includes("code")) piece = `\`${piece}\``;
      // X sometimes italicizes just a period. Its Markdown delimiters in
      // "word*.*" are ambiguous and can swallow the next emphasized phrase.
      if (!/^\p{P}+$/u.test(piece)) {
        if (styles.includes("bold")) piece = `**${piece}**`;
        if (styles.includes("italic")) piece = `*${piece}*`;
      }
      const link = (b.entityRanges ?? []).filter(within).map((r) => entity(r.key)).find((e) => e?.type === "LINK");
      const url = destination(link?.data?.url);
      if (url) piece = `[${piece.replace(/[\[\]]/g, "")}](${url})`;
      out += lead + piece + trail;
    }
    return out.trim();
  };
  const out: string[] = [];
  let n = 0;
  for (const b of blocks) {
    if (!b || (b.type !== "atomic" && typeof b.text !== "string")) continue;
    if (b.type !== "ordered-list-item") n = 0;
    if (b.type === "atomic") {
      const entities = (b.entityRanges ?? []).map((r) => entity(r.key));
      const before = out.length;
      // The LATEX entity has empty data. The equation is the block's own text.
      if (entities.some((e) => e?.type === "LATEX") && typeof b.text === "string" && b.text.trim()) out.push("```math\n" + b.text + "\n```");
      for (const e of entities) {
        if (e?.type === "MARKDOWN") {
          // X stores its code samples, language and fences in the entity,
          // leaving only a space in the block. Don't style or decode the code.
          const raw = e.data?.markdown;
          if (typeof raw === "string" && raw.trim()) out.push(raw.trim());
        } else if (e?.type === "DIVIDER") {
          out.push("---");
        } else if (e?.type === "MEDIA") {
          for (const item of Array.isArray(e.data?.mediaItems) ? e.data.mediaItems : []) {
            const info = item?.mediaId != null ? media.get(String(item.mediaId)) : undefined;
            const src = destination(info?.original_img_url) ?? destination(info?.preview_image?.original_img_url);
            if (src) out.push(`![](${src})`);
            // Animated GIFs arrive as MP4s with a separate still image.
            const video = info?.variants?.find((v) => v.content_type === "video/mp4" && /^https:\/\/video\.twimg\.com\/[^\s()]+$/.test(v.url ?? ""));
            if (video) out.push(`[Watch the video on X](${video.url})`);
          }
        } else if (e?.type === "TWEET" && /^\d+$/.test(String(e.data?.tweetId))) {
          out.push(`> [A post on X](https://x.com/i/status/${e.data.tweetId})`);
        } else if (e && e.type !== "LATEX") {
          const label = embedLabel(e.data?.text) || embedLabel(e.data?.caption) || embedLabel(e.data?.title);
          if (label) out.push(label);
        }
      }
      if (out.length === before && embedLabel(b.text)) out.push(embedLabel(b.text));
      continue;
    }
    if (b.type === "code-block") { if (b.text.trim()) out.push("```\n" + b.text + "\n```"); continue; }
    const text = styled(b);
    if (!text) continue;
    if (/^header-/.test(b.type)) out.push(`## ${text.replace(/\*\*/g, "")}`);
    else if (b.type === "unordered-list-item") out.push(`- ${text}`);
    else if (b.type === "ordered-list-item") out.push(`${++n}. ${text}`);
    else if (b.type === "blockquote") out.push(`> ${text}`);
    else out.push(text);
  }
  return out.join("\n\n");
}

function linkBareUrls(text: string): string {
  return text.replace(/(^|[\s(])(https?:\/\/[^\s)]+)/g, (_, pre: string, href: string) => {
    let label = href;
    try { const u = new URL(href); label = (u.hostname.replace(/^www\./, "") + u.pathname).replace(/\/$/, ""); } catch { /* keep it */ }
    return `${pre}[${label}](${href})`;
  });
}

/** A post as the reader's Markdown: its paragraphs, its photos (no avatars), and a quoted post as a quote. */
export function postMarkdown(post: FxPost, url: string): string {
  const parts = (post.text ?? "").split(/\n{2,}/).map((p) => linkBareUrls(p.trim())).filter(Boolean);
  const appendMedia = (item: FxPost) => {
    for (const photo of item.media?.photos ?? []) {
      const src = destination(photo?.url);
      if (src) parts.push(`![](${src})`);
    }
    for (const video of item.media?.videos ?? []) {
      if (!video) continue;
      const poster = destination(video.thumbnail_url);
      if (poster) parts.push(`![](${poster})`);
      const href = destination(item.url) ?? destination(url);
      if (href) parts.push(`[Watch the video on X](${href})`);
    }
  };
  appendMedia(post);
  const q = post.quote;
  if (q) {
    const who = q.author?.name ? `**${q.author.name}**${q.author.screen_name ? ` @${q.author.screen_name}` : ""}` : "";
    const lines = [who, ...(q.text ?? "").split(/\n+/).map((l) => linkBareUrls(l.trim()))].filter(Boolean);
    if (lines.length) parts.push(lines.map((l) => `> ${l}`).join("\n"));
    appendMedia(q);
  }
  return parts.join("\n\n");
}

/** Check the final copy in source order. A second occurrence must have its
 * own match, including when two blocks or images are identical. */
function orderedMatches(body: string) {
  let cursor = 0;
  return (part: string) => {
    const start = body.indexOf(part, cursor);
    if (start < 0) return false;
    cursor = start + part.length;
    return true;
  };
}

// Text can survive with different inline styling. Check the actual code,
// formulas and media separately, where punctuation and destinations matter.
function completeArticle(article: XArticle, body: string): boolean {
  const { entity, media } = xResources(article);
  const words = (s: string) => s.replace(/\]\(https?:\/\/[^\s()]+\)/g, "").replace(/[\s*`\[\]]/g, "");
  const text = orderedMatches(words(body));
  const literal = orderedMatches(body);
  for (const block of article.content?.blocks ?? []) {
    if (typeof block?.text !== "string") return false;
    const refs = (block.entityRanges ?? []).map((r) => entity(r.key));
    if (block.type !== "atomic") {
      if (!/^(unstyled|paragraph|header-\w+|unordered-list-item|ordered-list-item|blockquote|code-block)$/.test(block.type)) return false;
      if (!text(words(block.text))) return false;
      if (block.type === "code-block" && block.text.trim() && !literal("```\n" + block.text + "\n```")) return false;
      if (refs.some((e) => !e || !["LINK", "MENTION", "HASHTAG", "CASHTAG"].includes(e.type))) return false;
      continue;
    }
    if (!refs.length) return false;
    for (const e of refs) {
      switch (e?.type) {
        case "LATEX":
          if (!block.text.trim() || !literal("```math\n" + block.text + "\n```")) return false;
          break;
        case "MARKDOWN": {
          const raw = e.data?.markdown;
          if (typeof raw !== "string" || !raw.trim() || !literal(raw.trim())) return false;
          if (raw.trim().startsWith("```") && !/\n[ \t]*```[ \t]*$/m.test(raw)) return false;
          break;
        }
        case "DIVIDER":
          if (!literal("---")) return false;
          break;
        case "TWEET":
          if (!literal(`(https://x.com/i/status/${e.data?.tweetId})`)) return false;
          break;
        case "MEDIA": {
          const items = e.data?.mediaItems;
          if (!Array.isArray(items) || !items.length) return false;
          for (const item of items) {
            const info = media.get(String(item?.mediaId));
            const src = destination(info?.original_img_url) ?? destination(info?.preview_image?.original_img_url);
            if (!src || !literal(`![](${src})`)) return false;
            if (info?.variants?.length && !info.variants.some((v) => v.content_type === "video/mp4" && v.url && literal(`(${v.url})`))) return false;
          }
          break;
        }
        default: return false;
      }
    }
  }
  return true;
}

function completePost(post: FxPost, url: string, body: string): boolean {
  const found = orderedMatches(body);
  for (const item of [post, post.quote]) {
    if (!item) continue;
    if (item.truncated || item.article || (item !== post && item.quote)) return false;
    for (const line of (item.text ?? "").split(/\n+/)) {
      if (line.trim() && !found(linkBareUrls(line.trim()))) return false;
    }
    const { photos = [], videos = [], all = [] } = item.media ?? {};
    if (item !== post && !item.text?.trim() && !photos.length && !videos.length) return false;
    if (all.length > photos.length + videos.length) return false;
    for (const photo of photos) {
      const src = destination(photo?.url);
      if (!src || !found(`![](${src})`)) return false;
    }
    for (const video of videos) {
      if (!video) return false;
      const poster = destination(video.thumbnail_url);
      if (video.thumbnail_url && (!poster || !found(`![](${poster})`))) return false;
      if (!found(`[Watch the video on X](${destination(item.url) ?? destination(url)})`)) return false;
    }
  }
  return true;
}

/** A private archive can be checked again later without contacting X. */
export function describeXSource(post: FxPost, url: string): Description | null {
  const id = url.match(/\/status(?:es)?\/(\d+)/)?.[1];
  if (post.id && id && String(post.id) !== id) return null;
  const site = post.author?.name;
  const article = post.article;
  if (article) {
    const body = xArticleMarkdown(article);
    const whole = !!body && !post.truncated && completeArticle(article, body);
    return {
      title: article.title || titleFromText(body) || `${site ?? "A post"} on X`,
      site, body: body || undefined, whole, incomplete: !whole,
      image: destination(article.cover_media?.media_info?.original_img_url),
      excerpt: body.replace(/^```[^\n]*$/gm, "").replace(/[#*>\[\]]|\(https?:[^)]*\)/g, "").slice(0, 280),
    };
  }
  const body = postMarkdown(post, url);
  if (!body && !post.id && !post.media && !post.quote) return null;
  const whole = !!body && completePost(post, url, body);
  return { title: titleFromText(post.text ?? "") || `${site ?? "A post"} on X`, site,
    body: body || undefined, excerpt: post.text?.slice(0, 280), whole, incomplete: !whole };
}

async function fxPost(url: string): Promise<FxPost | null> {
  const id = url.match(/\/status(?:es)?\/(\d+)/)?.[1];
  if (!id) return null;
  try {
    // FixTweet refuses requests without a User-Agent (401).
    const r = await fetch(`https://api.fxtwitter.com/status/${id}`,
      { headers: { "User-Agent": "anurag-os-reader/1.0" }, signal: AbortSignal.timeout(8_000) });
    if (!r.ok || r.status === 206 || r.headers.has("Content-Range")) return null;
    return ((await r.json()) as { tweet?: FxPost }).tweet ?? null;
  } catch { return null; }
}

interface OEmbed { title?: string; author_name?: string; html?: string; thumbnail_url?: string }

async function oembed(endpoint: string, url: string): Promise<OEmbed | null> {
  try {
    const r = await fetch(`${endpoint}?url=${encodeURIComponent(url)}&format=json&omit_script=1&dnt=true`,
      { redirect: "follow", signal: AbortSignal.timeout(8_000) });
    return r.ok ? await r.json() as OEmbed : null;
  } catch { return null; }
}

/** What a non-article is, from the place that knows best (X's and YouTube's embeds, the file name, arXiv). */
export async function describeNonArticle(link: LinkRow): Promise<(Description & { source?: FxPost }) | null> {
  const host = new URL(link.url).hostname.replace(/^(www|m|mobile)\./, "");
  const kind = linkKind(link.url, link.fetch_error);
  if (kind === "post" && /^(x\.com|twitter\.com)$/.test(host)) {
    const fx = await fxPost(link.url);
    const copy = fx && describeXSource(fx, link.url);
    const structured = fx && copy ? { ...copy, source: fx } : null;
    if (structured?.body || structured?.source.article) return structured;
    const o = await oembed("https://publish.twitter.com/oembed", link.url);
    if (!o?.html) return structured;
    const text = postText(o.html);
    const truncated = text.endsWith("…");
    const body = text + (truncated ? `\n\n[Read the whole post on X](${link.url})` : "");
    return { title: titleFromText(text) || `${o.author_name ?? "A post"} on X`, site: o.author_name,
      body, excerpt: text.slice(0, 280), whole: false, incomplete: true, source: structured?.source };
  }
  if (kind === "video") {
    const endpoint = /youtu/.test(host) ? "https://www.youtube.com/oembed" : /vimeo\.com$/.test(host) ? "https://vimeo.com/api/oembed.json" : null;
    const o = endpoint ? await oembed(endpoint, link.url) : null;
    return o?.title ? { title: o.title, site: o.author_name, image: o.thumbnail_url } : null;
  }
  if (kind === "pdf") {
    const arxiv = arxivId(link.url);
    if (arxiv) {
      try {
        const r = await fetch(`https://arxiv.org/abs/${arxiv}`, { signal: AbortSignal.timeout(8_000) });
        const t = r.ok ? extractArticle(await r.text(), `https://arxiv.org/abs/${arxiv}`).title : null;
        if (t) return { title: t.replace(/^\[[^\]]+\]\s*/, ""), site: "arXiv" };
      } catch { /* fall through to the file name */ }
    }
    const fromName = titleFromPdfUrl(link.url);
    return fromName ? { title: fromName } : null;
  }
  return null;
}
