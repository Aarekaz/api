import { parseDocument } from "htmlparser2";

// Real DOM-tree HTML → CommonMark + GFM + Math serializer built on htmlparser2's
// parseDocument. Zero regex tag matching: nested lists, blockquotes inside <li>,
// lists inside <blockquote>, links inside <em>/<strong>, Shiki line-wrapped <pre>
// blocks, <figure>/<figcaption>, and Distill/MathML equations all serialize cleanly.

interface DomNode {
  type: string;
  name?: string;
  attribs?: Record<string, string>;
  data?: string;
  children?: DomNode[];
  parent?: DomNode | null;
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–",
  hellip: "…", middot: "·", copy: "©", reg: "®", trade: "™", times: "×",
  minus: "−", plusmn: "±", larr: "←", rarr: "→",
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

export function absoluteUrl(src: string | undefined, base: string): string | null {
  if (!src || src.startsWith("data:")) return null;
  try {
    const url = new URL(decodeEntities(src.trim()), base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function isAvatarUrl(src: string, alt = ""): boolean {
  return /\/profile_images\/|[,!\/]w_\d{1,2},h_\d{1,2}[,\/]|\/avatars?\/|gravatar\.com\/avatar|googleusercontent\.com\/a\/|=s\d{2}-c\b|\/i\/logo\//i.test(src)
    || /^(x |twitter )?avatar\b|^avatar for |avatar$|\blogo$|^footer\b/i.test(alt)
    || /\$store\.|\{\{|%7B%7B/i.test(src);
}

/** Generic placeholder alt text publishers emit ("Alt Text", "image", bare filenames). */
export function isGenericAlt(alt: string): boolean {
  const t = alt.trim().toLowerCase();
  if (!t) return true;
  if (/^(?:alt(?: text)?|image|img|photo|picture|figure|graphic|thumbnail|untitled|cover(?: image)?|diagram)$/.test(t)) return true;
  if (/^[\w.-]+\.(?:png|jpe?g|webp|gif|avif|svg)$/.test(t)) return true;
  return false;
}

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "nav", "header", "footer", "form", "iframe", "button", "select", "textarea"]);
const BLOCK_TAGS = new Set([
  "div", "section", "article", "main", "p", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "pre", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  "figure", "figcaption", "hr", "aside", "details", "summary",
  "dl", "dt", "dd", "d-math", "center",
]);
const FURNITURE_RE = /(?:^|[\s_-])(?:ad|ads|advert|advertisement|promo|sponsored|subscribe|newsletter|signup|share|sharedaddy|social|related|recommended|comments?|sidebar|cookie|modal|popup|author-bio|book-callout|post-tags|nav[_-]?menu)(?:[\s_-]|$)/i;
const SPONSOR_ONLY_RE = /^(?:sponsored(?:\s+post|\s+content|\s+by\b.*)?|advertisement|ad)\.?$/i;

function isTag(node: DomNode): boolean { return node.type === "tag" || node.type === "script" || node.type === "style"; }
function isText(node: DomNode): boolean { return node.type === "text"; }
function tagName(node: DomNode): string { return (node.name ?? "").toLowerCase(); }
function attrOf(node: DomNode, name: string): string | undefined { return node.attribs?.[name]; }

function textContent(node: DomNode): string {
  if (isText(node)) return node.data ?? "";
  return (node.children ?? []).map(textContent).join("");
}

function rawInnerHtml(node: DomNode): string {
  if (isText(node)) return node.data ?? "";
  if (!isTag(node)) return "";
  const children = (node.children ?? []).map(rawInnerHtml).join("");
  const name = tagName(node);
  const attrs = Object.entries(node.attribs ?? {})
    .map(([k, v]) => ` ${k}="${v.replace(/"/g, "&quot;")}"`)
    .join("");
  return `<${name}${attrs}>${children}</${name}>`;
}

function hasDescendantTag(node: DomNode, predicate: (n: DomNode) => boolean): boolean {
  for (const child of node.children ?? []) {
    if (isTag(child) && (predicate(child) || hasDescendantTag(child, predicate))) return true;
  }
  return false;
}

function collectDescendants(node: DomNode, predicate: (n: DomNode) => boolean, out: DomNode[] = []): DomNode[] {
  for (const child of node.children ?? []) {
    if (isTag(child)) {
      if (predicate(child)) out.push(child);
      collectDescendants(child, predicate, out);
    }
  }
  return out;
}

function shouldSkipElement(node: DomNode): boolean {
  const name = tagName(node);
  if (SKIP_TAGS.has(name)) return true;
  const attrs = node.attribs ?? {};
  if ("hidden" in attrs || attrs["aria-hidden"] === "true") return true;
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style ?? "")) return true;
  if (name === "a" && /\bnav[_-]menu[_-]item\b/i.test(attrs.class ?? "")) return true;
  if (name === "aside") {
    const sig = `${attrs.class ?? ""} ${attrs.id ?? ""}`;
    if (FURNITURE_RE.test(sig)) return true;
    const text = textContent(node).replace(/\s+/g, " ").trim();
    if (!text || SPONSOR_ONLY_RE.test(text)) return true;
  }
  return false;
}

export function mathTexFromNode(node: DomNode): string {
  const annotations = collectDescendants(node, (n) => tagName(n) === "annotation" && /x-tex/i.test(attrOf(n, "encoding") ?? ""));
  if (annotations.length > 0) return decodeEntities(textContent(annotations[0])).trim();
  const alt = attrOf(node, "alttext");
  if (alt) return decodeEntities(alt).trim();
  if (hasDescendantTag(node, (n) => /^(?:mfrac|mroot|msqrt|msub|msup|msubsup|munder|mover|munderover|mtable)$/.test(tagName(n)))) {
    return "";
  }
  const cloneText = (n: DomNode): string => {
    if (isText(n)) return n.data ?? "";
    if (tagName(n) === "annotation") return "";
    return (n.children ?? []).map(cloneText).join("");
  };
  return decodeEntities(cloneText(node)).replace(/[ \t\r\n]+/g, "").trim();
}

function safeImageUrl(node: DomNode, base: string): { src: string; alt: string } | null {
  const attrs = node.attribs ?? {};
  const srcsetFirst = attrs.srcset?.trim().split(/[\s,]/)[0];
  const src = absoluteUrl(attrs.src, base)
    ?? absoluteUrl(attrs["data-src"], base)
    ?? absoluteUrl(attrs["data-lazy-src"], base)
    ?? absoluteUrl(srcsetFirst, base);
  if (!src) return null;
  const width = Number(attrs.width ?? "0"), height = Number(attrs.height ?? "0");
  const rawAlt = decodeEntities(attrs.alt ?? "").replace(/[\[\]]/g, "").trim();
  const formula = /[=∑∫√²^]|(?:^|[^a-z])(?:latex|katex|math|equation|formula)\b/i.test(`${rawAlt} ${src}`);
  const min = formula ? 3 : 40;
  if ((width > 0 && width < min) || (height > 0 && height < min)) return null;
  if (isAvatarUrl(src, rawAlt)) return null;
  const alt = isGenericAlt(rawAlt) ? "" : rawAlt;
  return { src, alt };
}

function formatImageMarkdown(src: string, alt: string, caption?: string): string {
  const cleanCaption = (caption ?? "").replace(/\s+/g, " ").trim();
  if (!cleanCaption || cleanCaption.toLowerCase() === alt.toLowerCase() || isGenericAlt(cleanCaption)) {
    return `![${alt}](${src})`;
  }
  const escaped = cleanCaption.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `![${alt}](${src} "${escaped}")`;
}

function normalizeInlineSpaces(text: string): string {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\r\n]+/g, " ")
    // Strip space before closing punctuation left by inline tags, never after straight quotes!
    .replace(/\s+([.,;:!?)])/g, "$1")
    // Only strip space after true opening brackets and curly opening quotes.
    .replace(/([(“‘])\s+/g, "$1")
    .trim();
}

function wrapInline(mark: string, inner: string): string {
  const lead = inner.match(/^\s*/)?.[0] ?? "";
  const trail = inner.match(/\s*$/)?.[0] ?? "";
  const core = inner.trim();
  if (!core) return inner;
  return `${lead}${mark}${core}${mark}${trail}`;
}

function inlineCodeMarkdown(raw: string): string {
  const code = raw.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (!code) return "";
  const runs = [...code.matchAll(/`+/g)].map((m) => m[0].length);
  const fence = "`".repeat(Math.max(1, ...runs.map((n) => n + 1)));
  const needsPad = code.startsWith("`") || code.endsWith("`");
  return needsPad ? `${fence} ${code} ${fence}` : `${fence}${code}${fence}`;
}

function escapeLinkDestination(href: string): string {
  return href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function renderInline(nodes: DomNode[], base: string): string {
  let out = "";
  for (const node of nodes) {
    if (isText(node)) {
      out += decodeEntities(node.data ?? "").replace(/\s+/g, " ");
      continue;
    }
    if (!isTag(node)) continue;
    const name = tagName(node);
    if (shouldSkipElement(node) || name === "img") continue;
    if (name === "br") { out += " "; continue; }
    if (name === "code") {
      const code = inlineCodeMarkdown(decodeEntities(textContent(node)));
      if (code) out += code;
      continue;
    }
    if (name === "d-math") {
      const tex = decodeEntities(textContent(node)).trim();
      if (tex) out += `\`${tex}\``;
      continue;
    }
    if (name === "math") {
      const tex = mathTexFromNode(node);
      if (tex) out += `$${tex.replace(/</g, "&lt;").replace(/>/g, "&gt;")}$`;
      continue;
    }
    if (name === "strong" || name === "b") {
      const inner = renderInline(node.children ?? [], base);
      out += wrapInline("**", inner);
      continue;
    }
    if (name === "em" || name === "i") {
      const inner = renderInline(node.children ?? [], base);
      // Avoid single-punctuation italic markers (e.g. "*.*") breaking CommonMark spans.
      const core = inner.trim();
      if (!core) continue;
      out += /^\p{P}+$/u.test(core) ? inner : wrapInline("*", inner);
      continue;
    }
    if (name === "del" || name === "s") {
      const inner = renderInline(node.children ?? [], base);
      out += wrapInline("~~", inner);
      continue;
    }
    if (name === "a") {
      const href = absoluteUrl(attrOf(node, "href"), base);
      const inner = renderInline(node.children ?? [], base);
      const lead = inner.match(/^\s*/)?.[0] ?? "";
      const trail = inner.match(/\s*$/)?.[0] ?? "";
      const core = inner.trim();
      if (!core) continue;
      if (!href) { out += inner; continue; }
      const safeLabel = core.replace(/[\[\]]/g, "");
      out += safeLabel ? `${lead}[${safeLabel}](${escapeLinkDestination(href)})${trail}` : inner;
      continue;
    }
    out += renderInline(node.children ?? [], base);
  }
  return out;
}

/** Public DOM-based inline HTML → Markdown helper (fixes quote-space & preserves nested links + <code>). */
export function domInlineToMarkdown(html: string, base: string): string {
  const doc = parseDocument(html, { decodeEntities: false }) as unknown as DomNode;
  return normalizeInlineSpaces(renderInline(doc.children ?? [], base));
}

function extractPreCode(node: DomNode): { code: string; language: string } {
  const codeEl = collectDescendants(node, (n) => tagName(n) === "code")[0];
  const cls = `${attrOf(node, "class") ?? ""} ${codeEl ? attrOf(codeEl, "class") ?? "" : ""}`;
  const lang = (
    attrOf(node, "data-language")
    ?? (codeEl ? attrOf(codeEl, "data-language") : undefined)
    ?? cls.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)(?:\s|$)/i)?.[1]
    ?? ""
  ).trim().toLowerCase();

  // Walk descendants preserving line breaks introduced by Shiki/Prism/GitHub line wrappers.
  const lineWrappers = new Set(["div", "p", "tr", "li"]);
  const isLineSpan = (n: DomNode) => tagName(n) === "span" && /\b(?:line|code-line|token-line|hljs-ln-line|ec-line)\b/i.test(attrOf(n, "class") ?? "");

  const parts: string[] = [];
  const pushNewline = () => {
    const last = parts.at(-1);
    if (last !== undefined && !last.endsWith("\n")) parts.push("\n");
  };
  const walk = (n: DomNode) => {
    if (isText(n)) {
      parts.push(decodeEntities(n.data ?? ""));
      return;
    }
    if (!isTag(n)) return;
    const name = tagName(n);
    if (name === "br") { parts.push("\n"); return; }
    if (name === "button" || name === "svg") return;
    const wrapsLine = lineWrappers.has(name) || isLineSpan(n);
    if (wrapsLine && parts.length > 0) pushNewline();
    for (const child of n.children ?? []) walk(child);
    if (wrapsLine) pushNewline();
  };
  walk(codeEl ?? node);
  const code = parts.join("").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return { code, language: lang };
}

function formatCodeFence(code: string, language = ""): string {
  const runs = [...code.matchAll(/`+/g)].map((m) => m[0].length);
  const fence = "`".repeat(Math.max(3, ...runs.map((n) => n + 1)));
  return `${fence}${language}\n${code}\n${fence}`;
}

export function tableMarkdownFromDom(node: DomNode, base: string): string | null {
  if (hasDescendantTag(node, (n) => tagName(n) === "table")) return null;
  const trs = collectDescendants(node, (n) => tagName(n) === "tr");
  const rows = trs.map((tr) =>
    (tr.children ?? [])
      .filter((c) => isTag(c) && (tagName(c) === "td" || tagName(c) === "th"))
      .map((cell) => normalizeInlineSpaces(renderInline(cell.children ?? [], base)).replace(/\|/g, "\\|")),
  );
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (rows.length < 2 || width < 2 || rows.some((r) => r.some((c) => c.length > 600))) return null;
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

function prefixLines(blocks: string[], prefix: string, emptyPrefix: string): string {
  return blocks
    .join("\n\n")
    .split("\n")
    .map((line) => (line.length === 0 ? emptyPrefix : `${prefix}${line}`))
    .join("\n");
}

function containsComplexBlock(node: DomNode): boolean {
  return hasDescendantTag(node, (n) => {
    const t = tagName(n);
    return t === "blockquote" || t === "pre" || t === "table" || t === "ul" || t === "ol" || t === "dl" || t === "details" || /^h[1-6]$/.test(t);
  });
}

function serializeMathGrid(node: DomNode, base: string): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    const text = run.join(" ").replace(/\s+/g, " ").trim();
    if (text) out.push(text);
    run = [];
  };
  for (const child of node.children ?? []) {
    if (isTag(child) && tagName(child) === "div") {
      const text = normalizeInlineSpaces(renderInline(child.children ?? [], base));
      if (text) { run.push(text); flush(); }
    } else if (isTag(child) && tagName(child) === "d-math") {
      const tex = decodeEntities(textContent(child)).trim();
      if (tex) run.push(`\`${tex}\``);
    } else if (isText(child)) {
      const t = decodeEntities(child.data ?? "").trim();
      if (t) run.push(t);
    }
  }
  flush();
  return out;
}

function serializeInlineRunWithImages(nodes: DomNode[], base: string): string[] {
  const blocks: string[] = [];
  let buf: DomNode[] = [];
  let pendingBr = false;
  const flush = () => {
    if (!buf.length) return;
    const text = normalizeInlineSpaces(renderInline(buf, base));
    if (text) blocks.push(text);
    buf = [];
  };
  const visit = (n: DomNode) => {
    if (isText(n)) {
      if ((n.data ?? "").trim().length > 0) pendingBr = false;
      buf.push(n);
      return;
    }
    if (!isTag(n) || shouldSkipElement(n)) return;
    const name = tagName(n);
    if (name === "br") {
      if (pendingBr) {
        flush();
        pendingBr = false;
      } else {
        pendingBr = true;
        buf.push(n);
      }
      return;
    }
    pendingBr = false;
    if (name === "img") {
      const img = safeImageUrl(n, base);
      if (img) {
        flush();
        blocks.push(formatImageMarkdown(img.src, img.alt));
      }
      return;
    }
    if (name === "d-math" && "block" in (n.attribs ?? {})) {
      const tex = decodeEntities(textContent(n)).trim();
      if (tex) {
        flush();
        blocks.push(`\`\`\`math\n${tex}\n\`\`\``);
      }
      return;
    }
    if (name === "math" && (attrOf(n, "display") === "block")) {
      const tex = mathTexFromNode(n);
      if (tex) {
        flush();
        blocks.push(`\`\`\`math\n${tex}\n\`\`\``);
      }
      return;
    }
    if (name === "a" && (n.children ?? []).some((c) => isTag(c) && (tagName(c) === "img" || hasDescendantTag(c, (d) => tagName(d) === "img")))) {
      const hasText = textContent(n).trim().length > 0;
      if (!hasText) {
        for (const c of n.children ?? []) visit(c);
        return;
      }
    }
    if (name === "span" || name === "a" || name === "p" || name === "font") {
      const breaksInside = hasDescendantTag(n, (d) =>
        tagName(d) === "img"
        || tagName(d) === "br"
        || (tagName(d) === "d-math" && "block" in (d.attribs ?? {})),
      );
      if (breaksInside) {
        for (const c of n.children ?? []) visit(c);
        return;
      }
    }
    buf.push(n);
  };
  for (const n of nodes) visit(n);
  flush();
  return blocks;
}

function serializeList(listEl: DomNode, base: string, ordered: boolean): string[] {
  const startAttr = Number(attrOf(listEl, "start") ?? "1");
  let num = Number.isFinite(startAttr) ? startAttr : 1;
  const items: string[] = [];

  for (const child of listEl.children ?? []) {
    if (!isTag(child) || tagName(child) !== "li") continue;
    const marker = ordered ? `${num++}. ` : "- ";
    const indent = " ".repeat(marker.length);
    const bodyBlocks = serializeChildren(child.children ?? [], base);
    if (!bodyBlocks.length) continue;

    // First block gets the marker; continuation blocks/lines indent to align with the text column.
    const firstLines = bodyBlocks[0].split("\n");
    const rendered: string[] = [`${marker}${firstLines[0]}`];
    for (const line of firstLines.slice(1)) {
      rendered.push(line.length === 0 ? "" : `${indent}${line}`);
    }
    for (const extra of bodyBlocks.slice(1)) {
      rendered.push("");
      for (const line of extra.split("\n")) {
        rendered.push(line.length === 0 ? "" : `${indent}${line}`);
      }
    }
    items.push(rendered.join("\n"));
  }
  return items;
}

function serializeFigure(figEl: DomNode, base: string): string[] {
  const imgs = collectDescendants(figEl, (n) => tagName(n) === "img");
  const validImgs = imgs.map((img) => safeImageUrl(img, base)).filter((x): x is { src: string; alt: string } => x !== null);
  const figcaps = collectDescendants(figEl, (n) => tagName(n) === "figcaption");

  if (!containsComplexBlock(figEl) && validImgs.length === 1) {
    const caption = figcaps.map((fc) => normalizeInlineSpaces(textContent(fc))).filter(Boolean).join(" ");
    return [formatImageMarkdown(validImgs[0].src, validImgs[0].alt, caption)];
  }
  // Complex figures (e.g. OpenAI transcript excerpts with <figcaption> + <blockquote>) keep ALL children in order.
  return serializeChildren(figEl.children ?? [], base);
}

function serializeBlock(node: DomNode, base: string): string[] {
  if (!isTag(node) || shouldSkipElement(node)) return [];
  const name = tagName(node);

  if (name === "hr") return ["---"];
  if (name === "img") {
    const img = safeImageUrl(node, base);
    return img ? [formatImageMarkdown(img.src, img.alt)] : [];
  }
  if (name === "d-math") {
    const tex = decodeEntities(textContent(node)).trim();
    if (!tex) return [];
    return "block" in (node.attribs ?? {}) ? [`\`\`\`math\n${tex}\n\`\`\``] : [`\`${tex}\``];
  }
  if (name === "math") {
    const tex = mathTexFromNode(node);
    if (!tex) return [];
    return attrOf(node, "display") === "block" ? [`\`\`\`math\n${tex}\n\`\`\``] : [`$${tex}$`];
  }
  if (name === "pre") {
    const { code, language } = extractPreCode(node);
    return code.trim() ? [formatCodeFence(code, language)] : [];
  }
  if (name === "table") {
    const md = tableMarkdownFromDom(node, base);
    if (md) return [md];
    // Layout table (e.g. paulgraham.com): if one cell carries the essay while
    // sibling cells are tiny icon/menu rails, skip the rail cells.
    const cells = collectDescendants(node, (n) => tagName(n) === "td");
    const sizes = cells.map((c) => textContent(c).replace(/\s+/g, " ").trim().length);
    const maxLen = Math.max(0, ...sizes);
    const dominantIdx = sizes.indexOf(maxLen);
    if (cells.length >= 2 && maxLen >= 1000 && sizes.every((len, i) => i === dominantIdx || len * 10 <= maxLen)) {
      return serializeChildren(cells[dominantIdx].children ?? [], base);
    }
    return serializeChildren(node.children ?? [], base);
  }
  if (name === "figure") return serializeFigure(node, base);
  if (name === "figcaption") {
    const text = normalizeInlineSpaces(renderInline(node.children ?? [], base));
    return text ? [text] : [];
  }
  if (name === "div" && /\bmath-grid\b/i.test(attrOf(node, "class") ?? "")) {
    return serializeMathGrid(node, base);
  }
  if (/^h[1-6]$/.test(name)) {
    const level = Math.min(6, Math.max(1, Number(name[1])));
    const text = normalizeInlineSpaces(renderInline(node.children ?? [], base));
    return text ? [`${"#".repeat(level)} ${text}`] : [];
  }
  if (name === "blockquote" || name === "aside") {
    const inner = serializeChildren(node.children ?? [], base);
    if (!inner.length) return [];
    return [prefixLines(inner, "> ", ">")];
  }
  if (name === "ul") return serializeList(node, base, false);
  if (name === "ol") return serializeList(node, base, true);
  if (name === "summary" || name === "dt") {
    const text = normalizeInlineSpaces(renderInline(node.children ?? [], base));
    return text ? [`**${text}**`] : [];
  }
  if (name === "p") {
    return serializeInlineRunWithImages(node.children ?? [], base);
  }
  // A lone <code> element inside a block container is a standalone code block.
  const meaningfulChildren = (node.children ?? []).filter((c) => isTag(c) || (isText(c) && (c.data ?? "").trim().length > 0));
  if (meaningfulChildren.length === 1 && isTag(meaningfulChildren[0]) && tagName(meaningfulChildren[0]) === "code") {
    const { code, language } = extractPreCode(meaningfulChildren[0]);
    return code.trim() ? [formatCodeFence(code, language)] : [];
  }
  // Container elements (div, section, article, main, details, dl, dd, center, etc.)
  return serializeChildren(node.children ?? [], base);
}

function serializeChildren(children: DomNode[], base: string): string[] {
  const blocks: string[] = [];
  let inlineBuf: DomNode[] = [];
  const flushInline = () => {
    if (!inlineBuf.length) return;
    blocks.push(...serializeInlineRunWithImages(inlineBuf, base));
    inlineBuf = [];
  };
  for (const child of children) {
    if (isTag(child) && shouldSkipElement(child)) continue;
    if (isTag(child) && (BLOCK_TAGS.has(tagName(child)) || hasDescendantTag(child, (d) => BLOCK_TAGS.has(tagName(d))))) {
      flushInline();
      blocks.push(...serializeBlock(child, base));
    } else if (isTag(child) && tagName(child) === "img") {
      flushInline();
      blocks.push(...serializeBlock(child, base));
    } else {
      inlineBuf.push(child);
    }
  }
  flushInline();
  return blocks;
}

/** Converts an HTML fragment into ordered CommonMark + GFM + Math blocks. */
export function htmlToMarkdownBlocks(html: string, base: string): string[] {
  const doc = parseDocument(html, { decodeEntities: false }) as unknown as DomNode;
  return serializeChildren(doc.children ?? [], base);
}

/** Unused helper exported for tests verifying raw HTML safety. */
export function _rawInnerHtmlForTest(html: string): string {
  const doc = parseDocument(html, { decodeEntities: false }) as unknown as DomNode;
  return (doc.children ?? []).map(rawInnerHtml).join("");
}
