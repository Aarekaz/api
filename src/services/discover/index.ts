import { readFeatures } from "./features";
import { meaning } from "./semantic";
import { privateTerms } from "../writing-signal";
import type { Env } from "../../types/env";
import { recommend, type History, type Impression, type Pick } from "./model";
import { editions, keyOf, publisherOf, siteOf } from "./sources";

// The history query uses counts only. Separate private text signals stay in the Worker.
const marks = `WITH marks AS (
  SELECT document_id, count(*) AS n, max(length(trim(coalesce(note,''))) > 0) AS noted
  FROM highlights WHERE deleted_at IS NULL AND coalesce(kind,'highlight') != 'bookmark'
  GROUP BY document_id
)`;

type Link = History & { url: string };
export async function discover(env: Env, exclude: string[], now = Date.now(), limit = 4, compare = false) {
  const { DB, R2_PRIVATE } = env;
  const data = readFeatures(env);
  const words = privateTerms(DB, now).catch(() => ({}));
  const checks = editions(R2_PRIVATE).catch(() => null);
  const [items, links, books, events, owned, recent] = await DB.batch([
    DB.prepare(`SELECT id,url,title,site,topic,excerpt,minutes,published_at,author,image_url,seen FROM (
      SELECT i.*, row_number() OVER (PARTITION BY site ORDER BY imported_at DESC, published_at DESC, id) AS n,
        EXISTS (SELECT 1 FROM discover_feedback f WHERE f.item_id=i.id) AS seen
      FROM discover_items i
    ) WHERE n <= 24 OR id IN (SELECT item_id FROM discover_feedback ORDER BY created_at DESC LIMIT 500)
    ORDER BY published_at DESC, id`),
    DB.prepare(`${marks}, recent_links AS (
      SELECT d.id, l.url, d.title, d.source GLOB 'trail:*' AS provisional, substr(l.excerpt,1,480) AS excerpt, coalesce(r.progress,0) AS progress,
        l.read_at IS NOT NULL AS finished, coalesce(m.n,0) AS marks,
        max(coalesce(m.noted,0),length(trim(coalesce(r.note,''))) > 0) AS noted,
        coalesce(r.progress_updated_at,l.read_at,d.updated_at) AS touched
      FROM links l JOIN documents d ON d.id=l.document_id
      LEFT JOIN link_reading r ON r.document_id=d.id LEFT JOIN marks m ON m.document_id=d.id
      WHERE d.deleted_at IS NULL AND d.visibility != 'locked' ORDER BY touched DESC LIMIT 300
    ) SELECT recent_links.*, (SELECT total(seconds)>=60 FROM reading_reports WHERE document_id=recent_links.id)
      AS readMinute FROM recent_links`),
    DB.prepare(`${marks}
      SELECT '' AS site, b.title, NULL AS excerpt, b.progress, b.status='finished' AS finished,
        coalesce(m.n,0) AS marks, coalesce(m.noted,0) AS noted, coalesce(b.position_at,b.updated_at) AS touched
      FROM books b LEFT JOIN marks m ON m.document_id='book:' || b.id
      WHERE b.deleted_at IS NULL ORDER BY touched DESC LIMIT 100`),
    DB.prepare(`SELECT item_id,action,dwell_ms,depth,opened,created_at FROM discover_feedback
      ORDER BY created_at DESC,rowid DESC LIMIT 500`),
    DB.prepare("SELECT url FROM links"),
    // A new visit to Discover can resume one recently opened story. Exclude
    // paging requests, completed stories and explicit negative feedback.
    DB.prepare(
      `SELECT i.id,i.url,i.title,i.site,i.topic,i.excerpt,i.minutes,i.published_at,i.author,i.image_url,
        d.id AS document_id,coalesce(r.progress,0) AS progress,l.reading_minutes
      FROM documents d JOIN links l ON l.document_id=d.id JOIN discover_items i ON i.id=substr(d.source,7)
      LEFT JOIN link_reading r ON r.document_id=d.id
      WHERE ? AND d.source GLOB 'trail:*' AND d.deleted_at IS NULL AND d.visibility='private' AND l.read_at IS NULL
        AND coalesce(r.progress_updated_at,d.updated_at)>=?
        AND (SELECT action FROM discover_feedback f WHERE f.item_id=i.id AND f.action IN ('less','more') ORDER BY created_at DESC,rowid DESC LIMIT 1) IS NOT 'less'
      ORDER BY coalesce(r.progress_updated_at,d.updated_at) DESC,d.id DESC LIMIT 1`,
    ).bind(Number(!exclude.length), new Date(now - 7 * 86400000).toISOString()),
  ]);
  const saved = new Set((owned.results as { url: string }[]).map((row) => keyOf(row.url)));
  const status = (await checks) ?? {};
  const minutes = (item: Pick) => status[item.id]?.minutes ?? item.minutes;
  const skip = new Set(exclude);
  const pool = (items.results as (Pick & { seen: number })[]).map(({ seen, ...item }) => {
    if (seen || saved.has(keyOf(item.url)) || (status[item.id]?.readable === false && status[item.id].retryAt > now))
      skip.add(item.id);
    return { ...item, minutes: minutes(item) };
  });
  const byUrl = new Map(pool.map((p) => [keyOf(p.url), p.id]));
  const history: History[] = (links.results as Link[]).map((link) => ({
    ...link,
    itemId: byUrl.get(keyOf(link.url)),
    site: keyOf(link.url) ? siteOf(link.url) : "",
  }));
  history.push(...(books.results as History[]));
  const resume = recent.results[0] as (Pick & { document_id: string; progress: number; reading_minutes: number | null }) | undefined;
  if (resume) for (const item of pool) if (item.site === resume.site) skip.add(item.id);
  // Prefer verified stories as a group. During warm-up or at the tail of
  // the catalog allow unexplored candidates instead of an empty screen.
  const eligible = pool.filter((item) => !skip.has(item.id));
  const verified = eligible.filter(({ id }) => status[id]?.readable && status[id].retryAt > now);
  if (verified.length >= limit - Number(!!resume)) {
    const checked = new Set(verified.map((item) => item.id));
    for (const item of eligible) if (!checked.has(item.id)) skip.add(item.id);
  }
  const feedback = events.results as Impression[];
  const { signals, pageConnections } = meaning(pool, await data, feedback, now);
  // A Trail article can be read without ever joining the saved queue.
  // Keep the original arm's definition fixed for the existing experiment.
  const originalHistory = history.filter((h) => !h.provisional || h.finished || h.marks || h.noted);
  const context = { enabled: true, signals, ...(await words) };
  const picks = recommend(
    pool,
    history,
    feedback,
    skip,
    now,
    resume?.id ?? exclude.at(-1),
    limit - Number(!!resume),
    context,
  );
  let trial: string | undefined;
  // Only a returned first position can enter the comparison. Resumes, later
  // pages, small pools and unverified candidates never enter the experiment.
  if (
    compare &&
    env.DISCOVER_COMPARE === "1" &&
    !resume &&
    !exclude.length &&
    verified.length >= Math.max(12, limit) &&
    picks.length
  ) {
    const original = recommend(pool, originalHistory, feedback, skip, now, undefined, 1)[0];
    const latest = verified.find((item) => item.published_at != null);
    if (original && latest && new Set([original.id, latest.id, picks[0].id]).size > 1) {
      const arm = ["original", "personal", "newest"][Math.floor(Math.random() * 3)];
      trial = arm + "." + crypto.randomUUID();
      const lead =
        arm === "original" ? original : arm === "newest" ? { ...latest, reason: "Recently published" } : picks[0];
      const index = picks.findIndex((p) => p.id === lead.id);
      if (index >= 0) picks.splice(index, 1);
      // Keep the lead and first transition distinct when switching arms.
      if (picks[0]?.site === lead.site) {
        const alternative = picks.findIndex((p) => p.site !== lead.site);
        if (alternative > 0) [picks[0], picks[alternative]] = [picks[alternative], picks[0]];
      }
      picks.unshift(lead);
      picks.length = Math.min(limit, picks.length);
    }
  }
  if (resume) {
    const { reading_minutes, ...item } = resume;
    picks.unshift({ ...item, minutes: reading_minutes ?? minutes(item), reason: "Continue reading" });
  }
  const connections = pageConnections(picks);
  return {
    items: picks.map(({ published_at: _, ...card }, position) => {
      const related = connections(picks[position]);
      return {
        ...card,
        publisher: publisherOf(card.site),
        ...(related.length ? { connections: related } : {}),
        ...(trial && position === 0 ? { trial } : {}),
      };
    }),
    next_cursor: null,
  };
}

export function findItem({ DB }: Env, id: string) {
  return DB.prepare("SELECT url,site,title,image_url FROM discover_items WHERE id=?")
    .bind(id)
    .first<{ url: string; site: string; title: string; image_url: string | null }>();
}

type Feedback = {
  event_id: string;
  action: Impression["action"];
  dwell_ms?: number;
  depth?: number;
  opened?: boolean;
  trial?: string;
};
export async function recordFeedback({ DB }: Env, id: string, event: Feedback) {
  // Retries are safe even when the first response was lost.
  const values = [
    event.event_id.toLowerCase(),
    id,
    event.action,
    event.dwell_ms ?? null,
    event.depth ?? null,
    Number(event.opened ?? false),
    event.trial ?? null,
  ];
  const [, result] = await DB.batch([
    DB.prepare(
      `INSERT INTO discover_feedback(event_id,item_id,action,dwell_ms,depth,opened,trial,created_at)
      SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM discover_items WHERE id=?)
      ON CONFLICT(event_id) DO NOTHING`,
    ).bind(...values, Date.now(), id),
    DB.prepare(
      `SELECT item_id=? AND action=? AND dwell_ms IS ? AND depth IS ? AND opened=? AND trial IS ? AS same
      FROM discover_feedback WHERE event_id=?`,
    ).bind(...values.slice(1), values[0]),
  ]);
  if (!result.results.length) return "missing";
  return (result.results[0] as { same: number }).same ? "ok" : "conflict";
}
