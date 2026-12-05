// Shared by import-books.mjs and import-apple-books-annotations.mjs: the API
// token and calls, and the one way an EPUB folder becomes the bytes (and so
// the SHA-256) the library knows it by.

import { readFileSync, existsSync, readdirSync, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const base = (process.env.API_BASE ?? "https://api.anuragd.me").replace(/\/$/, "");

// ---- Token (never printed)

export function readToken() {
  if (process.env.BOOKS_API_TOKEN) return process.env.BOOKS_API_TOKEN;
  const here = dirname(fileURLToPath(import.meta.url));
  const file = resolve(here, "../../os/.env.local");
  if (!existsSync(file)) throw new Error(`No token: ${file} is missing`);
  const line = readFileSync(file, "utf8").split("\n").find((l) => /^\s*API_TOKEN\s*=/.test(l));
  const value = line?.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "");
  if (!value) throw new Error(`No API_TOKEN in ${file}`);
  return value;
}

export function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

// ---- Zip: an EPUB folder as one zip, the same bytes every run

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (1 << 5) | 1; // 1980-01-01

/** An EPUB folder as one zip, byte for byte the same each run. */
export function zipEpubFolder(dir) {
  const all = filesUnder(dir).map((f) => relative(dir, f).split("\\").join("/"))
    .filter((name) => !name.split("/").some((part) => part.startsWith(".")))
    // Apple Books' own bookkeeping, not part of the book.
    .filter((name) => !/^iTunesMetadata.*\.plist$/.test(name));
  const names = ["mimetype", ...all.filter((n) => n !== "mimetype").sort()];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const data = name === "mimetype" ? Buffer.from("application/epub+zip") : readFileSync(join(dir, name));
    const stored = name === "mimetype";
    const body = stored ? data : zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data);
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10); central.writeUInt16LE(DOS_TIME, 12); central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

let token;
export const useToken = (value) => { token = value; };

export async function api(path, init = {}, attempt = 1) {
  try {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.json ? { "Content-Type": "application/json" } : {}), ...init.headers },
      body: init.json ? JSON.stringify(init.json) : init.body,
    });
    const text = await res.text();
    const body = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
    if (res.status >= 500 && attempt < 4) throw new Error(`HTTP ${res.status}`);
    if (!res.ok) throw Object.assign(new Error(body?.error?.message ?? `HTTP ${res.status}`), { status: res.status, final: true });
    return { status: res.status, body };
  } catch (error) {
    if (error.final || attempt >= 4) throw error;
    await new Promise((r) => setTimeout(r, 1000 * attempt));
    return api(path, init, attempt + 1);
  }
}

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** The SHA-256 the library knows a book file by: an EPUB folder zipped as above, any other file as it is. */
export async function bookSha256(path, isFolder) {
  return isFolder ? createHash("sha256").update(zipEpubFolder(path)).digest("hex") : sha256File(path);
}
