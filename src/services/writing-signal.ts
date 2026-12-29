import { choosePassage } from "./passage-choice";
import { recall, type Candidate } from "./passage-recall";
import { HttpError } from "../lib/http";
import { keyOf } from "./discover/sources";
import { unpack } from "./discover/features";
import type { Env } from "../types/env";
import { cosine, embedText } from "./semantic-index";

// Private inference only. A quoted passage, imported clip or code sample isn't
// evidence about the owner's voice. Treat each qualifying piece as one sample.
export function prose(body: string) {
  let fence = "";
  const lines = [];
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trimStart();
    if (fence) {
      if (trimmed.startsWith(fence)) fence = "";
    } else if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      fence = trimmed.slice(0, 3);
    } else if (!/^( {4}|\t)/.test(line) && !/^(>|#|\||!\[|Source:|From:|[-*+] |\d+\. )/i.test(trimmed)) {
      lines.push(line);
    }
  }
  return lines
    .join("\n")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`+[^`]*(?:`+|$)|“[^”]*(?:”|$)|‘[\s\S]*?(?:’(?![\p{L}\p{N}])|$)|"[^"]*(?:"|$)|https?:\/\/\S+/gu, " ")
    .trim();
}
const words = (s: string) => s.match(/[\p{L}\p{N}]+(?:[’'-][\p{L}]+)*/gu)?.length ?? 0;
function median(xs: number[]) {
  const ordered = xs.slice().sort((a, b) => a - b),
    middle = Math.floor(xs.length / 2);
  return Math.round((ordered[middle] + ordered[Math.floor((xs.length - 1) / 2)]) / 2);
}

function imported(text: string) {
  return /^(?:source:|from:|transcript\b|imported from\b)/i.test(
    text
      .trim()
      .replace(/^# [^\n]*\n+/, "")
      .trim(),
  );
}

function originalProse(bodies: string[]) {
  // A second device can upload the same draft with a new title, line wraps,
  // or smart punctuation. Count that as one piece, including in Discover.
  const pieces = new Map<string, string>();
  for (const body of bodies) {
    if (imported(body)) continue;
    const text = prose(body);
    const key = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
    if (key && !pieces.has(key)) pieces.set(key, text);
  }
  return [...pieces.values()];
}

export function voice(bodies: string[]) {
  const sentences: number[] = [],
    paragraphs: number[] = [];
  const styles = [];
  for (const s of originalProse(bodies)) {
    if (words(s) < 60) continue;
    const lines = s
      .split(/[.!?]+(?:\s+|$)/u)
      .map(words)
      .filter((n) => n > 1);
    const blocks = s
      .split(/\n\s*\n/)
      .map(words)
      .filter((n) => n > 1);
    if (lines.length < 3 || !blocks.length) continue;
    sentences.push(median(lines));
    paragraphs.push(median(blocks));
    const style = writingStyle(s);
    if (style) styles.push(style);
  }
  const samples = sentences.length;
  const style = styles.length >= 5 ? {
    samples: styles.length,
    short_sentences_pct: typicalRate(styles.map((s) => s.short)),
    questions_pct: typicalRate(styles.map((s) => s.questions)),
    single_sentence_paragraphs_pct: typicalRate(styles.map((s) => s.single)),
  } : null;
  return {
    samples,
    typical_sentence_words: samples >= 3 ? median(sentences) : null,
    typical_paragraph_words: samples >= 3 ? median(paragraphs) : null,
    ...(style && (style.short_sentences_pct !== null || style.questions_pct !== null ||
      style.single_sentence_paragraphs_pct !== null) ? { style } : {}),
  };
}

// One vote per piece. If fewer than three quarters of the pieces agree
// within 15 percentage points, the median is a poor description of this habit.
function typicalRate(rates: number[]) {
  const center = median(rates);
  return rates.filter((p) => Math.abs(p - center) <= 15).length >= rates.length * 0.75 ? center : null;
}

function writingStyle(text: string) {
  let total = 0, short = 0, questions = 0, paragraphs = 0, single = 0;
  for (const block of text.split(/\n\s*\n/)) {
    let count = 0;
    for (const sentence of block.trim().split(/(?<=[.!?])\s+/)) {
      const length = words(sentence);
      if (length < 2 || !/[.!?]$/.test(sentence)) continue;
      total++;
      count++;
      if (length <= 8) short++;
      if (/\?[.!?]*$/.test(sentence)) questions++;
    }
    if (count > 0) paragraphs++;
    if (count === 1) single++;
  }
  if (total < 6 || paragraphs < 3) return null;
  return { short: 100 * short / total, questions: 100 * questions / total, single: 100 * single / paragraphs };
}

// A pasted highlight can lose its quotation marks. Remove the known source
// text before looking for the owner's words, even on the first edit.
const eligibleMarks = `FROM highlights h
  LEFT JOIN documents d ON h.document_id=d.id AND d.kind='link' AND d.deleted_at IS NULL AND d.visibility!='locked'
  LEFT JOIN links l ON l.document_id=d.id
  LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id=substr(h.document_id,6) AND b.deleted_at IS NULL
  WHERE h.deleted_at IS NULL AND coalesce(h.kind,'highlight')='highlight'
    AND trim(h.text, char(9,10,13,32)) <> ''
    AND (b.id IS NOT NULL OR d.id IS NOT NULL)`;

export type WritingSample = { body: string; quoted: string | null };
// Keep a missing reference distinguishable from a draft with no passages.
// A deleted or unreadable highlight must never turn a copy into original prose.
const currentRefs = references("d.frontmatter_json");
const linkedQuotes = `CASE WHEN json_array_length(${currentRefs}) <= 12 THEN (
  SELECT json_group_array(CASE
    WHEN ref.type!='object' THEN NULL
    WHEN json_type(ref.value,'$.link') IS NOT 'text' OR trim(json_extract(ref.value,'$.link'))='' THEN NULL
    WHEN json_extract(ref.value,'$.passage') IS NULL THEN ''
    WHEN json_type(ref.value,'$.passage') IS NOT 'text' THEN NULL
    ELSE (SELECT h.text ${eligibleMarks}
      AND h.id=json_extract(ref.value,'$.passage') AND h.document_id=json_extract(ref.value,'$.link')
      AND length(h.text)<=12000)
    END)
  FROM json_each(${currentRefs}) ref
) END AS quoted`;

export function ownText({ body, quoted }: WritingSample) {
  // Keep paragraph breaks for the voice baseline. Match wrapped plain text too.
  if (!quoted) return "";
  const passages = JSON.parse(quoted) as string[];
  if (passages.some((text) => typeof text !== "string")) return "";
  if (!passages.length) return body;
  body = body.normalize();
  for (const passage of passages.sort((a, b) => b.length - a.length)) {
    if (!passage.trim()) continue;
    const escaped = passage
      .normalize()
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/[’']/g, "[’']")
      .replace(/[“”"]/g, '[“”"]')
      .replace(/\s+/g, "\\s+");
    body = body.replace(new RegExp(escaped, "giu"), " ");
  }
  return body.trim();
}

// Include original drafts and confirmed site posts only. Omit locked documents,
// journal entries, imported material, and copies without a publishing link.
export const authored = `SELECT substr(d.body,1,12000) AS body,${linkedQuotes} FROM documents d
  WHERE (d.kind='writing' OR (d.kind='note' AND d.folder='Writing' AND d.visibility='private'
    AND d.status IS NULL AND d.post_id IS NULL AND ${currentRefs}='[]'))
    AND d.deleted_at IS NULL AND d.visibility!='locked'
    AND d.title!='Recovered words' AND d.title NOT LIKE '% (recovered)'
    AND (d.source IS NULL OR (d.source='post:'||d.post_id AND d.status='published' AND d.visibility='public'
      AND EXISTS (SELECT 1 FROM posts p WHERE p.id=d.post_id AND p.published_at IS NOT NULL)))
    AND NOT EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id=d.id AND v.frontmatter_json IS NOT NULL
      AND ${references("v.frontmatter_json")} IS NOT '[]'
      AND ${references("v.frontmatter_json")} IS NOT ${currentRefs})
  ORDER BY d.updated_at DESC,d.id LIMIT 30`;

// Saving a Discover article drops its trail ID. Use the ranker's URL identity
// (including www, trailing slash and tracking parameters) after promotion.
type MarkOrigin = { source: string | null; url: string | null };
type Vote = { item_id: string; url: string | null; action: string };
const latestVotes = `SELECT f.item_id,i.url,f.action FROM (
  SELECT item_id,action,created_at,rowid AS seq,
    row_number() OVER (PARTITION BY item_id ORDER BY created_at DESC,rowid DESC) AS n
  FROM discover_feedback WHERE action IN ('more','less')
) f LEFT JOIN discover_items i ON i.id=f.item_id
WHERE f.n=1 ORDER BY f.created_at DESC,f.seq DESC`;
async function allowedMarks(db: D1Database) {
  return permitted((await db.prepare(latestVotes).all<Vote>()).results);
}
function permitted(results: Vote[]) {
  const byURL = new Map<string, string>(),
    byID = new Map<string, string>();
  for (const vote of results) {
    const key = vote.url && keyOf(vote.url);
    if (key && !byURL.has(key)) byURL.set(key, vote.action);
    if (!byID.has(vote.item_id)) byID.set(vote.item_id, vote.action);
  }
  return ({ source, url }: MarkOrigin) => {
    const vote =
      (url ? byURL.get(keyOf(url)) : undefined) ?? (source?.startsWith("trail:") && byID.get(source.slice(6)));
    return vote !== "less";
  };
}

export type Passage = { document_id: string; highlight_id: string };
export const activePassageQuery = `SELECT 1 ${eligibleMarks} AND h.document_id=? AND h.id=?`;
const safeID = /^[A-Za-z0-9_-]{1,128}$/;
const privateDraft = `d.kind='writing' AND d.status='draft' AND d.visibility='private'
  AND d.deleted_at IS NULL AND d.post_id IS NULL`;
// SQL expressions only. A missing list is a normal blank draft, whereas
// malformed metadata can't establish whether a sentence was copied.
function references(meta: string) {
  return `CASE WHEN ${meta} IS NULL THEN '[]'
    WHEN json_valid(${meta}) THEN CASE WHEN json_type(${meta})='object' THEN
      CASE WHEN json_type(${meta},'$.readingSources') IS NULL THEN '[]'
           WHEN json_type(${meta},'$.readingSources')='array' THEN json_extract(${meta},'$.readingSources') END
    END END`;
}

// Both native editors start a private piece as a note in Writing. Keep that
// path out of source attachment, public posts and the matched draft baseline.
const writingNote = `d.kind='note' AND d.folder='Writing' AND d.status IS NULL
  AND d.visibility='private' AND d.deleted_at IS NULL AND d.post_id IS NULL
  AND d.title!='Recovered words' AND d.title NOT LIKE '% (recovered)'
  AND d.source IS NULL AND ${references("d.frontmatter_json")}='[]'
  AND NOT EXISTS (SELECT 1 FROM document_versions h WHERE h.document_id=d.id
    AND ${references("h.frontmatter_json")} IS NOT '[]')`;

export async function recentPassage(db: D1Database, now: number) {
  return (await passageChoice(db, now))?.mark ?? null;
}

export async function passageChoice(db: D1Database, now: number) {
  const [rows, allowed] = await Promise.all([
    db.prepare(
      `WITH candidates AS (
        SELECT h.document_id, h.id AS highlight_id,d.source,l.url,h.created_at,
          substr(h.text,1,900) AS excerpt, length(trim(coalesce(h.note,''),char(9,10,13,32,160)))>0 AS annotated
          ${eligibleMarks}
          AND julianday(h.created_at) BETWEEN julianday(?) AND julianday(?)
        ORDER BY julianday(h.created_at) DESC,h.id DESC LIMIT 48
      )
      SELECT c.*,(${draftQuery("c.document_id", "c.highlight_id")}) AS draft
        FROM candidates c ORDER BY julianday(c.created_at) DESC,c.highlight_id DESC`,
    ).bind(new Date(now - 7 * 86400000).toISOString(), new Date(now).toISOString())
      .all<Passage & MarkOrigin & { excerpt: string; annotated: number; draft: string | null }>(),
    allowedMarks(db),
  ]);
  return choosePassage(rows.results.filter(
    (m) => allowed(m) && safeID.test(m.highlight_id) && safeID.test(m.document_id.replace(/^book:/, "")),
  ));
}

// Match the same structured reference as WritingSources. Titles, text similarity
// and other highlights from the same book do not establish this relationship.
function draftQuery(document: string, highlight: string) {
  return `SELECT d.id FROM documents d
    WHERE ${privateDraft} AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(d.frontmatter_json) THEN d.frontmatter_json END, '$.readingSources') ref
      WHERE ref.type='object' AND typeof(ref.key)='integer'
        AND json_extract(ref.value,'$.link')=${document} AND json_extract(ref.value,'$.passage')=${highlight}
    ) ORDER BY d.updated_at DESC,d.id DESC LIMIT 1`;
}
export const linkedDraftQuery = draftQuery("?", "?");

export async function linkedDraft(db: D1Database, mark: Passage) {
  const draft = await db.prepare(linkedDraftQuery).bind(mark.document_id, mark.highlight_id).first<{ id: string }>();
  return draft && safeID.test(draft.id) ? draft.id : undefined;
}

// A folder move can follow an edit. Date the current body at the beginning
// of its uninterrupted run of identical revisions, not at the last move.
// Missing history or more than 16 revisions to verify means no attribution.
export async function writtenDraft(db: D1Database, now: number, local: (stamp: string) => string) {
  const day = local(new Date(now).toISOString());
  const { results } = await db
    .prepare(
      `WITH recent AS (
       SELECT d.id, d.version FROM documents d
       WHERE ((${privateDraft} AND d.source IS NULL) OR (${writingNote})) AND d.updated_at BETWEEN ? AND ?
       ORDER BY d.updated_at DESC,d.id DESC LIMIT 12
     ), edits AS (
       SELECT r.id, coalesce(max(v.version),0)+1 AS changed
       FROM recent r JOIN documents d ON d.id=r.id
       LEFT JOIN document_versions v ON v.document_id=r.id
         AND v.version BETWEEN r.version-16 AND r.version-1 AND v.body <> d.body
       GROUP BY r.id
     )
     SELECT d.id,d.version, CASE WHEN e.changed=d.version THEN d.updated_at ELSE first.saved_at END AS edited_at,
       ${linkedQuotes},substr(d.body,1,12000) AS body,substr(prev.body,1,12000) AS previous
     FROM edits e JOIN documents d ON d.id=e.id
     LEFT JOIN document_versions first ON first.document_id=d.id AND first.version=e.changed
     LEFT JOIN document_versions prev ON prev.document_id=d.id AND prev.version=e.changed-1
     WHERE ${references("d.frontmatter_json")} =
       CASE WHEN e.changed=d.version THEN ${references("d.frontmatter_json")} ELSE ${references("first.frontmatter_json")} END
     -- Historical revisions have no folder. A note moved into Writing
     -- cannot prove where its earlier edit happened.
     AND (d.kind='writing' OR e.changed=d.version)
     AND d.version-e.changed BETWEEN 0 AND 15 AND d.version-e.changed=(
       SELECT count(*) FROM document_versions WHERE document_id=d.id AND version BETWEEN e.changed AND d.version-1
     )
     ORDER BY julianday(edited_at) DESC,d.id DESC`,
    )
    .bind(new Date(now - 26 * 3600000).toISOString(), new Date(now).toISOString())
    .all<WritingSample & { id: string; version: number; edited_at: string; previous: string | null }>();
  for (const draft of results) {
    if (!safeID.test(draft.id) || !(Date.parse(draft.edited_at) <= now) || local(draft.edited_at) !== day || imported(draft.body)) continue;
    const text = prose(ownText(draft));
    if (words(text) > 0 && text !== prose(ownText({ body: draft.previous ?? "", quoted: draft.quoted })))
      return { draft_id: draft.id, draft_version: draft.version };
  }
}

export async function privateTerms(db: D1Database, now = Date.now()) {
  // Most recent passage per document. No note text, identity or passage
  // appears in recommendation responses, model requests or saved profiles.
  const [marks, drafts, allowed] = await Promise.all([
    db
      .prepare(
        `SELECT part,source,url FROM (SELECT substr(h.text,1,450) AS part,h.created_at,d.source,l.url,
      row_number() OVER(PARTITION BY h.document_id ORDER BY h.created_at DESC,h.id) AS n
      ${eligibleMarks} AND julianday(h.created_at)<=julianday(?)) WHERE n=1 ORDER BY created_at DESC LIMIT 36`,
      )
      .bind(new Date(now).toISOString())
      .all<{ part: string } & MarkOrigin>(),

    db.prepare(authored).all<WritingSample>(),
    allowedMarks(db),
  ]);
  return {
    annotations: marks.results.filter(allowed).map((m) => String(m.part)),
    drafts: originalProse(drafts.results.map((d) => ownText(d).slice(0, 1800)))
      .filter((t) => words(t) >= 40)
      .slice(0, 10),
  };
}

// Resolve the revision, references, candidates and explicit feedback in a single
// snapshot. Never send a draft to a model, or infer that a result is a citation.
export async function writingPassages(
  db: D1Database,
  id: string,
  version: number,
  now = Date.now(),
  ai?: Env["AI"],
) {
  const [page, marks, votes] = await db.batch([
    db
      .prepare(
        `SELECT version,title,body,${linkedQuotes}
      FROM documents d WHERE d.id=? AND ${privateDraft} AND d.source IS NULL`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT document_id,highlight_id,text,title,source,url FROM (
      SELECT h.document_id,h.id AS highlight_id,h.text,coalesce(b.title,d.title) AS title,d.source,l.url,h.created_at,
        row_number() OVER(PARTITION BY h.document_id ORDER BY h.created_at DESC,h.id) AS n
        ${eligibleMarks}
        AND (b.id IS NOT NULL OR l.document_id IS NOT NULL)
        AND length(h.text) <= 4000 AND julianday(h.created_at) <= julianday(?)
        AND NOT EXISTS (
          SELECT 1 FROM documents p, json_each(CASE WHEN json_valid(p.frontmatter_json) THEN p.frontmatter_json END,'$.readingSources') ref
          WHERE p.id=? AND ref.type='object' AND json_extract(ref.value,'$.link')=h.document_id
            AND (json_extract(ref.value,'$.passage') IS NULL OR json_extract(ref.value,'$.passage')=h.id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM documents p, json_each(CASE WHEN json_valid(p.frontmatter_json) THEN p.frontmatter_json END,'$.dismissedSources') dismissed
          WHERE p.id=? AND dismissed.type='text' AND dismissed.value=h.id
        )
    ) WHERE n <= 12 ORDER BY created_at DESC, highlight_id LIMIT 240`,
      )
      .bind(new Date(now).toISOString(), id, id),
    db.prepare(latestVotes),
  ]);
  const draft = page.results[0] as (WritingSample & { version: number; title?: string }) | undefined;
  if (!draft) throw new HttpError(404, "Draft not found");
  if (draft.version !== version) throw new HttpError(409, "Draft changed");
  const allowed = permitted(votes.results as Vote[]);
  const eligible = (marks.results as (Candidate & MarkOrigin)[]).filter(
    (m) =>
      allowed(m) && safeID.test(m.highlight_id) && safeID.test(m.document_id.replace(/^book:/, "")) && m.title.trim(),
  );
  const original = originalProse([ownText({ ...draft, body: draft.body.slice(0, 12000) })])[0] ?? "";
  const lexical: {
    document_id: string;
    highlight_id: string;
    title: string;
    text: string;
    matched_terms: string[];
    match_kind: "lexical" | "semantic";
    similarity?: number;
  }[] = recall(draft.body, original, eligible).map((item) => ({ ...item, match_kind: "lexical" as const }));

  if (lexical.length < 3 && original.trim().length >= 24 && eligible.length > 0) {
    try {
      const candidateIds = eligible.map((e) => e.highlight_id);
      const holes = candidateIds.map(() => "?").join(",");
      const [draftVecRow, markVecRows] = await db.batch<{ source_id: string; vector: string }>([
        db.prepare("SELECT source_id, vector FROM semantic_embeddings WHERE item_key = ?").bind(`doc:${id}`),
        db
          .prepare(`SELECT source_id, vector FROM semantic_embeddings WHERE item_key LIKE 'hl:%' AND source_id IN (${holes})`)
          .bind(...candidateIds),
      ]);
      if (markVecRows.results?.length) {
        let draftEncoded: string | null = draftVecRow.results?.[0]?.vector ?? null;
        if (ai) {
          const fresh = await embedText(ai, [draft.title ?? "", original].filter(Boolean).join("\n"));
          if (fresh) draftEncoded = fresh;
        }
        if (draftEncoded) {
          const draftVec = unpack(draftEncoded);
          const vecById = new Map(markVecRows.results.map((r) => [r.source_id, r.vector]));
          const full = draft.body.toLowerCase().replace(/\s+/g, " ").trim();
          const seenDocs = new Set(lexical.map((i) => i.document_id));
          const seenTexts = new Set(lexical.map((i) => i.text.toLowerCase().replace(/\s+/g, " ").trim()));
          const scored = eligible.flatMap((item) => {
            const encoded = vecById.get(item.highlight_id);
            if (!encoded) return [];
            const cleanText = item.text.toLowerCase().replace(/\s+/g, " ").trim();
            if (!cleanText || full.includes(cleanText)) return [];
            let score = 0;
            try {
              score = cosine(draftVec, unpack(encoded));
            } catch {
              return [];
            }
            return score >= 0.5 ? [{ item, score }] : [];
          });
          scored.sort((a, b) => b.score - a.score);
          for (const { item, score } of scored) {
            if (lexical.length >= 3) break;
            const cleanText = item.text.toLowerCase().replace(/\s+/g, " ").trim();
            if (seenDocs.has(item.document_id) || seenTexts.has(cleanText)) continue;
            seenDocs.add(item.document_id);
            seenTexts.add(cleanText);
            lexical.push({
              document_id: item.document_id,
              highlight_id: item.highlight_id,
              title: item.title,
              text: item.text,
              matched_terms: [],
              match_kind: "semantic",
              similarity: Math.round(score * 100) / 100,
            });
          }
        }
      }
    } catch {
      // Semantic enrichment is optional; keep lexical matches intact.
    }
  }

  return {
    version,
    items: lexical,
  };
}

// Compare empty private starts using the same seven-day observation window.
// Classify from revision one so withdrawing a source can never move a linked
// draft into the baseline. Neither group proves someone saw a prompt.
export async function writingOutcomes(db: D1Database, now: number, group: "linked" | "direct" | "notes" = "linked") {
  const day = 86_400_000;
  const retainsPassage = (meta: string) => `EXISTS (SELECT 1 FROM json_each(${references(meta)}) ref
      WHERE ref.type='object' AND json_extract(ref.value,'$.link')=parent_doc
        AND json_extract(ref.value,'$.passage')=passage)`;
  const eligible = group === "notes" ? "initial_refs='[]'" : group === "direct"
    // Reader can create a blank page and attach the source on the next save.
    // Exclude those starts, even if someone unlinks the passage again later.
    ? `initial_refs='[]' AND ${references("d.frontmatter_json")}='[]'
       AND NOT EXISTS (SELECT 1 FROM document_versions h WHERE h.document_id=d.id
         AND julianday(h.saved_at)<=julianday(d.created_at)+7 AND ${references("h.frontmatter_json")} IS NOT '[]')`
    : `json_array_length(initial_refs)=1
      AND EXISTS (SELECT 1 ${eligibleMarks} AND h.document_id=parent_doc AND h.id=passage)
      AND ${retainsPassage("d.live_meta")} AND ${retainsPassage("d.frontmatter_json")}`;
  const { results } = await db
    .prepare(
      `
    WITH starts AS (
      SELECT d.id,d.created_at,d.updated_at,substr(d.body,1,12000) AS current_body,d.frontmatter_json,
        CASE WHEN d.version=1 THEN d.body ELSE v.body END AS first_body,
        CASE WHEN d.version=1 THEN d.frontmatter_json ELSE v.frontmatter_json END AS first_meta
      FROM documents d LEFT JOIN document_versions v ON v.document_id=d.id AND v.version=1
      WHERE ${group === "notes" ? writingNote : privateDraft} AND d.source IS NULL
        AND julianday(d.created_at) BETWEEN julianday(?) AND julianday(?)
    ), valid AS (
      SELECT id,created_at,updated_at,current_body,frontmatter_json,${references("first_meta")} AS initial_refs
      FROM starts WHERE first_body=?
    ), cohort AS (
      SELECT *,json_extract(initial_refs,'$[0].link') AS parent_doc,
        json_extract(initial_refs,'$[0].passage') AS passage
      FROM valid
    ), cutoff AS (
      SELECT d.id,d.created_at,d.initial_refs,d.parent_doc,d.passage,d.frontmatter_json AS live_meta,
        CASE WHEN julianday(d.updated_at)<=julianday(d.created_at)+7 THEN d.current_body ELSE substr(v.body,1,12000) END AS body,
        CASE WHEN julianday(d.updated_at)<=julianday(d.created_at)+7 THEN d.frontmatter_json ELSE v.frontmatter_json END AS frontmatter_json
      FROM cohort d LEFT JOIN document_versions v ON v.document_id=d.id AND v.version=(
        SELECT max(version) FROM document_versions WHERE document_id=d.id AND julianday(saved_at)<=julianday(d.created_at)+7
      )
    )
    SELECT body,${linkedQuotes} FROM cutoff d WHERE ${eligible} ORDER BY created_at DESC,id LIMIT 101`,
    )
    .bind(new Date(now - 35 * day).toISOString(), new Date(now - 7 * day).toISOString(), "# Untitled\n\n")
    .all<WritingSample>();
  const observed = results.slice(0, 100);
  const with_prose = observed.filter((row) => row.body && !imported(row.body) && words(prose(ownText(row))) > 0).length;
  return { observed: observed.length, with_prose, limited: results.length > 100 };
}
