// A page's HTML as the reader's Markdown: the article, its title, picture and
// site, without menus, avatars and newsletter furniture. Pure functions, no I/O.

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
  if (!src || src.startsWith("data:")) return null;
  try {
    const url = new URL(decodeEntities(src.trim()), base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\x60]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** Profile pictures and tiny thumbnails: X's avatars, Substack's 40-pixel crops, "X avatar for @…". */
export function isAvatar(src: string, alt = ""): boolean {
  return /\/profile_images\/|[,!\/]w_\d{1,2},h_\d{1,2}[,\/]|\/avatars?\/|gravatar\.com\/avatar|googleusercontent\.com\/a\/|=s\d{2}-c\b|\/i\/logo\//i.test(src)
    || /^(x |twitter )?avatar\b|^avatar for |avatar$|\blogo$|^footer\b/i.test(alt)
    // A template the page never filled in ("$store.lightbox.src", "{{image}}").
    || /\$store\.|\{\{|%7B%7B/i.test(src);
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
  const alt = decodeEntities(attr(tag, "alt") ?? "").replace(/[\[\]]/g, "").trim();
  // An inline equation often has precisely the height of one line of text.
  const formula = /[=∑∫√²^]|(?:^|[^a-z])(?:latex|katex|math|equation|formula)\b/i.test(alt + " " + src);
  const min = formula ? 3 : 40;
  if ((width > 0 && width < min) || (height > 0 && height < min)) return "";
  if (isAvatar(src, alt)) return "";
  return `![${alt}](${src})`;
}

/**
 * A newsletter's furniture, not the writer's words: "Subscribe now", "Thanks for
 * reading X! Subscribe for free…", "Become a paid subscriber…", share buttons,
 * WordPress's "Copy shortlink · Manage subscriptions". Only short lines.
 */
export function isBoilerplate(line: string): boolean {
  const text = line.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^(#{1,6} |- |> )/, "").replace(/[*_]/g, "").trim();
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
  const blocks = lines.map((b) => b.trim()).filter((block) => {
    if (!block) return false;
    if (block.startsWith("```")) return true;
    const image = block.match(/^!\[([^\]]*)\]\((\S+)\)$/);
    if (image) {
      if (isAvatar(image[2], image[1])) return false;
    } else if (isBoilerplate(block) || isSocialLinks(block)) return false;
    // A heading that is only a link to another page is a "related posts" card, not a section.
    const linkHeading = block.match(/^#{1,6} \[[^\]]+\]\(([^)]+)\)$/);
    if (linkHeading && !linkHeading[1].includes("#")) {
      try { if (new URL(linkHeading[1]).pathname.replace(/\/$/, "") !== path) return false; } catch { return false; }
    }
    // Pages that render the story twice (a mobile and a desktop copy) or repeat a card: keep the first.
    if (block.length >= 40) {
      if (seen.has(block)) return false;
      seen.add(block);
    }
    return true;
  });
  // A gallery can end the story. Only drop thumbnail strips following footer controls.
  let end = blocks.length;
  while (end > 0 && /^!\[/.test(blocks[end - 1])) end--;
  const footer = lines[lines.length - (blocks.length - end) - 1];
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
  if (/<table\b/i.test(html)) return null;
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) =>
    [...r[1].matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) => inline(c[2], base).replace(/\|/g, "\\|")));
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (rows.length < 2 || width < 2 || rows.some((r) => r.some((c) => c.length > 600))) return null;
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…", middot: "·", copy: "©",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

function plain(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/** Prefer the writer's TeX. Flattening a fraction or power changes its value. */
export function mathText(raw: string, alt?: string): string {
  const tex = raw.match(/<annotation\b[^>]*encoding=["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>/i)?.[1];
  if (tex || alt) return decodeEntities(tex || alt || "").trim();
  if (/<(?:mfrac|mroot|msqrt|msub|msup|msubsup|munder|mover|munderover|mtable)\b/i.test(raw)) return "";
  return plain(raw.replace(/<annotation\b[\s\S]*?<\/annotation>/gi, ""));
}

/** Text with its emphasis and links kept as Markdown: **bold**, *italic*, [text](url). */
export function inline(html: string, base: string): string {
  const marked = html
    .replace(/<math\b([^>]*)>([\s\S]*?)<\/math>/gi, (_, attrs, raw) => {
      const tex = mathText(raw, attr("<math " + attrs + ">", "alttext"));
      return tex ? "$" + tex.replace(/</g, "&lt;").replace(/>/g, "&gt;") + "$" : "";
    })
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => {
      const text = plain(inner);
      return text ? ` **${text}** ` : "";
    })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => {
      const text = plain(inner);
      return text ? ` *${text}* ` : "";
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, inner) => {
      const text = plain(inner);
      const href = absolute(attr(`<a ${attrs}>`, "href"), base);
      return text && href ? ` [${text.replace(/[\[\]]/g, "")}](${href}) ` : text;
    });
  return plain(marked)
    .replace(/\s+([.,;:!?)])/g, "$1")      // no space before punctuation left by the markers
    .replace(/([(“"])\s+/g, "$1")
    .replace(/\*\*\s*\*\*/g, "");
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

/** The readable part of a page as Markdown: headings, paragraphs, lists, quotes, code. */
export function extractArticle(html: string, url: string): Article {
  const meta = metaTags(html);
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const title = meta.get("og:title") || meta.get("twitter:title") || (titleTag ? plain(titleTag) : "") || null;
  let host: string | null = null;
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { /* keep null */ }
  const site = meta.get("og:site_name") || host;

  let content = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const tag of ["script", "style", "noscript", "svg", "nav", "header", "footer", "aside", "form", "iframe", "button", "figcaption"]) {
    content = content.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, "gi"), "");
  }
  content = content.replace(/<a\b[^>]*\bclass=["'][^"']*\bnav[_-]menu[_-]item\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, "");
  // Distill-style papers use literal TeX, including '<' comparisons. Protect it
  // before stripping HTML. A grid puts math and its captions outside paragraphs.
  content = content.replace(/<div\b[^>]*class=["']math-grid["'][^>]*>((?:<(?!\/?div\b)|[^<]|<div\b[^>]*>(?:(?!<\/?div\b)[\s\S])*<\/div>)*)<\/div>/gi,
    (_, grid: string) => `<p>${grid.replace(/<div\b[^>]*>/gi, " ").replace(/<\/div>/gi, "</p><p>")}</p>`);
  content = content.replace(/<d-math\b([^>]*)>([\s\S]*?)<\/d-math>/gi, (_, attrs: string, tex: string) => {
    const safe = tex.trim().replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return /\bblock\b/i.test(attrs) ? "<mdmath>" + safe + "</mdmath>" : "`" + safe + "`";
  });
  const articles = [...content.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map((m) => m[1]);
  const scope = articles.sort((a, b) => b.length - a.length)[0]
    ?? content.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]
    ?? content.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1]
    ?? content;

  // Data tables become Markdown tables, held aside so the paragraph pass leaves them whole.
  const tables: string[] = [];
  const withTables = scope.replace(/<table\b[^>]*>((?:(?!<table\b)[\s\S])*?)<\/table>/gi, (whole, inner: string) => {
    const md = tableMarkdown(inner, url);
    if (!md) return whole;
    tables.push(md);
    return `<mdtable>${tables.length - 1}</mdtable>`;
  });
  // Numbered lists keep their numbers: each <li> directly in an <ol> carries its place.
  const withNumbers = withTables.replace(/<ol\b([^>]*)>([\s\S]*?)<\/ol>/gi, (_, attrs: string, inner: string) => {
    let n = Number(attr(`<ol ${attrs}>`, "start") ?? "1") - 1;
    if (!Number.isFinite(n)) n = 0;
    return inner.replace(/<li\b/gi, () => `<li data-n="${++n}"`);
  });
  const lines: string[] = [];
  const equation = (tex: string) => "```math\n" + decodeEntities(tex) + "\n```";
  for (const m of withNumbers.matchAll(/<img\b[^>]*>|<(h[1-6]|p|li|blockquote|pre|mdtable|mdmath)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    if (!m[1]) {
      const image = imageMarkdown(m[0], url);
      if (image) lines.push(image);
      continue;
    }
    const tag = m[1].toLowerCase();
    const number = tag === "li" ? attr(`<li ${m[2]}>`, "data-n") : undefined;
    const bullet = number ? `${number}. ` : "- ";
    if (tag === "mdtable") { lines.push(tables[Number(m[3])]); continue; }
    if (tag === "mdmath") { lines.push(equation(m[3])); continue; }
    if (tag === "pre") {
      const code = decodeEntities(m[3].replace(/<[^>]+>/g, "")).trimEnd();
      if (code.trim()) lines.push("```\n" + code + "\n```");
      continue;
    }
    // Insert images only after matching the whole paragraph. A synthetic </p>
    // inside it would end the match early and lose everything after the image.
    const appendText = (part: string) => {
      const text = inline(part, url);
      if (!text) return;
      if (tag[0] === "h") lines.push(`${headingMarks(tag)} ${text}`);
      else if (tag === "li") lines.push(`${bullet}${text}`);
      else if (tag === "blockquote") lines.push(`> ${text}`);
      else lines.push(text);
    };
    let start = 0;
    for (const img of m[3].matchAll(/<img\b[^>]*>|<mdmath>([\s\S]*?)<\/mdmath>/gi)) {
      const md = img[1] === undefined ? imageMarkdown(img[0], url) : equation(img[1]);
      if (!md) continue;
      appendText(m[3].slice(start, img.index));
      lines.push(md);
      start = img.index + img[0].length;
    }
    appendText(m[3].slice(start));
  }
  // Old hand-made pages (paulgraham.com) have no paragraphs at all: the essay is one block of text split
  // by blank lines (<br><br>), so the pass above finds only the menu's images. Read that block instead.
  const proseWords = (ls: string[]) => ls.filter((l) => !l.startsWith("![")).join(" ").split(/\s+/).filter(Boolean).length;
  // Pages built in the browser (Notion, many app-made blogs) have no paragraphs either: every line is a
  // <div>. Read those as their blocks, in order. Both fallbacks run only when the pass above found little.
  if (proseWords(lines) < 150) {
    const withImages = withNumbers.replace(/<img\b[^>]*>/gi, (tag) => {
      const md = imageMarkdown(tag, url);
      return md ? `<p>${md}</p>` : "";
    });
    const fallback = [breakSeparated(scope, url), divBlocks(withImages, url)]
      .filter((f): f is string[] => f !== null)
      .sort((a, b) => proseWords(b) - proseWords(a))[0];
    if (fallback && proseWords(fallback) > proseWords(lines) * 2) lines.splice(0, lines.length, ...fallback);
  }
  for (let i = lines.length - 1; i >= 0; i--) if (!lines[i].startsWith("```") && isBoilerplate(lines[i])) lines.splice(i, 1);
  trimToArticle(lines);
  // Drop a leading heading that only repeats the title.
  if (title && lines[0]?.replace(/^#{1,6} /, "").replace(/\*/g, "") === title) lines.shift();
  // Long reads are long (a 147-minute essay is ~600k characters); documents hold up to 1M.
  const markdown = cleanBlocks(lines, url);
  if (markdown.length > 950_000) throw new Error("Article exceeds the saved text limit");
  const words = markdown.replace(/!\[[^\]]*\]\([^)]+\)/g, "").split(/\s+/).filter(Boolean).length;
  const lead = absolute(meta.get("og:image") || meta.get("twitter:image"), url);
  // A profile picture isn't a cover (X gives the author's face as the page's picture).
  const image = lead && !isAvatar(lead) ? lead : null;
  const iconTag = (html.match(/<link\b[^>]*rel\s*=\s*["'][^"']*(apple-touch-icon|icon)[^"']*["'][^>]*>/gi) ?? [])
    .sort((a, b) => Number(/apple-touch-icon/i.test(b)) - Number(/apple-touch-icon/i.test(a)))[0];
  let icon = iconTag ? absolute(attr(iconTag, "href"), url) : null;
  if (!icon) { try { icon = new URL("/favicon.ico", url).toString(); } catch { icon = null; } }
  const excerpt = meta.get("og:description") || meta.get("description") || lines.find((l) => !l.startsWith("#") && !l.startsWith("![") && l.length > 60)?.replace(/\*\*?|\[|\]\([^)]*\)/g, "").slice(0, 280) || null;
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


/** The page's own heading level as Markdown marks (h2 → "##"), so the reader keeps the outline's hierarchy. */
function headingMarks(tag: string): string {
  const level = Number(tag[1]);
  return "#".repeat(Number.isInteger(level) && level >= 1 && level <= 6 ? level : 2);
}
