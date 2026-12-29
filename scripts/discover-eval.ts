/**
 * Local, aggregate-only replay. node scripts/discover-eval.ts HISTORY.json AS_OF_ISO
 * Input is a read-only snapshot of the owner's eligible saved articles. Exclude
 * deleted, locked, failed and trail-only documents before export. Never upload it.
 * This estimates ranking among existing saves, not the causal effect on Discover.
 */
import { readFileSync } from "node:fs";
import { classify, recommend, type History, type Pick } from "../src/services/discover/model.ts";

const horizon = 7 * 86_400_000;
const warmup = 20, batch = 12, k = 5;
type Instant = string | null;
export type Article = {
  id: string;
  url: string;
  title: string;
  excerpt: string | null;
  created_at: string;
  first_mark: Instant; // First non-bookmark highlight.
  first_read: Instant; // First credited reading report.
  read60_at: Instant; // Timestamp at which cumulative credited seconds reached 60.
  read_at: Instant;
  progress_at: Instant;
  progress: number | null;
};

function time(value: Instant) {
  return value ? Date.parse(value) : NaN;
}

// Neither the final highlight count nor cumulative reading time has an as-of
// value. Use only dated evidence. Last-write progress cannot be rolled back.
function during(row: Article, field: Instant, end: number) {
  const t = time(field);
  return t >= time(row.created_at) && t < end;
}

export function evidence(row: Article, cutoff: number): History {
  const prior = (field: Instant) => during(row, field, cutoff);
  const last = [row.first_mark, row.first_read, row.read_at, row.progress_at, row.read60_at]
    .filter(prior).map(time);
  return {
    site: new URL(row.url).hostname.replace(/^www\./, ""),
    title: row.title,
    excerpt: row.excerpt?.slice(0, 480) ?? null,
    progress: prior(row.progress_at) ? (row.progress ?? 0) : 0,
    finished: Number(prior(row.read_at)),
    readMinute: Number(prior(row.read60_at)),
    marks: Number(prior(row.first_mark)),
    noted: 0,
    touched: new Date(Math.max(time(row.created_at), ...last)).toISOString(),
  };
}

export function positive(row: Article) {
  const within = (field: Instant) => during(row, field, time(row.created_at) + horizon);
  return within(row.first_mark) || within(row.read60_at) ||
    (within(row.progress_at) && (row.progress ?? 0) >= 0.9) ||
    (within(row.read_at) && within(row.first_read));
}

function canonical(row: Article) {
  if (!URL.canParse(row.url) || !row.title?.trim() || !Number.isFinite(time(row.created_at))) return;
  const u = new URL(row.url);
  const host = u.hostname.replace(/^(www|m|mobile)\./, "");
  if (!/^https?:$/.test(u.protocol) || u.username || u.password ||
      /^(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|twitch\.tv|loom\.com|x\.com|twitter\.com|threads\.net|bsky\.app|instagram\.com)$/.test(host) ||
      /\.pdf$/i.test(u.pathname) || /(?:^|\.)(?:arxiv|alphaxiv)\.org$/.test(host)) return;
  for (const key of [...u.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|mc_|ref_src$|igshid$|si$)/i.test(key)) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  return host + u.pathname.replace(/\/+$/, "") + u.search;
}

function candidate(row: Article): Pick {
  // Current reading_minutes may have increased after an open. Save time is
  // also not publication time. Withhold both from the learned rankings.
  const title = row.title, excerpt = row.excerpt?.slice(0, 480) ?? "";
  return {
    id: row.id, title, excerpt, site: new URL(row.url).hostname.replace(/^www\./, ""),
    url: row.url, topic: classify(title, excerpt, ""), minutes: null, published_at: null,
  };
}

const gain = (rank: number) => 1 / Math.log2(rank + 2);
function score(picks: Pick[], targets: Set<string>) {
  const ideal = Array.from({ length: Math.min(k, targets.size) }, (_, i) => gain(i)).reduce((a, b) => a + b, 0);
  let dcg = 0, hits = 0;
  for (const [i, pick] of picks.entries()) {
    if (targets.has(pick.id)) { dcg += gain(i); hits++; }
  }
  return { ndcg: ideal ? dcg / ideal : 0, hits, sources: new Set(picks.map(p => p.site)).size };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const round = (n: number) => Math.round(n * 10000) / 10000;
function summarize(scores: ReturnType<typeof score>[]) {
  return {
    ndcgAt5: round(mean(scores.map(s => s.ndcg))),
    hits: scores.reduce((s, x) => s + x.hits, 0),
    meanDistinctSourcesAt5: round(mean(scores.map(s => s.sources))),
  };
}

// Resample paired batches, not individual articles from the same ranking.
// With few periods or overlapping training sets this is descriptive only.
function paired(deltas: number[]) {
  let seed = 177;
  const samples = Array.from({ length: 10000 }, () => mean(deltas.map(() => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return deltas[Math.floor(seed / 2 ** 32 * deltas.length)];
  }))).sort((a, b) => a - b);
  return {
    meanDeltaNdcgAt5: round(mean(deltas)),
    pairedBootstrap95: deltas.length < 2 ? null : [round(samples[249]), round(samples[9749])],
    wins: deltas.filter(x => x > 0).length,
    ties: deltas.filter(x => x === 0).length,
    losses: deltas.filter(x => x < 0).length,
  };
}

export function replay(rows: Article[], asOf: number) {
  if (!Array.isArray(rows) || !Number.isFinite(asOf)) throw new Error("Expected a snapshot array and a valid as-of instant");
  const counts = { input: rows.length, ineligible: 0, immature: 0, aliases: 0, warmup: 0, tail: 0, heldOut: 0, positives: 0 };
  const urls = new Set<string>(), titles = new Set<string>();
  const mature = rows.filter(row => {
    if (!canonical(row)) { counts.ineligible++; return false; }
    if (time(row.created_at) + horizon > asOf) { counts.immature++; return false; }
    return true;
  }).sort((a, b) => time(a.created_at) - time(b.created_at) || a.id.localeCompare(b.id))
    .filter(row => {
      const key = canonical(row)!;
      const title = row.title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const duplicate = urls.has(key) || (title.length >= 16 && titles.has(title));
      urls.add(key);
      titles.add(title);
      if (duplicate) counts.aliases++;
      return !duplicate;
    });
  counts.warmup = Math.min(warmup, mature.length);
  const folds = [];
  for (let start = warmup; start < mature.length; start += batch) {
    const test = mature.slice(start, start + batch);
    if (test.length < 6) { counts.tail = test.length; break; }
    const cutoff = time(test[0].created_at);
    const history = mature.slice(0, start).filter(r => time(r.created_at) < cutoff)
      .map(r => evidence(r, cutoff)).sort((a, b) => b.touched.localeCompare(a.touched)).slice(0, 300);
    // The order passed to the rankers also breaks score ties. Do not leak
    // future save order into an otherwise uninformative recommendation.
    const newest = test.slice().reverse().map(candidate);
    const pool = newest.slice().sort((a, b) => a.url.localeCompare(b.url));
    const baseline = recommend(pool, history, [], new Set(), cutoff, undefined, k);
    const previous = history.map(({ readMinute: _, ...article }) => article);
    const previousPersonal = recommend(pool, previous, [], new Set(), cutoff, undefined, k, { enabled: true });
    const challenger = recommend(pool, history, [], new Set(), cutoff, undefined, k, { enabled: true });
    const targets = new Set(test.filter(positive).map(row => row.id));
    counts.heldOut += test.length;
    counts.positives += targets.size;
    folds.push({
      n: test.length, positives: targets.size,
      changed: baseline.some((p, i) => p.id !== challenger[i].id),
      changedFromPrevious: previousPersonal.some((p, i) => p.id !== challenger[i].id),
      newest: score(newest.slice(0, k), targets),
      baseline: score(baseline, targets),
      previousPersonal: score(previousPersonal, targets),
      challenger: score(challenger, targets),
    });
  }
  const protocol = {
    asOf: new Date(asOf).toISOString(), counts, batches: folds.length,
    informativeBatches: folds.filter(f => f.positives > 0 && f.positives < f.n).length,
    changedTop5: folds.filter(f => f.changed).length,
    changedFromPreviousTop5: folds.filter(f => f.changedFromPrevious).length,
    scope: "Saved-library proxy only. Newest uses save order, unavailable for unseen recommendations. Previous personal omits the minute signal. No feed exposures or provider calls. Unobserved outcomes earn zero. All-zero batches count as ties.",
  };
  if (!folds.length) return { ...protocol, result: null };
  return {
    ...protocol,
    result: {
      newest: summarize(folds.map(f => f.newest)),
      baseline: summarize(folds.map(f => f.baseline)),
      previousPersonal: summarize(folds.map(f => f.previousPersonal)),
      challenger: summarize(folds.map(f => f.challenger)),
      vsBaseline: paired(folds.map(f => f.challenger.ndcg - f.baseline.ndcg)),
      vsPreviousPersonal: paired(folds.map(f => f.challenger.ndcg - f.previousPersonal.ndcg)),
      vsNewest: paired(folds.map(f => f.challenger.ndcg - f.newest.ndcg)),
    },
  };
}

if (import.meta.main) {
  const [path, instant] = process.argv.slice(2);
  if (!path || !instant) throw new Error("Usage: node scripts/discover-eval.ts HISTORY.json AS_OF_ISO");
  let rows: Article[];
  try { rows = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("Could not read snapshot JSON"); }
  console.log(JSON.stringify(replay(rows, Date.parse(instant)), null, 2));
}
