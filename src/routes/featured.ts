import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../types/env";
import { fail } from "../lib/http";
import { publicBookPassages } from "../services/public-book-passages";
import { apiTags, authSecurity, okResponses, openApiRegistry } from "../schemas/openapi";

/**
 * GET /v1/featured: everything on anuragd.me, in one list, for the owner's apps.
 * One row per public thing: links, passages, shelf items, photos, projects and
 * posts. Newest featured first (the featured table, 0066); things public before
 * it existed sort by when they were added. The website's token can't read this (it isn't
 * a site read), so it is never a way around the site's fixed fields.
 */
const app = new Hono<{ Bindings: Env }>();

export const FEATURED_KINDS = ["link", "passage", "shelf", "photo", "project", "post"] as const;
export type FeaturedKind = (typeof FEATURED_KINDS)[number];

export interface FeaturedRow {
  kind: FeaturedKind; id: string; type: string | null; title: string | null; subtitle: string | null;
  image_url: string | null; featured_at: string | null; added_at: string | null;
}

// Each part names the same eight columns, so any one of them reads alone (?kind=).
// The list sorts by featured_at, else by when the thing was added; datetime() puts ISO
// stamps, "YYYY-MM-DD HH:MM:SS" and bare dates on one clock before comparing.
const PARTS: Record<FeaturedKind, string> = {
  link: `SELECT 'link' AS kind, d.id AS id, 'link' AS type, d.title AS title, l.site AS subtitle,
      json_extract(d.frontmatter_json, '$.image') AS image_url, f.featured_at AS featured_at, d.created_at AS added_at
    FROM links l JOIN documents d ON d.id = l.document_id
    LEFT JOIN featured f ON f.kind = 'link' AND f.ref = d.id
    WHERE l.published = 1 AND d.deleted_at IS NULL AND d.kind = 'link'`,
  passage: `SELECT * FROM (SELECT 'passage' AS kind, h.id AS id, 'passage' AS type, trim(h.text) AS title, d.title AS subtitle, NULL AS image_url,
      f.featured_at AS featured_at, h.created_at AS added_at
    FROM highlights h JOIN links l ON l.document_id = h.document_id JOIN documents d ON d.id = h.document_id
    LEFT JOIN featured f ON f.kind = 'passage' AND f.ref = h.id
    WHERE h.published = 1 AND h.deleted_at IS NULL AND COALESCE(h.kind, 'highlight') = 'highlight' AND trim(h.text) <> ''
      AND l.published = 1 AND d.deleted_at IS NULL AND d.kind = 'link'
    UNION ALL
    SELECT 'passage', h.id, 'passage', trim(h.text), s.title, NULL,
      (SELECT featured_at FROM featured WHERE kind = 'passage' AND ref = h.id), h.created_at
    ${publicBookPassages})`,
  shelf: `SELECT 'shelf' AS kind, CAST(s.id AS TEXT) AS id, s.type AS type, COALESCE(s.title, s.quote) AS title,
      COALESCE(s.author, s.source) AS subtitle, COALESCE(s.cover_override_url, s.image_url) AS image_url,
      f.featured_at AS featured_at, COALESCE(s.created_at, s.date_added) AS added_at
    FROM shelf_items s LEFT JOIN featured f ON f.kind = 'shelf' AND f.ref = CAST(s.id AS TEXT) WHERE s.published = 1`,
  photo: `SELECT 'photo' AS kind, CAST(p.id AS TEXT) AS id, 'photo' AS type, p.title AS title, p.location AS subtitle,
      COALESCE(p.thumb_url, p.url) AS image_url, f.featured_at AS featured_at, COALESCE(p.shot_at, p.created_at) AS added_at
    FROM photos p LEFT JOIN featured f ON f.kind = 'photo' AND f.ref = CAST(p.id AS TEXT) WHERE p.published = 1`,
  project: `SELECT 'project' AS kind, CAST(p.id AS TEXT) AS id, 'project' AS type, p.title AS title, p.description AS subtitle,
      NULL AS image_url, f.featured_at AS featured_at, p.created_at AS added_at
    FROM projects p LEFT JOIN featured f ON f.kind = 'project' AND f.ref = CAST(p.id AS TEXT) WHERE p.published = 1`,
  post: `SELECT 'post' AS kind, p.slug AS id, 'post' AS type, p.title AS title, p.summary AS subtitle, NULL AS image_url,
      p.published_at AS featured_at, p.published_at AS added_at
    FROM posts p WHERE p.published_at IS NOT NULL`,
};

/** Most UNION terms D1 takes in one compound SELECT (SQLite's own default is 500). */
export const MAX_COMPOUND_TERMS = 3;

/** Joins the parts with UNION ALL, nesting them in groups so no compound has more than D1 takes. */
export function compound(parts: readonly string[]): string {
  if (parts.length <= MAX_COMPOUND_TERMS) return parts.join("\nUNION ALL\n");
  const groups: string[] = [];
  for (let i = 0; i < parts.length; i += MAX_COMPOUND_TERMS) {
    groups.push(`SELECT * FROM (${parts.slice(i, i + MAX_COMPOUND_TERMS).join("\nUNION ALL\n")})`);
  }
  return compound(groups);
}

/** Everything public, or one kind of it, newest featured first. */
export async function listFeatured(env: Env, kinds: readonly FeaturedKind[] = FEATURED_KINDS): Promise<FeaturedRow[]> {
  const sql = compound(kinds.map((kind) => PARTS[kind]));
  const { results } = await env.DB.prepare(
    `SELECT * FROM (${sql}) ORDER BY datetime(COALESCE(featured_at, added_at)) DESC, id DESC`,
  ).all<FeaturedRow>();
  return results ?? [];
}

const KindQuery = z.enum(FEATURED_KINDS);
const TAG = "Featured";
apiTags.push({
  name: TAG,
  description: `What's on anuragd.me, in one list, for the owner's apps: published links and the passages in them, shelf \
items (books, quotes, films, shows…), photos, projects and posts, newest featured first. \`featured_at\` is when it went up \
(null for things that were public before it was kept; those sort by \`added_at\`).

**Read only.** Featuring and taking down happen on each thing (\`published\` on PATCH /v1/links/{id}, /v1/highlights/{id}, \
/v1/shelf/{id}, /v1/photos/{id}, /v1/projects/{id}; \`published_at\` on posts). Only the owner features, after a \
two-step confirm in the app. Agents never do. The website's token gets 403 here.`,
});

app.get("/", async (c) => {
  const raw = c.req.query("kind");
  const kind = raw === undefined ? undefined : KindQuery.safeParse(raw);
  if (kind && !kind.success) return fail(c, 400, `kind must be one of ${FEATURED_KINDS.join(", ")}`);
  const items = await listFeatured(c.env, kind ? [kind.data] : FEATURED_KINDS);
  const counts = Object.fromEntries(FEATURED_KINDS.map((k) => [k, 0])) as Record<FeaturedKind, number>;
  for (const item of items) counts[item.kind] += 1;
  return c.json({ items, counts: kind ? { [kind.data]: items.length } : counts });
});

const featuredItemSchema = openApiRegistry.register("FeaturedItem", z.object({
  kind: KindQuery.openapi({ description: "link, passage, shelf, photo, project or post" }),
  id: z.string().openapi({ description: "Its id in its own resource (a post's slug)" }),
  type: z.string().nullable().openapi({ description: "The shelf item's type (book, quote, movie…); else the kind" }),
  title: z.string().nullable(),
  subtitle: z.string().nullable().openapi({ description: "Site, author, article, place or summary" }),
  image_url: z.string().nullable(),
  featured_at: z.string().nullable().openapi({ description: "When it went on anuragd.me; null for things public before this was kept" }),
  added_at: z.string().nullable(),
}));

openApiRegistry.registerPath({
  method: "get",
  path: "/v1/featured",
  tags: [TAG],
  summary: "Everything on anuragd.me, newest featured first (owner only)",
  description: "One list of what's public: links, passages, shelf items, photos, projects and posts. Read only: "
    + "featuring and unfeaturing happen on each thing (PATCH … published). The website's token gets 403.",
  security: authSecurity,
  request: { query: z.object({ kind: KindQuery.optional().openapi({ description: "Only this kind" }) }) },
  responses: okResponses(z.object({
    items: z.array(featuredItemSchema),
    counts: z.record(z.number().int()).openapi({ description: "How many of each kind" }),
  })),
});

export default app;
