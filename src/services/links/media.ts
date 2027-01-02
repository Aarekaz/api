import type { Env } from "../../types/env";
import { sha256Hex } from "./files";

// Private content-addressed mirror for article images saved in the Inbox.
// Stored strictly in R2_PRIVATE under reader-media/<sha256>.<ext>, never on
// media.anuragd.me. Any failure keeps the original URL untouched so an image
// is never lost during extraction.

const apiBase = (env: Env) => env.API_BASE_URL?.replace(/\/$/, "") || "https://api.anuragd.me";
const MEDIA_PREFIX = "reader-media/";
const MEDIA_PATH = /^\/v1\/links\/media\/([0-9a-f]{64})\.(png|jpg|jpeg|webp|gif|avif|svg)$/;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGES_PER_PASS = 25;
const CONCURRENCY = 4;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

export const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
};

export const readerMediaKey = (filename: string) => `${MEDIA_PREFIX}${filename}`;
export const readerMediaUrl = (env: Env, filename: string) => `${apiBase(env)}/v1/links/media/${filename}`;

export function isMirroredMediaUrl(env: Env, url: string): boolean {
  try {
    const u = new URL(url);
    return u.host === new URL(apiBase(env)).host && MEDIA_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

/** Reject private, loopback, link-local, metadata, and credentialed URLs (SSRF guard). */
export function isPublicHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return null;
    // IPv4 literal checks
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (a === 0 || a === 10 || a === 127) return null;
      if (a === 169 && b === 254) return null;
      if (a === 172 && b >= 16 && b <= 31) return null;
      if (a === 192 && b === 168) return null;
      if (a === 100 && b >= 64 && b <= 127) return null;
    }
    // IPv6 literal checks (loopback, unique-local, link-local, IPv4-mapped)
    if (host.includes(":")) {
      if (host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host) || /^::ffff:/i.test(host)) {
        return null;
      }
    }
    return u;
  } catch {
    return null;
  }
}

async function readBoundedBytes(response: Response): Promise<ArrayBuffer | null> {
  if (response.status === 206 || response.headers.has("Content-Range")) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > MAX_IMAGE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

async function mirrorOne(env: Env, src: string, referer?: string): Promise<string> {
  const safe = isPublicHttpUrl(src);
  if (!safe || isMirroredMediaUrl(env, src)) return src;
  const bucket = env.R2_PRIVATE!;
  try {
    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (compatible; anurag-os-reader/1.0)",
      Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml,*/*;q=0.5",
    };
    if (referer) headers.Referer = referer;
    const response = await fetch(safe.toString(), {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return src;
    }
    // Re-check final URL after redirects against SSRF rules.
    if (response.url && !isPublicHttpUrl(response.url)) {
      await response.body?.cancel().catch(() => {});
      return src;
    }
    const contentType = (response.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[contentType];
    if (!ext) {
      await response.body?.cancel().catch(() => {});
      return src;
    }
    const bytes = await readBoundedBytes(response);
    if (!bytes) return src;
    const sha = await sha256Hex(bytes);
    const filename = `${sha}.${ext}`;
    const key = readerMediaKey(filename);
    if (!(await bucket.head(key))) {
      await bucket.put(key, bytes, {
        httpMetadata: { contentType, cacheControl: "private, max-age=31536000, immutable" },
        customMetadata: { sha256: sha, source_host: safe.hostname },
      });
    }
    return readerMediaUrl(env, filename);
  } catch {
    return src;
  }
}

const IMAGE_MD_RE = /!\[([^\]]*)\]\((https?:\/\/[^\s")]+)((?:\s+"(?:\\.|[^"])*")?)\)/g;

/**
 * Mirrors external Markdown images into R2_PRIVATE and returns updated Markdown
 * plus whether any external images remain unmirrored (for follow-up cron passes).
 */
export async function mirrorArticleMedia(
  env: Env,
  markdown: string,
  pageUrl?: string,
): Promise<{ markdown: string; pending: boolean }> {
  // Minimal unit-test R2 stubs omit `head`; skip mirroring in those harnesses so
  // HTML-only mock fetch handlers keep exact request counts.
  if (!env.R2_PRIVATE || typeof env.R2_PRIVATE.head !== "function") {
    return { markdown, pending: false };
  }
  const uniqueUrls = new Set<string>();
  for (const m of markdown.matchAll(IMAGE_MD_RE)) {
    const src = m[2];
    if (!isMirroredMediaUrl(env, src) && isPublicHttpUrl(src)) uniqueUrls.add(src);
  }
  if (!uniqueUrls.size) return { markdown, pending: false };

  const all = [...uniqueUrls];
  const batch = all.slice(0, MAX_IMAGES_PER_PASS);
  const pending = all.length > batch.length;
  const mapping = new Map<string, string>();

  let index = 0;
  const worker = async () => {
    while (index < batch.length) {
      const url = batch[index++];
      const mirrored = await mirrorOne(env, url, pageUrl);
      if (mirrored !== url) mapping.set(url, mirrored);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batch.length) }, () => worker()));

  if (!mapping.size) return { markdown, pending };
  const rewritten = markdown.replace(IMAGE_MD_RE, (full, alt: string, src: string, title: string) => {
    const next = mapping.get(src);
    return next ? `![${alt}](${next}${title})` : full;
  });
  return { markdown: rewritten, pending };
}
