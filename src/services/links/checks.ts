import type { Env } from "../../types/env";
import { EXTRACTOR_VERSION } from "./extract";
import { type ImportJob, laterAt, WEEK } from "./archive";
import { fetchArticle } from "./fetch";

// Make progress even if a save was interrupted after replying. Process newest
// articles first so active Inbox upgrades (v1 → v2 + media mirror) land quickly.
export async function runArticleChecks(env: Env, now: Date) {
  if (!env.R2_PRIVATE) return;
  const { results } = await env.DB.prepare(`SELECT * FROM article_imports WHERE next_at <= ?
    ORDER BY next_at ASC, document_id DESC LIMIT 8`).bind(now.toISOString()).all<ImportJob>();
  for (const job of results) {
    try {
      // Two scheduler invocations may overlap. Lease just this job. A crash
      // leaves it eligible again without another user action.
      const next = laterAt(now, job.state === "pending" ? 5 : WEEK);
      const claimed = await env.DB.prepare(`UPDATE article_imports SET next_at = ?
        WHERE document_id = ? AND next_at = ? AND state = ? AND source_key IS ?`)
        .bind(next, job.document_id, job.next_at, job.state, job.source_key).run();
      if (!claimed.meta.changes) continue;
      const live = await env.DB.prepare("SELECT 1 FROM documents WHERE id = ? AND deleted_at IS NULL")
        .bind(job.document_id).first();
      if (!live) {
        const keys = Array.from(new Set([job.original_key, job.source_key]))
          .filter((k): k is string => !!k?.startsWith(`reader/${job.document_id}/`));
        if (keys.length) await env.R2_PRIVATE.delete(keys);
        await env.DB.prepare("DELETE FROM article_imports WHERE document_id = ? AND next_at = ?")
          .bind(job.document_id, next).run();
        continue;
      }
      const needsUpgrade = (job.extractor_version ?? 1) < EXTRACTOR_VERSION;
      if (job.state !== "pending" && !job.source_key && !needsUpgrade) continue;
      await fetchArticle(env, job.document_id, now, undefined, job);
    } catch {
      // Isolate an individual source from other imports and unrelated cron work.
      console.error("Reader background check failed");
    }
  }
}
