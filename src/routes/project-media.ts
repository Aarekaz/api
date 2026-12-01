import { Hono } from "hono";
import type { Env } from "../types/env";
import {
  openApiRegistry,
  openApiResponse,
  okResponses,
  errorResponses,
  errorSchema,
  authSecurity,
  imageUploadSchema,
  photoUploadResponseSchema,
  presignResponseSchema,
  presignHeadersSchema,
  uploadTokenHeadersSchema,
} from "../schemas/openapi";
import { directUpload, presign, presignedPut } from "../lib/uploads";
import { RASTER_IMAGE_TYPES, VIDEO_TYPES } from "../services/upload-token";

const app = new Hono<{ Bindings: Env }>();

// A project's cover, gallery pictures and video: R2 storage only (projects/),
// the same presign / upload-presigned / upload flow as photos (lib/uploads.ts).
// The project row keeps the url and key the upload returns (PATCH /v1/projects/{id}).

/* ── OpenAPI ─────────────────────────────────────────────────────────── */

// These paths share the Projects tag; its guide is pushed by routes/projects.ts.
const TAG = "Projects";
const PUBLIC_AT_ONCE = "Stored in the public bucket: the url works for anyone straight away, "
  + "though nothing links to it until a project names it.";
const TYPES = [...RASTER_IMAGE_TYPES, ...VIDEO_TYPES];

const projectMediaBody = {
  description: "An image (JPEG, PNG, HEIC, WebP, GIF, AVIF) or a video (MP4, QuickTime)",
  content: Object.fromEntries(TYPES.map((type) => [type, { schema: imageUploadSchema }])),
};

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/project-media/presign",
  tags: [TAG],
  summary: "Create a presigned project media upload token",
  description: "X-Content-Type defaults to image/jpeg. The token is valid for 5 minutes and stores one file (up to 95 MB). "
    + PUBLIC_AT_ONCE,
  security: authSecurity,
  request: { headers: presignHeadersSchema },
  responses: {
    ...okResponses(presignResponseSchema),
    415: openApiResponse(errorSchema, "Unsupported content type"),
  },
});

openApiRegistry.registerPath({
  method: "put",
  path: "/v1/project-media/upload-presigned",
  tags: [TAG],
  summary: "Upload project media with a presigned token",
  description: "Authenticated by the X-Upload-Token header instead of the bearer token.",
  request: { headers: uploadTokenHeadersSchema, body: projectMediaBody },
  responses: {
    201: openApiResponse(photoUploadResponseSchema, "Created"),
    400: openApiResponse(errorSchema, "Missing body"),
    401: openApiResponse(errorSchema, "Missing upload token"),
    403: openApiResponse(errorSchema, "Invalid, expired or already used upload token (each token stores one file)"),
    411: openApiResponse(errorSchema, "Length required (no Content-Length)"),
    413: openApiResponse(errorSchema, "File too large"),
  },
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/project-media/upload",
  tags: [TAG],
  summary: "Upload a project picture or video to R2 (up to 95 MB)",
  description: "The raw bytes as the body, with the file's Content-Type. Answers with the url and key to put on the "
    + "project (cover, gallery or video). " + PUBLIC_AT_ONCE,
  security: authSecurity,
  request: { body: projectMediaBody },
  responses: {
    201: openApiResponse(photoUploadResponseSchema, "Created"),
    ...errorResponses,
    411: openApiResponse(errorSchema, "Length required (no Content-Length)"),
    413: openApiResponse(errorSchema, "File too large"),
    415: openApiResponse(errorSchema, "Unsupported content type"),
  },
});

/* ── Routes ──────────────────────────────────────────────────────────── */

app.post("/presign", presign("project"));
app.put("/upload-presigned", presignedPut("project"));
app.post("/upload", directUpload("project"));

export default app;
