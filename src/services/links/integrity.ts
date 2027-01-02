import { Parser } from "htmlparser2";
import {
  absolute, decodeEntities, extractArticle, imageMarkdown, inline, isBoilerplate, mathText, tableMarkdown, unwrapRedirects,
  type Article,
} from "./extract";

// Read the source independently of the extractor. Keep one ordered stream of
// visible blocks (including <figcaption>!) rather than building a DOM of a multi-MB paper.
type Block = { md: string; kind: "text" | "prose" | "media" | "unresolved" };
const boundary = /^(?:div|article|main|section|p|blockquote|h[1-6]|li|ul|ol|dl|dt|dd|figure|figcaption|td|th|tr|details|summary)$/;
const skip = /^(?:head|script|style|noscript|template|svg|nav|header|footer|aside|form|button|select|textarea)$/;
const furniture = /(?:^|[\s_-])(?:nav|navbar|navigation|byline|form|sharedaddy|book-callout|post-tags|l-gutter|menu|sidebar|footer|comments?|recommendations?|related|share|subscribe|signup|social|advertisement|ads|promo|cookie|modal|toolbar|breadcrumbs?)(?:[\s_-]|$)/i;
const special = /^(?:math|d-math|table|pre|video|audio|iframe)$/;

const gate = /^(?:(?:subscribe|register|sign in|log in|become a (?:paid )?(?:member|subscriber)) (?:now )?to (?:continue reading|keep reading|unlock (?:this|the)|read (?:the rest|the full))|(?:this|the) (?:article|post|story) is (?:only )?(?:available )?(?:for|to) (?:paid |premium )?(?:subscribers|members)|you(?:'ve| have|’ve) reached your (?:free )?article limit)\b/i;

function preCodeLines(raw: string): string {
  return decodeEntities(
    raw
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:div|p|tr|li)>/gi, "\n")
      .replace(/<\/span>(?=\s*<span\b[^>]*\b(?:line|code-line|token-line|hljs-ln-line|ec-line)\b)/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  ).replace(/\r\n?/g, "\n").trimEnd();
}

function sourceBlocks(html: string, url: string) {
  const blocks: Block[] = [];
  const scopes: { name: string; start: number; size: number; depth: number }[] = [];
  let best: { name: string; start: number; end: number; size: number } | undefined;
  let depth = 0, skipped = 0, size = 0, text = "", tag = "";
  let link = 0, gated = false, direct = false, formula = false;
  let capture: { depth: number; start: number; attrs: Record<string, string> } | undefined;
  const add = (md: string, kind: Block["kind"]) => {
    if (blocks.length >= 30_000 || size > 4_000_000) throw new Error("Page exceeds verification limits");
    blocks.push({ md, kind });
    size += md.length;
  };
  const flush = () => {
    if (text.trim()) {
      const md = inline(text, url);
      if (gate.test(md.replace(/[*_]/g, ""))) gated = true;
      if (md && !isBoilerplate(md)) {
        const body = md.replace(/\[[^\]]*\]\([^)]*\)/g, "").trim();
        const prose = !link && !/^h/.test(tag) && (body.length > 100 || /[.!?。！？…][”’"')]*$/u.test(body)
          || direct && /\S+\s+\S+\s+\S+/.test(body))
          && !/\bsubscribe\b.*\bnewsletter|\bnewsletter\b.*\bsubscribe|\bthanks for reading\b|\b(?:email|inbox)\b.*\b(?:address|sign up|posts?|updates?)\b/i.test(md);
        add(unwrapRedirects(md), formula ? "media" : prose ? "prose" : "text");
      }
    }
    text = "";
    formula = false;
  };
  const parser = new Parser({
    onopentag(name, attrs) {
      depth++;
      if (skipped || capture) return;
      if (skip.test(name) || "hidden" in attrs || attrs["aria-hidden"] === "true"
        || /display:\s*none|visibility:\s*hidden/i.test(attrs.style)
        || !/^(?:html|body|main|article)$/.test(name) && (furniture.test(attrs.class) || furniture.test(attrs.id))
        || /^(?:banner|navigation|contentinfo|dialog|menu|complementary)$/.test(attrs.role)) {
        skipped = depth;
        return;
      }
      if (/\bpaywall[-_](?:title|headline|cta|overlay|message|locked)\b/i.test((attrs.class || "") + " " + (attrs.id || ""))
        || attrs["data-paywall"] === "locked") gated = true;
      if (name === "a") link = depth;
      if (special.test(name) || name === "code" && !text.trim() && /^(?:article|div|main|section)$/.test(tag)) {
        capture = { depth, start: parser.endIndex + 1, attrs };
      } else if (name === "img") {
        const md = imageMarkdown(html.slice(parser.startIndex, parser.endIndex + 1), url);
        if (md) { flush(); add(md, "media"); }
        else if (attrs.src?.startsWith("data:") && attrs.alt?.includes("=")
          && !/^[012]$/.test(attrs.width) && !/^[012]$/.test(attrs.height)) {
          flush();
          add("```math\n" + decodeEntities(attrs.alt) + "\n```", "media");
        }
      } else if (boundary.test(name)) {
        flush();
        if (name === "article" || name === "main") scopes.push({ name, start: blocks.length, size, depth });
        direct = name === "div" && !attrs.class && !attrs.id && scopes.at(-1)?.name === "article" && scopes.at(-1)?.depth === depth - 1;
        tag = name;
      } else if (name === "br") {
        text += " ";
      } else if (/^(?:a|b|strong|em|i|code|del|s)$/.test(name)) {
        text += html.slice(parser.startIndex, parser.endIndex + 1);
      }
    },
    ontext(value) { if (!skipped && !capture) text += value; },
    onclosetag(name) {
      const closing = depth--;
      if (skipped) {
        if (closing === skipped) skipped = 0;
        return;
      }
      if (link === closing) link = 0;
      if (capture) {
        if (closing !== capture.depth) return;
        const { attrs, start } = capture;
        capture = undefined;
        const raw = html.slice(start, parser.startIndex)
          .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
        if (name === "math" || name === "d-math") {
          const tex = name === "math" ? mathText(raw, attrs.alttext) : decodeEntities(raw).trim();
          if (!tex) add("", "unresolved");
          else if ("block" in attrs || name === "math" && !text.trim() && tag !== "p") {
            flush();
            add("```math\n" + tex + "\n```", "media");
          } else {
            formula = true;
            const mark = name === "math" ? "$" : "`";
            text += mark + tex + mark;
          }
        } else if (name === "pre" || name === "code") {
          const code = preCodeLines(raw);
          if (code.trim()) { flush(); add("```\n" + code + "\n```", "media"); }
        } else if (name === "table") {
          const md = tableMarkdown(raw, url);
          if (md) { flush(); add(md, "media"); }
          else if (/<th\b/i.test(raw) && !/<table\b/i.test(raw)) add("", "unresolved");
        } else if (!/^[012]$/.test(attrs.width) && !/^[012]$/.test(attrs.height)) {
          const embed = absolute(attrs.src || attrs["data-src"] || raw.match(/<source\b[^>]*\bsrc=["']([^"']+)/i)?.[1], url);
          if (embed && !/google(tagmanager|syndication)|doubleclick\.net|facebook\.com\/plugins|\.substack\.com\/embed(?:[/?#]|$)/i.test(embed)) {
            flush();
            add("[" + (attrs.title || new URL(embed).hostname).replace(/[\[\]\n]/g, "") + "](" + embed + ")", "media");
          }
        }
        return;
      }
      if (boundary.test(name)) {
        flush();
        if (name === "article" || name === "main") {
          const scope = scopes.pop()!;
          const length = size - scope.size;
          if (!best || name === best.name && length > best.size || name === "article" && best.name === "main") {
            best = { name, start: scope.start, end: blocks.length, size: length };
          }
        }
        tag = "";
        direct = false;
      } else if (/^(?:a|b|strong|em|i|code|del|s)$/.test(name)) {
        text += "</" + name + ">";
      }
    },
  }, { decodeEntities: false });
  parser.end(html);
  flush();
  return { blocks: best ? blocks.slice(best.start, best.end) : blocks, gated };
}

function key(md: string): string {
  // Normalize math fences, inline math, indented nested blockquotes/lists, and image titles.
  if (md.startsWith("```math\n")) return "$" + md.slice(8, -4).replace(/\s/g, "") + "$";
  if (md.startsWith("$") && md.endsWith("$")) return md.replace(/\s/g, "");
  if (md.startsWith("```")) {
    const inner = md.replace(/^```[^\n]*\n/, "").replace(/\n```$/, "");
    return inner.replace(/\r\n?/g, "\n").replace(/\s+/g, "");
  }
  const img = md.match(/^!\[([^\]]*)\]\((\S+)(?:\s+"(?:\\.|[^"])*")?\)$/);
  if (img) return `img:${img[2]}`;
  return md
    .replace(/^\s*(?:> ?)*(?:#{1,6}|-|\*|\d+\.)\s+/gm, "")
    .replace(/^\s*(?:> ?)+/gm, "")
    .replace(/[\s*`_~]/g, "");
}

// Some Next.js pages serve only a shell plus a collection of public Markdown
// posts. Never execute page code or choose the longest string. Require an
// exact match between the route, active blog entry and document title.
function activeBlogPost(html: string, url: string, title: string | null): string | undefined {
  if (!title || html.length > 2_000_000 || !html.includes("__next_f.push") || !html.includes("initialActiveFile")) return;
  try {
    const slug = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
    const chunks: string[] = [];
    for (const [, script] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      const data = script.trim().match(/^self\.__next_f\.push\((\[1,[\s\S]*\])\);?$/)?.[1];
      if (!data) continue;
      const chunk = JSON.parse(data)[1];
      if (typeof chunk !== "string") return;
      chunks.push(chunk);
    }
    // Flight's T rows give byte lengths in hex. A character index cuts off
    // multibyte text or includes bytes from an unrelated neighboring post.
    const bytes = new TextEncoder().encode(chunks.join(""));
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const read = (start: number, end: number) => decoder.decode(bytes.subarray(start, end));
    const posts = new Map<string, string>();
    let ref: string | undefined;
    for (let at = 0; at < bytes.length;) {
      const colon = bytes.indexOf(58, at);
      if (colon < 0 || colon - at > 8) return;
      const id = read(at, colon);
      if (!/^[a-f\d]+$/i.test(id)) return;
      if (bytes[colon + 1] === 84) {
        const comma = bytes.indexOf(44, colon + 2);
        if (comma < 0 || comma - colon > 10) return;
        const size = read(colon + 2, comma);
        if (!/^[a-f\d]+$/i.test(size) || posts.has("$" + id)) return;
        at = comma + 1 + parseInt(size, 16);
        if (at > bytes.length) return;
        posts.set("$" + id, read(comma + 1, at));
      } else {
        const end = bytes.indexOf(10, colon + 1);
        const row = read(colon + 1, end < 0 ? bytes.length : end);
        at = end < 0 ? bytes.length : end + 1;
        if (!row.startsWith("[") || !row.includes('"initialActiveFile"')) continue;
        const props = JSON.parse(row)[3];
        if (props?.initialActiveFile?.type !== "blog" || props.initialActiveFile.id !== slug || !Array.isArray(props.blogPosts)) continue;
        const matches = props.blogPosts.filter((p: { id: string }) => p?.id === slug);
        if (ref || matches.length !== 1 || matches[0].title !== title || typeof matches[0].content !== "string") return;
        ref = matches[0].content;
      }
    }
    const post = ref && posts.get(ref)?.trim();
    if (post && post.length <= 950_000 && post.includes("\n\n") && !/<(?:script|iframe|style)\b/i.test(post)) {
      return post.replace(/(!?\[[^\]\n]*\])\(([^)\s]+)\)/g, (all, label: string, src: string) => {
        if (src.startsWith("#") || /^https?:\/\//i.test(src)) return all;
        const target = absolute(src, url);
        return target ? label + "(" + target + ")" : label.replace(/[!\[\]]/g, "");
      });
    }
  } catch { /* A malformed or unsupported payload remains eligible for retry. */ }
}

function withBody(article: Article, markdown: string): Article {
  if (markdown.length > 950_000) throw new Error("Article exceeds the saved text limit");
  const words = markdown.replace(/!\[[^\]]*\]\([^)]*(?:\s+"(?:\\.|[^"])*")?\)/g, "").split(/\s+/).filter(Boolean).length;
  return { ...article, markdown, words };
}

export function checkedArticle(html: string, url: string): { article: Article; incomplete: boolean; recovered: boolean } {
  const article = extractArticle(html, url);
  const { blocks, gated } = sourceBlocks(html, url);
  if (!article.words && !gated) {
    const post = activeBlogPost(html, url, article.title);
    if (post) return { article: withBody(article, post), recovered: true, incomplete: false };
  }
  const original: string[] = [];
  let fenced = false;
  for (const block of article.markdown.split("\n\n")) {
    if (fenced) original[original.length - 1] += "\n\n" + block;
    else if (block) original.push(block);
    if (/^\s*```/.test(block)) fenced = true;
    if (/\n\s*```\s*$/.test(block) || (block.startsWith("```") && block.endsWith("\n```"))) fenced = false;
  }
  const keys = original.map(key);
  const index = new Map<string, number>();
  keys.forEach((k, i) => { if (!index.has(k)) index.set(k, i); });
  const title = key(article.title || "");
  const body = keys.join("");
  const restored = new Set<string>();
  const prose = (s: string) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/!\[([^\]]*)\]\([^)]*(?:\s+"((?:\\.|[^"])*)")?\)/g, "$1$2").replace(/[^\p{L}\p{N}]/gu, "");
  let visible: string | undefined;
  const output: string[] = [];
  let from = 0, incomplete = gated, recovered = false, probes = 0;
  for (const { md, kind } of blocks) {
    if (kind === "unresolved") { incomplete = true; continue; }
    const k = key(md);
    const i = keys[from] === k ? from : index.get(k);
    if (i !== undefined) {
      while (from <= i) output.push(original[from++]);
      continue;
    }
    if (kind === "text" || k === title || restored.has(k)) continue;
    if (++probes * body.length > 80_000_000) { incomplete = true; break; }
    if (article.markdown.includes(md) || body.includes(k)) continue;
    // Check image URL directly so title/caption differences don't duplicate an image.
    if (k.startsWith("img:") && article.markdown.includes(k.slice(4))) continue;
    // Check code block core directly (language tags or fence length may differ).
    if (md.startsWith("```") && !md.startsWith("```math\n")) {
      const codeCore = k;
      if (codeCore && body.includes(codeCore)) continue;
    }
    if (kind === "prose" || kind === "media") {
      const words = prose(md);
      visible ??= prose(article.markdown);
      if (words && visible.includes(words)) continue;
      const current = original[from];
      if (current && words.length >= 60) {
        const saved = prose(current);
        const start = words.slice(0, 24), end = words.slice(-24);
        if (saved.startsWith(start) && saved.endsWith(end)) {
          let cursor = 0;
          for (const word of words) {
            cursor = saved.indexOf(word, cursor) + 1;
            if (!cursor) break;
          }
          if (!cursor) incomplete = true;
          output.push(original[from++]);
          continue;
        }
      }
    }
    restored.add(k);
    output.push(md);
    recovered = true;
  }
  if (!recovered) return { article, recovered, incomplete: incomplete || !article.words };
  const markdown = output.concat(original.slice(from)).join("\n\n");
  return { article: withBody(article, markdown), recovered, incomplete };
}
