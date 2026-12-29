import type { Env } from "../types/env";
import { searchStatement } from "./documents";

// Web sends keywords. For a full question, keep words such as "I" and
// "in" from counting as independent clues in unrelated passages.
const framing = new Set(
  ("a all an and about are at can could did do does find for from have how i in is it me my of on the to was " +
    "what when where which who why with write wrote written read highlight highlighted save saved show tell").split(" "),
);

function lookupTerms(q: string) {
  let words = q.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (/\?$|^(what|how|when|where|which|who|why|show|find|tell)\s/i.test(q)) {
    const topic = words.map((word) => word.replace(/^[“"(]+|[”"?!.,:;)]+$/g, ""))
      .filter((word) => word && !framing.has(word));
    if (topic.length) words = topic;
  }
  // "What are my highlights about X?" arrives as "highlights X" on web.
  if (words.length > 1 && /^(highlights|notes|passages|quotes)$/.test(words[0])) words.shift();
  return [...new Set(words)].slice(0, 8);
}

// Unlike automatic recommendations, direct lookup can find something the
// owner disliked, a bookmark, or a note. Return only the matching part.
// Binding one JSON array keeps every search term literal, including % and _.
export async function askSources(env: Env, q: string, journal: boolean) {
  const terms = lookupTerms(q);
  // One clue must be in the quote or note. A second may be in the
  // source title, but a title alone must never return every passage.
  const minimum = terms.length > 1 ? 2 : 1;
  const matches = (field: string) => `(SELECT count(*) FROM json_each(?1) WHERE instr(lower(${field}),value)>0)`;
  const context = matches("coalesce(text,'') || ' ' || coalesce(note,'') || ' ' || coalesce(title,'')");
  const excerpt = (value: unknown) => {
    const text = String(value ?? "");
    if (text.length <= 180) return text;
    const lower = text.toLowerCase();
    const offset = Math.min(...terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0));
    const start = Number.isFinite(offset) ? Math.max(0, offset - 60) : 0;
    return (start ? "…" : "") + text.slice(start, start + 180) + (start + 180 < text.length ? "…" : "");
  };
  const args = JSON.stringify(terms);
  const [documents, marks, links] = await env.DB.batch<Record<string, unknown>>([
    searchStatement(env, terms.join(" "), 12, { journal }),
    env.DB.prepare(
      `SELECT id,document_id,title,highlight_kind,
        CASE WHEN words >= thoughts THEN text ELSE note END AS text, thoughts>words AS annotation FROM (
      SELECT h.id,h.document_id,h.text,h.note,coalesce(d.title,b.title) AS title,h.created_at,
        coalesce(h.kind,'highlight') AS highlight_kind,${matches("h.text")} AS words,${matches("h.note")} AS thoughts
      FROM highlights h
      LEFT JOIN documents d ON h.document_id=d.id AND d.deleted_at IS NULL AND d.visibility!='locked'
        AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
        AND d.kind='link'
      LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id=substr(h.document_id,6) AND b.deleted_at IS NULL
      WHERE h.deleted_at IS NULL AND (d.id IS NOT NULL OR b.id IS NOT NULL)
    ) WHERE words+thoughts>0 AND (?2=1 OR ${context}>=2)
      ORDER BY max(words,thoughts) DESC,created_at DESC,id LIMIT 8`,
    ).bind(args, minimum),
    env.DB.prepare(
      `SELECT id,title,site,excerpt FROM (
      SELECT d.id,d.title,l.site,coalesce(l.excerpt,'') AS excerpt,d.updated_at,
        ${matches("d.title || ' ' || coalesce(l.site,'') || ' ' || coalesce(l.excerpt,'')")} AS hits
      FROM links l JOIN documents d ON d.id=l.document_id
      WHERE d.kind='link' AND d.deleted_at IS NULL AND d.visibility!='locked'
        AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
    ) WHERE hits>=?2 ORDER BY hits DESC,updated_at DESC,id LIMIT 8`,
    ).bind(args, minimum),
  ]);
  return {
    results: documents.results.map(({ id, kind, title, folder, updated_at, happened_at, snippet }) => ({
      id,
      kind,
      title,
      folder,
      date: happened_at ?? updated_at,
      snippet,
    })),
    highlights: marks.results.map((r) => ({ ...r, text: excerpt(r.text), annotation: !!r.annotation })),
    links: links.results.map((r) => ({ ...r, excerpt: excerpt(r.excerpt) })),
  };
}
