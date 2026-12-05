#!/usr/bin/env node
// Brings the EPUBs and PDFs from Apple Books' iCloud folder into /v1/books.
// Each file is hashed (SHA-256), so a book already in the library is skipped
// and a second run uploads nothing new. Files go up in parts through
// POST /v1/books/uploads, PUT .../parts/:n and POST .../complete, then the cover.
//
//   node scripts/import-books.mjs --dry-run                 # what it would do, nothing sent
//   node scripts/import-books.mjs                           # do it
//   node scripts/import-books.mjs "<folder>" --only "Kleon" # another folder, names containing "Kleon"
//
// The folder defaults to ~/Library/Mobile Documents/iCloud~com~apple~iBooks/Documents.
// Books in iCloud that aren't downloaded to this Mac are skipped and listed
// with the `brctl download` command that fetches them.
//
// Apple Books keeps an EPUB as a folder (the unzipped book); it is zipped here
// the same way every time (mimetype first and stored, files sorted, fixed
// dates), so its SHA-256 doesn't change between runs.
//
// The API token is read from ../os/.env.local (API_TOKEN) and never printed.
// API_BASE (default https://api.anuragd.me) and BOOKS_API_TOKEN override them,
// for a local `wrangler dev`.

import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, openSync, readSync, closeSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { api, filesUnder, readToken, sha256File, useToken, zipEpubFolder } from "./books-lib.mjs";
import { join, basename, extname, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import zlib from "node:zlib";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
const dryRun = flag("--dry-run");
const only = option("--only");
const folder = resolve(args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--only")
  ?? join(homedir(), "Library/Mobile Documents/iCloud~com~apple~iBooks/Documents"));

// ---- iCloud: what isn't on this Mac yet

/** A file iCloud has evicted: a .icloud stub, or a "dataless" file with no blocks on disk. */
function notDownloaded(path) {
  if (path.endsWith(".icloud")) return true;
  const s = statSync(path);
  return s.isFile() && s.size > 0 && s.blocks === 0;
}

/** The books in the folder: { path, name, format, kind: "file" | "folder" }, or a placeholder to download. */
function findBooks(dir) {
  const books = [];
  const placeholders = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    let name = entry.name;
    const path = join(dir, name);
    if (name.endsWith(".icloud") && name.startsWith(".")) {
      // ".Book Title.epub.icloud": the real name without the dot and suffix.
      name = name.slice(1, -".icloud".length);
      if (/\.(epub|pdf)$/i.test(name)) placeholders.push(join(dir, name));
      continue;
    }
    const ext = extname(name).toLowerCase();
    if (ext !== ".epub" && ext !== ".pdf") continue;
    if (only && !name.toLowerCase().includes(only.toLowerCase())) continue;
    const format = ext.slice(1);
    if (entry.isDirectory()) {
      const files = filesUnder(path);
      if (files.some((f) => notDownloaded(f) || basename(f).endsWith(".icloud"))) placeholders.push(path);
      else books.push({ path, name, format, kind: "folder" });
    } else if (notDownloaded(path)) {
      placeholders.push(path);
    } else {
      books.push({ path, name, format, kind: "file" });
    }
  }
  books.sort((a, b) => a.name.localeCompare(b.name));
  return { books, placeholders };
}

// ---- Zip: read an EPUB file

/** The entries of a zipped EPUB: name -> () => Buffer. */
function readZip(buffer) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extra = buffer.readUInt16LE(at + 30);
    const comment = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    entries.set(name, () => {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const raw = buffer.subarray(start, start + size);
      return method === 0 ? raw : zlib.inflateRawSync(raw);
    });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

// ---- EPUB metadata (the OPF)

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (text) => text
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&(\w+);/g, (m, n) => ENTITIES[n] ?? m);
const plain = (html) => decode(html.replace(/<[^>]+>/g, " ")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

function dcAll(opf, tag) {
  const re = new RegExp(`<dc:${tag}\\b[^>]*>([\\s\\S]*?)</dc:${tag}>`, "gi");
  return [...opf.matchAll(re)].map((m) => plain(m[1])).filter(Boolean);
}

const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"))?.slice(2).find((v) => v !== undefined);

/** Title, author, language, publisher, date, description and the cover's path, from the OPF. */
function epubMetadata(read) {
  const container = read("META-INF/container.xml")?.toString("utf8");
  const opfPath = container && attr(container.match(/<rootfile\b[^>]*>/i)?.[0] ?? "", "full-path");
  const opf = opfPath && read(opfPath)?.toString("utf8");
  if (!opf) return { metadata: {}, cover: null };
  // "Weatherford, Jack" reads as "Jack Weatherford"; a stray ";" goes.
  const creators = dcAll(opf, "creator").map((name) => name.replace(/[;,\s]+$/, ""))
    .map((name) => name.match(/^([^,\s]+(?: [^,\s]+)?),\s*([^,]+)$/) ? name.replace(/^([^,]+),\s*(.+)$/, "$2 $1") : name);
  const items = [...opf.matchAll(/<item\b[^>]*>/gi)].map((m) => ({
    id: attr(m[0], "id"), href: attr(m[0], "href"), type: attr(m[0], "media-type") ?? "", properties: attr(m[0], "properties") ?? "",
  }));
  const coverId = attr(opf.match(/<meta\b[^>]*name\s*=\s*["']cover["'][^>]*>/i)?.[0] ?? "", "content");
  const coverItem = items.find((i) => /\bcover-image\b/.test(i.properties))
    ?? items.find((i) => coverId && i.id === coverId && i.type.startsWith("image/"))
    ?? items.find((i) => i.type.startsWith("image/") && /cover/i.test(`${i.id} ${i.href}`));
  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const coverPath = coverItem?.href ? normalizePath(opfDir + decodeURIComponent(coverItem.href)) : null;
  return {
    metadata: {
      title: dcAll(opf, "title")[0] ?? null,
      author: creators.length ? creators.join(", ") : null,
      language: dcAll(opf, "language")[0] ?? null,
      publisher: dcAll(opf, "publisher")[0] ?? null,
      published: dcAll(opf, "date")[0] ?? null,
      description: dcAll(opf, "description")[0]?.slice(0, 20_000) ?? null,
    },
    cover: coverPath ? { path: coverPath, type: coverItem.type } : null,
  };
}

function normalizePath(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

// ---- PDF metadata (what is cheap: the Info dictionary near either end, the page count)

function pdfString(raw) {
  if (raw.startsWith("<")) {
    const hex = raw.slice(1, -1).replace(/\s+/g, "");
    const bytes = Buffer.from(hex.length % 2 ? hex + "0" : hex, "hex");
    return bytes[0] === 0xfe && bytes[1] === 0xff ? utf16be(bytes.subarray(2)) : bytes.toString("latin1");
  }
  let out = "";
  const body = raw.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") { out += ch; continue; }
    const next = body[++i];
    const map = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
    if (next in map) out += map[next];
    else if (/[0-7]/.test(next)) {
      let oct = next;
      while (oct.length < 3 && /[0-7]/.test(body[i + 1])) oct += body[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    }
  }
  const bytes = Buffer.from(out, "latin1");
  return bytes[0] === 0xfe && bytes[1] === 0xff ? utf16be(bytes.subarray(2)) : out;
}

function utf16be(bytes) {
  const swapped = Buffer.alloc(bytes.length - (bytes.length % 2));
  for (let i = 0; i + 1 < bytes.length; i += 2) { swapped[i] = bytes[i + 1]; swapped[i + 1] = bytes[i]; }
  return swapped.toString("utf16le");
}

function pdfMetadata(path) {
  const size = statSync(path).size;
  const span = Math.min(size, 4 * 1024 * 1024);
  const fd = openSync(path, "r");
  const head = Buffer.alloc(span);
  const tail = Buffer.alloc(span);
  readSync(fd, head, 0, span, 0);
  readSync(fd, tail, 0, span, Math.max(0, size - span));
  closeSync(fd);
  const text = head.toString("latin1") + tail.toString("latin1");
  const field = (key) => {
    const m = text.match(new RegExp(`/${key}\\s*(\\((?:\\\\.|[^\\\\)])*\\)|<[0-9A-Fa-f\\s]*>)`));
    const value = m ? pdfString(m[1]).replace(/\0/g, "").trim() : "";
    return value || null;
  };
  const counts = [...text.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g)]
    .map((m) => Number(m[1] ?? m[2]));
  const title = field("Title");
  // Word, LaTeX and scanners often leave a file name or nothing useful as the title.
  const usable = title && title.length > 2 && !/\.(docx?|pdf|tex|indd)$/i.test(title) && !/^(untitled|microsoft word)/i.test(title);
  const date = field("CreationDate")?.match(/^D:(\d{4})/)?.[1] ?? null;
  return {
    title: usable ? title : null,
    author: field("Author"),
    published: date,
    page_count: counts.length ? Math.max(...counts) : null,
  };
}

// ---- Covers

const COVER_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".heic": "image/heic" };

/** An image as JPEG through `sips` (for GIF, SVG and the like), or null. */
function toJpeg(input, work) {
  const out = join(work, `cover-${Date.now()}.jpg`);
  try {
    execFileSync("sips", ["-s", "format", "jpeg", "-Z", "1600", input, "--out", out], { stdio: "ignore", timeout: 30_000 });
    return existsSync(out) ? readFileSync(out) : null;
  } catch { return null; }
}

/** The first page of a PDF as a PNG, through Quick Look, or null. */
function pdfCover(path, work) {
  try {
    execFileSync("qlmanage", ["-t", "-s", "1200", "-o", work, path], { stdio: "ignore", timeout: 60_000 });
    const png = join(work, `${basename(path)}.png`);
    return existsSync(png) ? { data: readFileSync(png), type: "image/png" } : null;
  } catch { return null; }
}

// ---- API

function readPart(source, offset, length) {
  if (Buffer.isBuffer(source)) return source.subarray(offset, offset + length);
  const fd = openSync(source, "r");
  const buffer = Buffer.alloc(length);
  readSync(fd, buffer, 0, length, offset);
  closeSync(fd);
  return buffer;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// ---- Main

async function main() {
  if (!existsSync(folder)) throw new Error(`No such folder: ${folder}`);
  if (!dryRun) useToken(readToken());
  const { books, placeholders } = findBooks(folder);
  console.log(`${books.length} books in ${folder}${dryRun ? " (dry run: nothing is sent)" : ""}`);

  const work = mkdtempSync(join(tmpdir(), "import-books-"));
  const summary = { uploaded: [], already: [], failed: [], covers: 0 };
  try {
    for (const [index, book] of books.entries()) {
      const label = `[${index + 1}/${books.length}] ${book.name}`;
      try {
        let source; let size; let sha256; let metadata; let cover = null;
        if (book.format === "epub") {
          // A folder is zipped; a file is read as it is.
          const zipped = book.kind === "folder" ? zipEpubFolder(book.path) : readFileSync(book.path);
          source = zipped; size = zipped.length;
          sha256 = createHash("sha256").update(zipped).digest("hex");
          const entries = book.kind === "folder" ? null : readZip(zipped);
          const read = (name) => {
            if (entries) return entries.get(name)?.() ?? null;
            const file = join(book.path, name);
            return existsSync(file) ? readFileSync(file) : null;
          };
          const found = epubMetadata(read);
          metadata = { ...found.metadata, format: "epub" };
          if (found.cover) {
            const data = read(found.cover.path);
            if (data) {
              const type = COVER_TYPES[extname(found.cover.path).toLowerCase()];
              if (type) cover = { data, type };
              else {
                const tmp = join(work, `raw-${index}${extname(found.cover.path)}`);
                writeFileSync(tmp, data);
                const jpeg = toJpeg(tmp, work);
                if (jpeg) cover = { data: jpeg, type: "image/jpeg" };
              }
            }
          }
        } else {
          source = book.path; size = statSync(book.path).size;
          sha256 = await sha256File(book.path);
          metadata = { ...pdfMetadata(book.path), format: "pdf" };
        }
        metadata.title ||= book.name.replace(/\.(epub|pdf)$/i, "").replace(/[_]+/g, " ").trim();
        const by = metadata.author ? ` by ${metadata.author}` : "";

        if (dryRun) {
          console.log(`${label}\n    would upload "${metadata.title}"${by}, ${book.format}, ${mb(size)}, sha256 ${sha256.slice(0, 12)}…` +
            `${book.format === "epub" ? (cover ? ", with its cover" : ", no cover found") : ", cover from the first page"}`);
          continue;
        }

        const start = await api("/v1/books/uploads", {
          method: "POST",
          json: { filename: `${metadata.title}.${book.format}`.slice(0, 400), size, sha256, content_type: book.format === "epub" ? "application/epub+zip" : "application/pdf" },
        });
        let result;
        if (start.body.duplicate) {
          result = start.body.duplicate;
          summary.already.push(book.name);
          console.log(`${label}\n    already in the library${start.body.restored ? " (it had been deleted; brought back)" : ""}`);
        } else {
          const upload = start.body;
          const done = new Set(upload.uploaded_parts ?? []);
          for (let n = 1; n <= upload.part_count; n++) {
            if (done.has(n)) continue;
            const offset = (n - 1) * upload.part_size;
            const part = readPart(source, offset, Math.min(upload.part_size, size - offset));
            await api(`/v1/books/uploads/${upload.upload_id}/parts/${n}`, {
              method: "PUT", body: part, headers: { "Content-Type": "application/octet-stream" },
            });
            if (upload.part_count > 1) process.stdout.write(`\r    part ${n}/${upload.part_count}`);
          }
          if (upload.part_count > 1) process.stdout.write("\n");
          const completed = await api(`/v1/books/uploads/${upload.upload_id}/complete`, { method: "POST", json: { metadata } });
          result = completed.body;
          summary.uploaded.push(book.name);
          console.log(`${label}\n    uploaded "${result.title}"${by}, ${mb(size)}${result.shelf_item_id ? `, linked to shelf item ${result.shelf_item_id}` : ""}`);
        }

        if (!result.cover_url) {
          if (!cover && book.format === "pdf") cover = pdfCover(book.path, work);
          if (cover) {
            await api(`/v1/books/${result.id}/cover`, { method: "POST", body: cover.data, headers: { "Content-Type": cover.type } });
            summary.covers += 1;
          }
        }
      } catch (error) {
        summary.failed.push(`${book.name}: ${error.message}`);
        console.log(`${label}\n    failed: ${error.message}`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  console.log("\nSummary");
  if (dryRun) console.log(`  would look at ${books.length} books`);
  else {
    console.log(`  uploaded: ${summary.uploaded.length}`);
    console.log(`  already in the library: ${summary.already.length}`);
    console.log(`  covers stored: ${summary.covers}`);
    console.log(`  failed: ${summary.failed.length}`);
    for (const line of summary.failed) console.log(`    ${line}`);
  }
  if (placeholders.length) {
    console.log(`  not downloaded from iCloud (skipped): ${placeholders.length}`);
    for (const path of placeholders) console.log(`    brctl download ${JSON.stringify(path)}`);
    console.log("  Run those, wait for the downloads, then run this again.");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
