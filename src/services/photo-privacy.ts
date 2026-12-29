import type { Env } from "../types/env";
import { publicImage, UnsafeImage } from "./public-image";

// Photography's photos. An "Only you" photo is private: its file lives in the
// private bucket (no public address) as `photos/<name>`, and its row points at
// the authenticated route that serves it,
//   https://api.anuragd.me/v1/photos/file/<name>
// which only the signed-in apps can load. Putting it on anuragd.me copies the
// file to the public bucket under the same key and points the row there;
// taking it down removes the public copy and points the row back. The private
// file is the original and is never removed by either.
//
// Photos uploaded before this kept their only copy in the public bucket. The
// first time a hidden one is checked (`applyPhotoVisibility`), its file is
// copied to the private bucket before the public copy is removed.

export const PHOTO_FILE_ROUTE = "/v1/photos/file/";
const PREFIX = "photos/";
const FILE_NAME = /^[0-9A-Za-z-]{20,80}\.(jpg|png|heic|heif|webp|gif|avif)$/;


const apiBase = (env: Env) => (env.API_BASE_URL || "https://api.anuragd.me").replace(/\/$/, "");
const publicBase = (env: Env) => (env.R2_PUBLIC_BASE_URL ?? "").replace(/\/$/, "");

/** Where the signed-in apps read a private photo. */
export const privatePhotoUrl = (env: Env, name: string) => `${apiBase(env)}${PHOTO_FILE_ROUTE}${name}`;
/** Where anyone reads a published photo. */
export const publicPhotoUrl = (env: Env, name: string) => `${publicBase(env)}/${PREFIX}${name}`;

/** The file name a photo URL points at (public or private address), or null for anything else. */
export function photoFileName(env: Env, url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  const base = publicBase(env);
  let name: string | null = null;
  if (base && url.startsWith(`${base}/${PREFIX}`)) name = url.slice(base.length + 1 + PREFIX.length);
  else {
    const at = url.indexOf(PHOTO_FILE_ROUTE);
    if (at >= 0 && (url.startsWith("/") || url.startsWith(apiBase(env)))) name = url.slice(at + PHOTO_FILE_ROUTE.length);
  }
  return name && FILE_NAME.test(name) ? name : null;
}

/** A name the private route may serve. */
export const isPhotoFileName = (name: string) => FILE_NAME.test(name);

type Files = { url: string | null; thumb_url: string | null };

async function place(env: Env, url: string | null, published: boolean) {
  const name = photoFileName(env, url);
  if (!name) return url;
  const vault = env.R2_PRIVATE;
  if (!vault) throw new UnsafeImage();
  const key = `${PREFIX}${name}`;
  // An old public-only upload must be backed up before its bytes are replaced.
  let original = await vault.get(key);
  if (!original) {
    const legacy = await env.R2_BUCKET.get(key);
    if (!legacy) {
      if (!published) return url;
      throw new UnsafeImage();
    }
    await vault.put(key, await legacy.arrayBuffer(), { httpMetadata: legacy.httpMetadata });
    original = await vault.get(key);
    if (!original) throw new UnsafeImage();
  }
  if (!published) return privatePhotoUrl(env, name);
  if ((await env.R2_BUCKET.head(key))?.customMetadata?.sanitized !== "1") {
    const { data, contentType } = await publicImage(env, original);
    await env.R2_BUCKET.put(key, data, {
      customMetadata: { sanitized: "1" }, httpMetadata: { contentType, cacheControl: "public, no-cache" },
    });
  }
  return publicPhotoUrl(env, name);
}

/** Publish only after both the full image and thumbnail have safe copies. */
export async function photoFiles(env: Env, files: Files, published: boolean): Promise<Files> {
  try {
    const url = await place(env, files.url, published);
    const thumb_url = files.thumb_url === files.url ? url : await place(env, files.thumb_url, published);
    return { url, thumb_url };
  } catch (error) {
    await removeUnusedPhotos(env, files);
    throw error;
  }
}

/** Keep shared images while any other public record still refers to them. */
export async function removeUnusedPhotos(env: Env, files: Files) {
  for (const url of new Set([files.url, files.thumb_url])) {
    const name = photoFileName(env, url);
    if (!name || !env.R2_PRIVATE || !(await env.R2_PRIVATE.head(PREFIX + name))) continue;
    const shared = await env.DB.prepare(
      "SELECT 1 FROM photos WHERE published = 1 AND (url = ? OR thumb_url = ?) LIMIT 1"
    ).bind(publicPhotoUrl(env, name), publicPhotoUrl(env, name)).first();
    if (!shared) await env.R2_BUCKET.delete(PREFIX + name);
  }
}

export type PhotoMove = { id: number; title: string | null; published: boolean; from: string | null; to: string | null };

/**
 * Puts one photo's files where its visibility says (private bucket when hidden,
 * public copy too when published) and its row's URLs to match. With `dryRun`,
 * only reports what would change. Answers the change, or null when none.
 */
export async function applyPhotoVisibility(env: Env, id: number, dryRun = false): Promise<PhotoMove | null> {
  const row = await env.DB.prepare("SELECT id, title, url, thumb_url, published FROM photos WHERE id = ?")
    .bind(id).first<{ id: number; title: string | null; url: string | null; thumb_url: string | null; published: number | null }>();
  if (!row) return null;
  const published = row.published !== 0;
  if (dryRun) {
    const name = photoFileName(env, row.url);
    if (!name || !env.R2_PRIVATE) return null;
    const want = published ? publicPhotoUrl(env, name) : privatePhotoUrl(env, name);
    return want === row.url ? null : { id: row.id, title: row.title, published, from: row.url, to: want };
  }
  const { url, thumb_url } = await photoFiles(env, row, published);
  const result = await env.DB.prepare(
    "UPDATE photos SET url = ?, thumb_url = ? WHERE id = ? AND url IS ? AND thumb_url IS ? AND published IS ?",
  ).bind(url, thumb_url, row.id, row.url, row.thumb_url, row.published).run();
  if (!published || !result.meta.changes) await removeUnusedPhotos(env, row);
  if (!result.meta.changes || (url === row.url && thumb_url === row.thumb_url)) return null;
  return { id: row.id, title: row.title, published, from: row.url, to: url };
}
