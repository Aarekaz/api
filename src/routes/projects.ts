import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import type { JsonRecord } from "../types/common";
import { nowIso } from "../utils/date";
import { mapJsonField } from "../utils/json";
import { readBody, idParam, badId, notFound } from "../lib/site-http";
import { normalizeProject, normalizeProjectDetail } from "../utils/normalizers";
import { describedFields, projectWriteSchema, PROJECT_GALLERY_MAX } from "../schemas/content";
import { projectDetailResponseSchema, projectsResponseSchema } from "../schemas/responses";
import { listQuerySchema } from "../schemas/common";
import {
  openApiRegistry,
  okCreatedSchema,
  okUpdatedSchema,
  okDeletedSchema,
  openApiJsonRequestBody,
  okResponses,
  createdResponses,
  authSecurity,
  apiTags,
} from "../schemas/openapi";
import {
  parseListQuery,
  createFilterBuilder,
  addSearchFilter,
  addTagsFilter,
  addDateRangeFilter,
  addPublishedFilter,
  buildWhereClause,
  parseSort,
  patchAssignments,
  keptPublished,
  publishedFlag,
} from "../utils/query";

const app = new Hono<{ Bindings: Env }>();

function highlightValue(value: string | null | undefined): string | null {
  return value ? value : null;
}

/** A media field as its column: null (or left out of an INSERT) is NULL, anything else its JSON. */
function mediaJson(value: unknown): string | null {
  return value == null ? null : JSON.stringify(value);
}

const MEDIA_COLUMNS = { cover: "cover_json", gallery: "gallery_json", video: "video_json" } as const;

/**
 * The media fields a write was sent, as columns and values. Only those sent: a
 * write without them never needs the media columns (or the migration that added them).
 */
function mediaAssignments(data: Record<string, unknown>) {
  const columns: string[] = [];
  const values: (string | null)[] = [];
  for (const [field, column] of Object.entries(MEDIA_COLUMNS)) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
    columns.push(column);
    values.push(mediaJson(data[field]));
  }
  return { columns, values };
}

const projectPatchSchema = projectWriteSchema.partial().refine((data) => Object.keys(data).length > 0, {
  message: "At least one field must be provided",
});

// OpenAPI registrations
const TAG = "Projects";
apiTags.push({
  name: TAG,
  description: `The projects on anuragd.me/projects: what each one is, its links and where it is listed.

**Public or private.** A project with \`published: true\` is on the site. A new project is hidden unless \
\`published: true\` is sent, and a PUT without \`published\` keeps what is stored. Agents create projects hidden. Only the owner puts one \
on the site, after a two-step confirm: show the project as it will appear, get a yes, then confirm once more. \`featured\` \
also changes the site (up to three featured projects sit at the top), so leave it to the owner too.

**Reading.** GET /v1/projects and GET /v1/projects/{id} return published projects only; add \`include_unpublished=1\` to \
see hidden ones. The website's token may only call GET /v1/projects, without that flag.

**Order of calls.** 1. Check it isn't already there: GET /v1/projects?include_unpublished=1&search=<title>. 2. POST \
/v1/projects with \`published: false\`. The reply has no id: find it with GET /v1/projects?include_unpublished=1&sort=-created_at.

**Media.** A project may have a \`cover\` picture, a \`gallery\` (up to ${PROJECT_GALLERY_MAX} pictures, in order) and a \
\`video\` with a \`poster\` still. Upload each file to POST /v1/project-media/upload (or presign for a large one), then \
PATCH the project with the \`url\` and \`key\` it returns. Only GET /v1/projects/{id} returns them; the list leaves them out.

**Avoid.** PUT replaces every field but \`published\` and the media (it resets \`featured\`, \
\`sort_order\` and \`listings\`): use PATCH with only the fields you change. Don't write \`highlight\` yourself. DELETE \
removes the project for good.`,
});
// The request body with its field notes (projectSchema is also the base of ProjectResponse, so the notes live here).
const projectBodyDoc = describedFields(projectWriteSchema, {
  cover: "The main picture: { url, key, alt }. url is https (an upload's url); alt says what it shows. null removes it",
  gallery: `More pictures, in the order shown, up to ${PROJECT_GALLERY_MAX}: [{ url, key, alt }]. null or [] empties it`,
  video: "A short film of the project: { url, key, poster }. poster is a still (https) shown before it plays. null removes it",
  title: "The project's name",
  description: "What it is and does, in a sentence or two. Plain, no claims",
  links: "Full URLs. The site shows a GitHub link as the code link and the first other link as the demo",
  tags: "The stack and topics, short: \"typescript\", \"swift\"",
  status: "active, wip, shipped or archived. The site marks wip as in progress and dims archived",
  sort_order: "Position in the list: higher comes first. Defaults to 0",
  published: "true puts the project on anuragd.me. Left out, a new row is hidden and a PUT keeps what is stored. Agents send false or leave it out. Only the owner publishes, after a two-step confirm",
  featured: "Shown at the top of the site's list (the first three). Defaults to false. Only the owner sets it",
  highlight: "One short line under the title, up to 80 characters. Written by the owner; leave it out",
  listings: "Where the project is listed, like an app store or plugin directory: { platform, status, url }. "
    + "platform is a lowercase slug (chatgpt, poke, muse, …), one entry per platform, at most 12. status is available or "
    + "in_review; url (https) is the listing page, or null while in review",
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/projects",
  tags: [TAG],
  summary: "List projects",
  security: authSecurity,
  request: { query: listQuerySchema },
  responses: okResponses(projectsResponseSchema),
});

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/projects/{id}",
  tags: [TAG],
  summary: "Get project",
  description: "One project, with its cover, gallery and video (empty until set).",
  security: authSecurity,
  responses: okResponses(projectDetailResponseSchema),
});

openApiRegistry.registerPath({
  method: "post",
  path: "/v1/projects",
  tags: [TAG],
  summary: "Create project",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(projectBodyDoc) },
  responses: createdResponses(okCreatedSchema),
});

openApiRegistry.registerPath({
  method: "put",
  path: "/v1/projects/{id}",
  tags: [TAG],
  summary: "Update project",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(projectBodyDoc) },
  responses: okResponses(okUpdatedSchema),
});

openApiRegistry.registerPath({
  method: "patch",
  path: "/v1/projects/{id}",
  tags: [TAG],
  summary: "Patch project",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(projectBodyDoc.partial()) },
  responses: okResponses(okUpdatedSchema),
});

openApiRegistry.registerPath({
  method: "delete",
  path: "/v1/projects/{id}",
  tags: [TAG],
  summary: "Delete project",
  security: authSecurity,
  responses: okResponses(okDeletedSchema),
});

/** The whole list's order in one write: each project's new sort_order (the list shows highest first). */
const projectOrderSchema = z.object({
  order: z.array(z.object({
    id: z.number().int().positive(),
    sort_order: z.number().int(),
  })).min(1).max(500).refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length, { message: "Each id once" }),
});

openApiRegistry.registerPath({
  method: "patch",
  path: "/v1/projects/order",
  tags: [TAG],
  summary: "Reorder projects in one write",
  description: "Sets sort_order on every listed project in one transaction: all of them change or none do. "
    + "A missing id is a 404 and nothing changes.",
  security: authSecurity,
  request: { body: openApiJsonRequestBody(projectOrderSchema) },
  responses: okResponses(z.object({ ok: z.literal(true), updated: z.number().int(), updated_at: z.string() })),
});

// Route handlers
app.patch("/order", async (c) => {
  const validation = await readBody(c, projectOrderSchema);
  if (!validation.ok) return validation.response;
  const { order } = validation.data;
  const ids = order.map((row) => row.id);
  const found = await c.env.DB.prepare(`SELECT id FROM projects WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .bind(...ids).all<{ id: number }>();
  const known = new Set((found.results ?? []).map((row) => Number(row.id)));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) return c.json({ error: "Project not found", details: { missing } }, 404);

  const updatedAt = nowIso();
  const update = c.env.DB.prepare("UPDATE projects SET sort_order = ?, updated_at = ? WHERE id = ?");
  // One batch is one transaction: a reorder never lands half done.
  await c.env.DB.batch(order.map((row) => update.bind(row.sort_order, updatedAt, row.id)));
  return c.json({ ok: true, updated: order.length, updated_at: updatedAt });
});

app.get("/", async (c) => {
  const query = c.req.query();
  const { limit, offset, search, sort, tags, start, end } = parseListQuery(query);
  const filters = createFilterBuilder();

  addSearchFilter(filters, search, ["title", "description", "status"]);
  addTagsFilter(filters, tags);
  addDateRangeFilter(filters, "created_at", start, end);
  addPublishedFilter(filters, query);

  const orderBy = parseSort(
    sort,
    { created_at: "created_at", updated_at: "updated_at", title: "title", sort_order: "sort_order" },
    "sort_order DESC, created_at DESC"
  );

  const sql = `SELECT * FROM projects${buildWhereClause(filters)} ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
  const rows = await c.env.DB.prepare(sql)
    .bind(...filters.params, limit, offset)
    .all();
  const results = (rows.results ?? []).map((row) =>
    normalizeProject(row as JsonRecord)
  );
  return c.json(results);
});

app.get("/:id", async (c) => {
  const id = idParam(c);
  if (!id) return badId(c);

  const query = c.req.query();
  const filters = createFilterBuilder();
  filters.clauses.push("id = ?");
  filters.params.push(id);
  addPublishedFilter(filters, query);

  const row = await c.env.DB.prepare(`SELECT * FROM projects${buildWhereClause(filters)}`)
    .bind(...filters.params)
    .all();

  if (!row.results || row.results.length === 0) {
    return notFound(c, "Project");
  }

  return c.json(normalizeProjectDetail(row.results[0] as JsonRecord));
});

app.post("/", async (c) => {
  const validation = await readBody(c, projectWriteSchema);
  if (!validation.ok) {
    return validation.response;
  }

  const media = mediaAssignments(validation.data);
  const createdAt = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO projects (title, description, links_json, tags_json, status, sort_order, published, featured, highlight, listings_json, created_at, updated_at${media.columns.map((column) => `, ${column}`).join("")})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${", ?".repeat(media.columns.length)})`
  )
    .bind(
      validation.data.title,
      validation.data.description ?? null,
      mapJsonField(validation.data.links),
      mapJsonField(validation.data.tags),
      validation.data.status ?? null,
      validation.data.sort_order ?? 0,
      validation.data.published === true ? 1 : 0,
      validation.data.featured === true ? 1 : 0,
      highlightValue(validation.data.highlight),
      mapJsonField(validation.data.listings),
      createdAt,
      createdAt,
      ...media.values
    )
    .run();

  return c.json({ ok: true, created_at: createdAt }, 201);
});

app.put("/:id", async (c) => {
  const id = idParam(c);
  if (!id) return badId(c);

  const validation = await readBody(c, projectWriteSchema);
  if (!validation.ok) {
    return validation.response;
  }

  // Media left out of a PUT stays as stored, like published: an older client's PUT never wipes it.
  const media = mediaAssignments(validation.data);
  const updatedAt = nowIso();
  const result = await c.env.DB.prepare(
    `UPDATE projects
     SET title = ?, description = ?, links_json = ?, tags_json = ?, status = ?, sort_order = ?, published = COALESCE(?, published), featured = ?, highlight = ?, listings_json = ?, updated_at = ?${media.columns.map((column) => `, ${column} = ?`).join("")}
     WHERE id = ?`
  )
    .bind(
      validation.data.title,
      validation.data.description ?? null,
      mapJsonField(validation.data.links),
      mapJsonField(validation.data.tags),
      validation.data.status ?? null,
      validation.data.sort_order ?? 0,
      keptPublished(validation.data.published),
      validation.data.featured === true ? 1 : 0,
      highlightValue(validation.data.highlight),
      mapJsonField(validation.data.listings),
      updatedAt,
      ...media.values,
      id
    )
    .run();

  if (result.meta.changes === 0) {
    return notFound(c, "Project");
  }

  return c.json({ ok: true, updated_at: updatedAt });
});

app.patch("/:id", async (c) => {
  const id = idParam(c);
  if (!id) return badId(c);

  const validation = await readBody(c, projectPatchSchema);
  if (!validation.ok) {
    return validation.response;
  }

  const { sets: updates, params } = patchAssignments(validation.data, {
    title: true,
    description: true,
    links: { column: "links_json", to: mapJsonField },
    tags: { column: "tags_json", to: mapJsonField },
    status: true,
    sort_order: { to: (value) => value ?? 0 },
    published: { to: publishedFlag },
    featured: { to: (value) => value === true ? 1 : 0 },
    highlight: { to: (value) => highlightValue(value) },
    listings: { column: "listings_json", to: mapJsonField },
    cover: { column: MEDIA_COLUMNS.cover, to: mediaJson },
    gallery: { column: MEDIA_COLUMNS.gallery, to: mediaJson },
    video: { column: MEDIA_COLUMNS.video, to: mediaJson },
  });

  const updatedAt = nowIso();
  updates.push("updated_at = ?");
  params.push(updatedAt);

  const sql = `UPDATE projects SET ${updates.join(", ")} WHERE id = ?`;
  params.push(id);

  const result = await c.env.DB.prepare(sql).bind(...params).run();

  if (result.meta.changes === 0) {
    return notFound(c, "Project");
  }

  return c.json({ ok: true, updated_at: updatedAt });
});

app.delete("/:id", async (c) => {
  const id = idParam(c);
  if (!id) return badId(c);

  const result = await c.env.DB.prepare("DELETE FROM projects WHERE id = ?")
    .bind(id)
    .run();

  if (result.meta.changes === 0) {
    return notFound(c, "Project");
  }

  return c.json({ ok: true, id, deleted_at: nowIso() });
});

export default app;
