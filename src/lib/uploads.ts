import type { Context } from "hono";
import type { Env } from "../types/env";
import { fileExtensionForContentType } from "../utils/content-type";
import { privatePhotoUrl } from "../services/photo-privacy";
import { stripped, UnsafeImage } from "../services/public-image";
import { makeThumb } from "../services/photo-thumbs";
import {
  UPLOAD_KINDS,
  imageType,
  refundUploadToken,
  signUploadToken,
  sizeProblem,
  spendUploadToken,
  uploadSecret,
  verifyUploadToken,
  type UploadKind,
} from "../services/upload-token";

/**
 * The three upload handlers photos and blog images share: presign, the
 * presigned PUT and the direct POST. Both routes are the website's, so the
 * replies keep its error shape (`{ "error": "…" }`, ADR 0007). What differs by
 * kind (prefix, types, caps) is in UPLOAD_KINDS.
 */

type Ctx = Context<{ Bindings: Env }>;

const publicUrl = (env: Env, key: string) => {
  const base = env.R2_PUBLIC_BASE_URL?.replace(/\/$/, "");
  return base ? `${base}/${key}` : key;
};

/**
 * Where an upload goes. Photography's photos start private (services/photo-privacy.ts):
 * the private bucket, read through the signed-in route, until one is published.
 */
const target = (env: Env, kind: UploadKind): { bucket: R2Bucket; url: (key: string) => string } =>
  kind === "photo"
    ? { bucket: env.R2_PRIVATE!, url: (key) => privatePhotoUrl(env, key.slice(UPLOAD_KINDS.photo.prefix.length)) }
    : { bucket: env.R2_BUCKET, url: (key) => publicUrl(env, key) };

/**
 * The reply to a stored upload. A photo also gets its thumbnail when the Images
 * binding is there (`thumb_key`, `thumb_url`, in the same bucket as the photo);
 * without it the reply is as it always was.
 */
const stored = async (c: Ctx, kind: UploadKind, key: string, contentType: string) => {
  const where = target(c.env, kind);
  const thumbKey = kind === "photo" ? await makeThumb(c.env, where.bucket, key) : null;
  const thumb = thumbKey ? { thumb_key: thumbKey, thumb_url: where.url(thumbKey) } : {};
  return c.json({ ok: true, key, url: where.url(key), content_type: contentType, ...thumb }, 201);
};

const newKey = (kind: UploadKind, contentType: string) =>
  `${UPLOAD_KINDS[kind].prefix}${crypto.randomUUID()}.${fileExtensionForContentType(contentType)}`;

// Blog files are public immediately, even while the post is a draft.
async function storeUpload(c: Ctx, kind: UploadKind, key: string, contentType: string) {
  const { bucket } = target(c.env, kind);
  const image = kind === "blog" ? stripped(await c.req.raw.arrayBuffer()) : null;
  if (image && image.contentType !== contentType) throw new UnsafeImage();
  await bucket.put(key, image?.data ?? c.req.raw.body!, { httpMetadata: { contentType } });
}

/** POST …/presign (X-Content-Type): a token for one PUT of one file of that type. */
export const presign = (kind: UploadKind) => async (c: Ctx) => {
  const spec = UPLOAD_KINDS[kind];
  const contentType = imageType(c.req.header("x-content-type") || spec.defaultType, spec.types);
  if (!contentType) return c.json({ error: "Unsupported content type" }, 415);
  const key = newKey(kind, contentType);
  const uploadToken = await signUploadToken(kind, key, contentType, uploadSecret(c.env));
  const apiBase = c.env.API_BASE_URL?.replace(/\/$/, "") || "https://api.anuragd.me";
  return c.json({ ok: true, key, uploadToken, uploadUrl: `${apiBase}${spec.route}/upload-presigned`, expiresIn: 300 });
};

/** PUT …/upload-presigned (X-Upload-Token): stores the body under the token's key, once. */
export const presignedPut = (kind: UploadKind) => async (c: Ctx) => {
  const token = c.req.header("x-upload-token");
  if (!token) return c.json({ error: "Missing upload token" }, 401);
  const claim = await verifyUploadToken(token, uploadSecret(c.env), kind);
  if (!claim) return c.json({ error: "Invalid or expired upload token" }, 403);
  const problem = sizeProblem(c.req.header("content-length"), UPLOAD_KINDS[kind].presignedMax);
  if (problem) return c.json({ error: problem.message }, problem.status);
  if (!c.req.raw.body) return c.json({ error: "Missing body" }, 400);
  if (kind === "photo" && !c.env.R2_PRIVATE) return c.json({ error: "Private photo storage isn't set up" }, 503);
  if (!(await spendUploadToken(c.env, claim))) return c.json({ error: "Upload token already used" }, 403);
  try {
    await storeUpload(c, kind, claim.key, claim.contentType);
  } catch (error) {
    // Nothing was stored, so the same token may try again.
    await refundUploadToken(c.env, claim);
    if (error instanceof UnsafeImage) return c.json({ error: error.message }, 415);
    throw error;
  }
  return stored(c, kind, claim.key, claim.contentType);
};

/** POST …/upload (bearer token): the body itself, up to the kind's direct cap. */
export const directUpload = (kind: UploadKind) => async (c: Ctx) => {
  const spec = UPLOAD_KINDS[kind];
  const contentType = imageType(c.req.header("content-type"), spec.types);
  if (!contentType) return c.json({ error: "Unsupported content type" }, 415);
  const problem = sizeProblem(c.req.header("content-length"), spec.directMax);
  if (problem) return c.json({ error: problem.message }, problem.status);
  if (!c.req.raw.body) return c.json({ error: "Missing body" }, 400);
  if (kind === "photo" && !c.env.R2_PRIVATE) return c.json({ error: "Private photo storage isn't set up" }, 503);
  const key = newKey(kind, contentType);
  try {
    await storeUpload(c, kind, key, contentType);
  } catch (error) {
    if (error instanceof UnsafeImage) return c.json({ error: error.message }, 415);
    throw error;
  }
  return stored(c, kind, key, contentType);
};
