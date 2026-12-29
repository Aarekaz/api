// From api/: node scripts/discover-live-replay.ts --read-only
// One owner-authorized SELECT. Rows stay in memory, with no model requests,
// impression recording, corpus files, or Wrangler debug logs.
import { execFileSync } from "node:child_process";
import { replay, type Article } from "./discover-eval.ts";

const snapshot = `WITH timed AS (
  SELECT document_id, received_at,
    sum(seconds) OVER (PARTITION BY document_id ORDER BY received_at, report_id) AS credited
  FROM reading_reports WHERE seconds>0
), times AS (
  SELECT document_id, min(received_at) AS first_read,
    min(CASE WHEN credited>=60 THEN received_at END) AS read60_at
  FROM timed GROUP BY document_id
)
SELECT d.id, l.url, d.title, substr(l.excerpt,1,480) AS excerpt, d.created_at, l.read_at,
  (SELECT min(created_at) FROM highlights h WHERE h.document_id=d.id
   AND h.deleted_at IS NULL AND coalesce(h.kind,'highlight')='highlight') AS first_mark,
  t.first_read, t.read60_at, r.progress, r.progress_updated_at AS progress_at
FROM documents d JOIN links l ON d.id=l.document_id
LEFT JOIN times t ON t.document_id=d.id LEFT JOIN link_reading r ON r.document_id=d.id
WHERE d.deleted_at IS NULL AND d.visibility!='locked' AND d.kind='link'
  AND coalesce(d.source,'') NOT GLOB 'trail:*' AND l.fetch_error IS NULL AND l.fetched_at IS NOT NULL`;

if (process.argv[2] !== "--read-only") throw new Error("Pass --read-only to evaluate saved articles in personal_api");
try {
  const asOf = Date.now();
  const output = execFileSync("node_modules/.bin/wrangler",
    ["d1", "execute", "personal_api", "--remote", "--json", "--command", snapshot], {
      env: { ...process.env, WRANGLER_WRITE_LOGS: "false", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_SANITIZE: "true" },
      stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    });
  const [result] = JSON.parse(output);
  if (result?.success !== true || !Array.isArray(result.results)) throw new Error();
  console.log(JSON.stringify(replay(result.results as Article[], asOf), null, 2));
} catch {
  console.error("Read-only Discover replay failed. Check Wrangler authorization and run from api/.");
  process.exitCode = 1;
}
