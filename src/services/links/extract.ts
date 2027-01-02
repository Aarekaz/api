import Defuddle from "defuddle";
import { parseHTML } from "linkedom";
import {
  absoluteUrl,
  decodeEntities,
  domInlineToMarkdown,
  htmlToMarkdownBlocks,
  isAvatarUrl,
  isGenericAlt,
  mathTexFromNode,
  tableMarkdownFromDom,
} from "./dom-markdown";
import { parseDocument } from "htmlparser2";

// A page's HTML as the reader's Markdown: Defuddle (on linkedom) isolates the
// article and strips clutter; our recursive DOM serializer (dom-markdown.ts)
// preserves nested blockquotes, lists, code newlines, inline code, links inside
// emphasis, <figcaption>, and MathML/Distill formulas without regex tag parsing.

export const EXTRACTOR_VERSION = 2;
export { decodeEntities, isGenericAlt };

export interface Article {
  title: string | null;
  site: string | null;
  excerpt: string | null;
  markdown: string;
  words: number;
  /** Lead image (og:image), absolute. */
  image: string | null;
  /** The site's icon, absolute. */
  icon: string | null;
}

export function absolute(src: string | undefined, base: string): string | null {
  return absoluteUrl(src, base);
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\x60]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** Profile pictures and tiny thumbnails: X's avatars, Substack's 40-pixel crops, "X avatar for @…". */
export function isAvatar(src: string, alt = ""): boolean {
  return isAvatarUrl(src, alt);
}

/** A block that's only links to social networks ("- [LinkedIn](…)", "YouTube · Instagram · TikTok"). */
function isSocialLinks(block: string): boolean {
  const links = [...block.matchAll(/\[([^\]]+)\]\([^)]*\)/g)].map((m) => m[1].trim().toLowerCase().replace(/[,.]$/, ""));
  if (links.length === 0) return false;
  const rest = block.replace(/\[([^\]]+)\]\([^)]*\)/g, "").replace(/[-*·•|,\s]/g, "");
  const networks = /^(linkedin|x|twitter|youtube|instagram|tiktok|facebook|github|threads|bluesky|mastodon|email|rss|substack|spotify|apple podcasts|reddit|discord)$/;
  return rest.length === 0 && links.every((l) => networks.test(l));
}

/** An image as Markdown, or "" for tracking pixels, avatars and inline data. */
export function imageMarkdown(tag: string, base: string): string {
  const src = absolute(attr(tag, "src"), base) ?? absolute(attr(tag, "data-src"), base)
    ?? absolute(attr(tag, "srcset")?.trim().split(/[\s,]/)[0], base);
  if (!src) return "";
  const width = Number(attr(tag, "width") ?? "0"), height = Number(attr(tag, "height") ?? "0");
  const rawAlt = decodeEntities(attr(tag, "alt") ?? "").replace(/[\[\]]/g, "").trim();
  // An inline equation often has precisely the height of one line of text.
  const formula = /[=∑∫√²^]|(?:^|[^a-z])(?:latex|katex|math|equation|formula)\b/i.test(`${rawAlt} ${src}`);
  const min = formula ? 3 : 40;
  if ((width > 0 && width < min) || (height > 0 && height < min)) return "";
  if (isAvatar(src, rawAlt)) return "";
  const alt = isGenericAlt(rawAlt) ? "" : rawAlt;
  return `![${alt}](${src})`;
}

/**
 * A newsletter's furniture, not the writer's words: "Subscribe now", "Thanks for
 * reading X! Subscribe for free…", "Become a paid subscriber…", share buttons,
 * WordPress's "Copy shortlink · Manage subscriptions". Only short lines.
 */
export function isBoilerplate(line: string): boolean {
  const text = line.replace(/!\[[^\]]*\]\([^)]*(?:\s+"(?:\\.|[^"])*")?\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:> ?)*(?:#{1,6} |- |> )/, "").replace(/[*_]/g, "").trim();
  if (text.length > 200) return false;
  return /^subscribe(?:d| now| for free)?[.!]?$/i.test(text)
    || /^(?:please )?subscribe (?:for free|to receive)\b|^become a paid subscriber\b/i.test(text)
    || /(?:^|[.!?]\s+)subscribe to (my|our|this|the) (newsletters?|blog|publication)\b/i.test(text)
    || /^thanks for reading\b.*\b(?:subscribe|subscriber)\b/i.test(text)
    || /^subscribe (?:for more |to get )|^continue reading this post for free\b/i.test(text)
    || /^(?:subscribe|sign in|log in|register) (?:now )?to (?:continue reading|keep reading|unlock this (?:article|post|story))\b/i.test(text)
    || /^(?:download .+ on newsletter signup|share this post .+ for the referrals|share this):?[.!]?$/i.test(text)
    || /^get \d+% off\b/i.test(text)
    || /copy shortlink|manage subscriptions|view post in reader|report this content/i.test(text)
    || /^(share|like|comment|restack|sign up|sign in|log in|discussion about this post|related|leave a comment|get my newsletter|newsletter)$/i.test(text)
    || /^share on (facebook|x|twitter|linkedin|reddit|threads|bluesky|email)\b|opens in new window|have a wordpress\.com account|already on my mailing list|reader-supported publication|^the rich text element allows you/i.test(text);
}

/** Stored Markdown with avatars and newsletter furniture taken out (for text saved before the rules existed). */
export function cleanMarkdown(markdown: string, url?: string): string {
  return cleanBlocks(markdown.split("\n\n"), url);
}

function cleanBlocks(lines: string[], url?: string): string {
  const seen = new Set<string>();
  let path: string | null = null;
  try { path = url ? new URL(url).pathname.replace(/\/$/, "") : null; } catch { /* keep null */ }
  const trimmed = lines.map((b) => b.trim()).filter(Boolean);
  const blocks: string[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    const block = trimmed[i];
    if (block.startsWith("```")) { blocks.push(block); continue; }
    const image = block.match(/^!\[([^\]]*)\]\((\S+)(?:\s+"(?:\\.|[^"])*")?\)$/);
    if (image) {
      if (isAvatar(image[2], image[1])) continue;
    } else if (isBoilerplate(block) || isSocialLinks(block)) {
      continue;
    }
    // A heading that is only a link to another page is a "related posts" card, not a section,
    // unless real prose immediately follows it.
    const linkHeading = block.match(/^#{1,6} \[[^\]]+\]\(([^)]+)\)$/);
    if (linkHeading && !linkHeading[1].includes("#")) {
      let samePath = false;
      try { samePath = new URL(linkHeading[1]).pathname.replace(/\/$/, "") === path; } catch { samePath = false; }
      if (!samePath) {
        const next = trimmed[i + 1] ?? "";
        const nextIsProse = next.length >= 40 && !next.startsWith("#") && !next.startsWith("- ") && !next.startsWith("![") && !isBoilerplate(next) && !isSocialLinks(next);
        if (!nextIsProse) continue;
      }
    }
    // Pages that render the story twice (a mobile and a desktop copy) or repeat a card: keep the first.
    if (block.length >= 40) {
      if (seen.has(block)) continue;
      seen.add(block);
    }
    blocks.push(block);
  }
  // A gallery can end the story. Only drop thumbnail strips following footer controls.
  let end = blocks.length;
  while (end > 0 && /^!\[/.test(blocks[end - 1])) end--;
  const footer = trimmed[trimmed.length - (blocks.length - end) - 1];
  if (blocks.length - end >= 3 && footer && (isBoilerplate(footer) || isSocialLinks(footer))) blocks.splice(end);
  return blocks.map((block) => block.startsWith("```") ? block : unwrapRedirects(block)).join("\n\n");
}

/** Links that go through a tracker first (Google Docs' google.com/url?q=…, Facebook's l.php?u=…) point at where they go. */
export function unwrapRedirects(markdown: string): string {
  return markdown.replace(/\]\((https?:\/\/(?:www\.)?(?:google\.com\/url\?q=|l\.facebook\.com\/l\.php\?u=)([^)&\s]+)[^)\s]*)\)/g,
    (whole, _url: string, target: string) => {
      try { const real = decodeURIComponent(target); return /^https?:\/\//.test(real) ? `](${real})` : whole; } catch { return whole; }
    });
}

/** A data table as Markdown ("| a | b |"), or null for a layout table (one column, nested, or long cells). */
export function tableMarkdown(html: string, base: string): string | null {
  const doc = parseDocument(`<table>${html}</table>`, { decodeEntities: false });
  const table = (doc.children ?? []).find((n) => n.type === "tag" && n.name === "table");
  return table ? tableMarkdownFromDom(table as unknown as Parameters<typeof tableMarkdownFromDom>[0], base) : null;
}

function plain(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/** Prefer the writer's TeX. Flattening a fraction or power changes its value. */
export function mathText(raw: string, alt?: string): string {
  const attrs = alt ? ` alttext="${alt.replace(/"/g, "&quot;")}"` : "";
  const doc = parseDocument(`<math${attrs}>${raw}</math>`, { decodeEntities: false });
  const node = (doc.children ?? []).find((n) => n.type === "tag" && n.name === "math");
  return node ? mathTexFromNode(node as unknown as Parameters<typeof mathTexFromNode>[0]) : "";
}

/** Text with its emphasis, code and links kept as Markdown: **bold**, *italic*, `code`, [text](url). */
export function inline(html: string, base: string): string {
  return domInlineToMarkdown(html, base);
}

function metaTags(html: string): Map<string, string> {
  const meta = new Map<string, string>();
  for (const tag of html.match(/<meta\s[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const m of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? "";
    const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
    if (key && attrs.content && !meta.has(key)) meta.set(key, decodeEntities(attrs.content).trim());
  }
  return meta;
}

// Short openings, sign-offs and even whole sections can be only a few words.
// Trim recognizable controls at the edges, never everything up to a long paragraph.
export function trimToArticle(lines: string[]) {
  const control = (line: string) => /^(?:#{1,6} )?(?:your cart|order the (?:book|bestseller)|subscribe|click here|join [\d,.]+[km]?\+? readers|connect with me|[●•] newsletter)$/i.test(line)
    || /^#{1,6} go back to /i.test(line);
  let start = 0;
  // Some builders wrap each menu label in <p> instead of using <nav>.
  // Only skip a group of labels before a title with clear navigation cues.
  const title = lines.findIndex((line) => line.startsWith("# "));
  if (title === 1 && /^© .+ \d{4}$/.test(lines[0])) start = title;
  if (title > 1) {
    const lead = lines.slice(0, title);
    if (lead.every((line) => /^\d+\. \[[^\]]+\]\(https?:\/\/\S+\)$/.test(line))) start = title;
    if (lead.every((line) => line.startsWith("![") || /^[\p{L}]+$/u.test(line))
      && lead.filter((line) => /^(?:home|about|contact|login|search)$/i.test(line)).length >= 2) start = title;
  }
  while (start < lines.length && control(lines[start])) start++;
  while (lines.length > start && control(lines[lines.length - 1])) lines.pop();
  lines.splice(0, start);
}

/**
 * The page's longest run of text in one table cell or div (with no cell or div inside it), split into
 * paragraphs at blank lines. Null when nothing there is long enough to be an article.
 */
export function breakSeparated(html: string, base: string): string[] | null {
  const blocks = [
    ...html.matchAll(/<td\b[^>]*>((?:(?!<\/?td\b)[\s\S])*?)<\/td>/gi),
    ...html.matchAll(/<div\b[^>]*>((?:(?!<\/?div\b)[\s\S])*?)<\/div>/gi),
  ].map((m) => m[1]);
  const best = blocks.sort((a, b) => plain(b).length - plain(a).length)[0];
  if (!best || plain(best).length < 1500) return null;
  return best
    .replace(/<img\b[^>]*>/gi, "")
    .split(/(?:<br\s*\/?>\s*){2,}|<\/?p\b[^>]*>/i)
    .map((part) => inline(part, base))
    .filter((text) => text.length >= 2);
}

const BLOCK_TAG = /<\/?(?:div|section|p|ul|ol|blockquote|tr|table|main|article|figure|dl|dt|dd)\b[^>]*>/gi;
const TEX_MATH = /<math\b[\s\S]*?<annotation\b[^>]*encoding=["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>[\s\S]*?<\/math>/gi;

/**
 * A page built of <div>s (Notion, many app-made blogs), read as its blocks in order: every block-level
 * tag ends a paragraph, headings keep their level, list items their dash, images their place, and maths
 * (MathML) becomes its TeX. Null when the blocks hold too little text to be an article.
 */
export function divBlocks(html: string, base: string): string[] | null {
  const cut = "\u0000";
  const marked = html
    .replace(TEX_MATH, (_, tex: string) => ` $${decodeEntities(tex).trim()}$ `)
    .replace(/<math\b[\s\S]*?<\/math>/gi, (m) => ` ${plain(m)} `)
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `${cut}${"#".repeat(Number(n))} `)
    .replace(/<\/h[1-6]>/gi, cut)
    .replace(/<li\b[^>]*>/gi, `${cut}- `)
    .replace(/<\/li>/gi, cut)
    .replace(BLOCK_TAG, cut)
    .replace(/(?:<br\s*\/?>\s*){2,}/gi, cut);
  const lines: string[] = [];
  for (const piece of marked.split(cut)) {
    const image = piece.trim().match(/^!\[[^\]]*\]\([^)]+\)$/);
    if (image) { lines.push(image[0]); continue; }
    const head = piece.match(/^(#{1,6} |- )/)?.[1] ?? "";
    const text = inline(piece.slice(head.length), base);
    if (text.length < 2) continue;
    lines.push(head + text);
  }
  const words = lines.filter((l) => !l.startsWith("![")).join(" ").split(/\s+/).filter(Boolean).length;
  return words >= 150 ? lines : null;
}

function proseWordCount(lines: string[]): number {
  return lines
    .filter((l) => !l.startsWith("!["))
    .join(" ")
    .replace(/!\[[^\]]*\]\([^)]*(?:\s+"(?:\\.|[^"])*")?\)/g, "")
    .split(/\s+/)
    .filter(Boolean).length;
}

function stripNoiseBeforeDom(html: string): string {
  let content = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const tag of ["script", "style", "noscript", "template"]) {
    content = content.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, "gi"), "");
  }
  return content;
}

function tryDefuddle(html: string, url: string): { content: string; title: string; site: string; description: string; image: string; favicon: string } | null {
  // Skip Defuddle for MathML/Distill papers (preserves exact <annotation x-tex>
  // and custom <d-math> elements without double-emitting equations) or giant
  // >1.8MB pages to keep Worker CPU predictable; our DOM serializer handles them directly.
  if (html.length > 1_800_000 || /<d-math\b|<math\b/i.test(html)) return null;
  try {
    const { document } = parseHTML(html);
    const result = new Defuddle(document as unknown as ConstructorParameters<typeof Defuddle>[0], {
      url,
      markdown: false,
      separateMarkdown: false,
      useAsync: false,
      removeHiddenElements: true,
      removeExactSelectors: true,
      removePartialSelectors: true,
      removeLowScoring: true,
    }).parse();
    if (!result?.content || !result.content.trim()) return null;
    return {
      content: result.content,
      title: result.title ?? "",
      site: result.site ?? "",
      description: result.description ?? "",
      image: result.image ?? "",
      favicon: result.favicon ?? "",
    };
  } catch {
    return null;
  }
}

function countFigcaptions(html: string): number {
  return (html.match(/<figcaption\b/gi) ?? []).length;
}

/** The readable part of a page as Markdown: headings, paragraphs, nested lists, quotes, code, captions and math. */
export function extractArticle(html: string, url: string): Article {
  const meta = metaTags(html);
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const rawMetaTitle = meta.get("og:title") || meta.get("twitter:title") || (titleTag ? plain(titleTag) : "") || null;
  let host: string | null = null;
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { /* keep null */ }

  const sanitized = stripNoiseBeforeDom(html);

  // Isolate an explicit <article> or <main> scope if present.
  const articles = [...sanitized.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map((m) => m[1]);
  const explicitScope = articles.sort((a, b) => b.length - a.length)[0]
    ?? sanitized.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]
    ?? null;
  const fallbackScope = explicitScope
    ?? sanitized.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1]
    ?? sanitized;

  const domLines = htmlToMarkdownBlocks(fallbackScope, url);
  trimToArticle(domLines);
  const defuddled = tryDefuddle(sanitized, url);
  let lines = domLines;

  if (defuddled) {
    const defuddleLines = htmlToMarkdownBlocks(defuddled.content, url);
    trimToArticle(defuddleLines);
    const defWords = proseWordCount(defuddleLines);
    const domWords = proseWordCount(domLines);
    const keptFigcaps = countFigcaptions(defuddled.content) >= countFigcaptions(fallbackScope);
    // Prefer Defuddle when there's no explicit article/main (unless it stripped
    // the <h1> anchor and left leading menu labels behind), or when it removes
    // clutter without dropping ≥10% of prose or any <figcaption>.
    const leftLeadNav = domLines.length < defuddleLines.length && defuddleLines[0] !== domLines[0] && domLines.some((l) => defuddleLines.includes(l));
    const flattenedBlocks = defuddleLines.length < Math.max(2, Math.floor(domLines.length * 0.5));
    if (
      (!explicitScope && defWords > 0 && !leftLeadNav && !flattenedBlocks && keptFigcaps)
      || (defWords > 0 && keptFigcaps && !flattenedBlocks && defWords >= domWords * 0.9 && defWords <= domWords * 1.15 && !leftLeadNav)
    ) {
      lines = defuddleLines;
    }
  }

  // Old hand-made pages (paulgraham.com) and div-only SPA pages (Notion) have no <p> tags.
  // Both fallbacks run only when DOM extraction found very little prose.
  if (proseWordCount(lines) < 150) {
    const withImages = fallbackScope.replace(/<img\b[^>]*>/gi, (tag) => {
      const md = imageMarkdown(tag, url);
      return md ? `<p>${md}</p>` : "";
    });
    const fallback = [breakSeparated(fallbackScope, url), divBlocks(withImages, url)]
      .filter((f): f is string[] => f !== null)
      .sort((a, b) => proseWordCount(b) - proseWordCount(a))[0];
    if (fallback && proseWordCount(fallback) > proseWordCount(lines) * 2) lines = fallback;
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("```") && isBoilerplate(lines[i])) lines.splice(i, 1);
  }
  trimToArticle(lines);

  const title = rawMetaTitle || (defuddled?.title?.trim() || null);
  const site = meta.get("og:site_name") || (defuddled?.site?.trim() || null) || host;

  // Drop a leading heading or title-banner GIF that only repeats the title.
  if (title && lines[0]?.replace(/^#{1,6} /, "").replace(/\*/g, "") === title) lines.shift();
  if (title) {
    const leadImg = lines[0]?.match(/^!\[([^\]]*)\]\([^)]+\)$/);
    if (leadImg && leadImg[1].trim().toLowerCase() === title.trim().toLowerCase()) lines.shift();
  }

  const markdown = cleanBlocks(lines, url);
  if (markdown.length > 950_000) throw new Error("Article exceeds the saved text limit");
  const words = markdown.replace(/!\[[^\]]*\]\([^)]*(?:\s+"(?:\\.|[^"])*")?\)/g, "").split(/\s+/).filter(Boolean).length;
  const lead = absolute(meta.get("og:image") || meta.get("twitter:image") || defuddled?.image || undefined, url);
  const image = lead && !isAvatar(lead) ? lead : null;
  const iconTag = (html.match(/<link\b[^>]*rel\s*=\s*["'][^"']*(apple-touch-icon|icon)[^"']*["'][^>]*>/gi) ?? [])
    .sort((a, b) => Number(/apple-touch-icon/i.test(b)) - Number(/apple-touch-icon/i.test(a)))[0];
  let icon = iconTag ? absolute(attr(iconTag, "href"), url) : (defuddled?.favicon ? absolute(defuddled.favicon, url) : null);
  if (!icon) { try { icon = new URL("/favicon.ico", url).toString(); } catch { icon = null; } }
  const excerpt = meta.get("og:description")
    || meta.get("description")
    || (defuddled?.description?.trim() || null)
    || lines.find((l) => !l.startsWith("#") && !l.startsWith("![") && l.length > 60)?.replace(/\*\*?|\[|\]\([^)]*\)/g, "").slice(0, 280)
    || null;
  return { title, site, excerpt, markdown, words, image, icon };
}

/** The page's own address for itself (<link rel="canonical"> or og:url). */
export function canonicalUrl(html: string, base: string): string | null {
  const tag = html.match(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i)?.[0];
  return absolute(tag ? attr(tag, "href") : metaTags(html).get("og:url"), base);
}

/**
 * Titles sites give their pages for sharing, cleaned for a reading list:
 * `Dhravya Shah on X: "Jev changes a lot" / X` becomes the quoted words.
 */
export function cleanTitle(title: string): string {
  const x = title.match(/^(.+?) on (?:X|Twitter): ["“](.+)["”]\s*\/\s*(?:X|Twitter)$/s);
  if (x) return x[2].trim();
  return title.trim();
}
