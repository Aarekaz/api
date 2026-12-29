/**
 * Reproduce a known-item lookup, with no uploads or saved snapshot.
 * Bundle with esbuild from api/ and run with API_TOKEN in the environment.
 * This measures literal recall in the eight highlight slots. Negative
 * controls combine unrelated terms that never occur together in a mark.
 * No journal or writing data is needed. Only aggregate counts leave memory.
 */
import type { Env } from "../src/types/env";
import { testD1 } from "../src/__tests__/helpers/d1";
import { askSources } from "../src/services/ask-sources";
import { evidenceWords } from "../src/services/discover/model";

async function list(path: string) {
  if (!process.env.API_TOKEN) throw new Error("Missing API_TOKEN");
  const response = await fetch("https://api.anuragd.me/v1/" + path, {
    headers: { Authorization: "Bearer " + process.env.API_TOKEN },
    redirect: "error",
  });
  if (!response.ok) throw new Error("Read failed with " + response.status);
  const data = await response.json();
  if (data.next_cursor || !Array.isArray(data.items)) throw new Error("Incomplete input");
  return data.items;
}

async function evaluate() {
  const [marks, links, books] = await Promise.all([
    list("highlights?limit=500"),
    list("links?limit=500"),
    list("books?limit=200"),
  ]);
  const { db, DB } = testD1({ migrations: "all" });
  const sql = (query: string, ...values: unknown[]) => db.prepare(query).run(...values);
  const titles = new Map<string, string>();
  for (const book of books) {
    sql(
      "INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES(?,?,'pdf','f',1,?,?,?)",
      book.id,
      book.title ?? "",
      book.id,
      book.added_at,
      book.updated_at,
    );
    titles.set("book:" + book.id, book.title ?? "");
  }
  for (const link of links) {
    if (link.visibility === "locked" || link.source?.startsWith("trail:")) continue;
    sql(
      "INSERT INTO documents(id,kind,title,slug,created_at,updated_at) VALUES(?,'link',?,?,?,?)",
      link.id,
      link.title ?? "",
      link.id,
      link.created_at,
      link.updated_at,
    );
    sql("INSERT INTO links(document_id,url) VALUES(?,?)", link.id, "https://example.org/" + link.id);
    titles.set(link.id, link.title ?? "");
  }
  const corpus = marks.filter((m) => titles.has(m.document_id));
  for (const m of corpus)
    sql(
      "INSERT INTO highlights(id,document_id,text,note,kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
      m.id,
      m.document_id,
      m.text,
      m.note ?? null,
      m.highlight_kind ?? "highlight",
      m.created_at,
      m.updated_at,
    );
  // Reproduce the shipped ranker on the same eligible marks, including
  // ties and SQLite's case folding. "old" remains the original API order.
  const baseline = db.prepare(`SELECT id FROM (
    SELECT id,created_at,max(
      (SELECT count(*) FROM json_each(?1) WHERE instr(lower(text),value)>0),
      (SELECT count(*) FROM json_each(?1) WHERE instr(lower(note),value)>0)
    ) AS hits FROM highlights
  ) WHERE hits>0 ORDER BY hits DESC,created_at DESC,id LIMIT 8`);
  const ranked = (terms: string[]) => baseline.all(JSON.stringify(terms)) as { id: string }[];
  const lookup = async (question: string) => {
    const { highlights } = await askSources({ DB } as Env, question, false);
    for (const h of highlights)
      if (!corpus.some((r) => r.id === h.id && r.document_id === h.document_id)) throw new Error("Unknown source");
    return highlights;
  };
  const totals = () => ({
    tested: 0, insufficient: 0, oldFirst: 0, oldEight: 0, rankedFirst: 0, rankedEight: 0, first: 0, eight: 0,
    questionEight: 0, lost: 0,
  });
  const summary = { book: totals(), article: totals() };
  const mixed = { tested: 0, rankedEight: 0, eight: 0, lost: 0 };
  const keywords = new Set<string>();
  for (const m of corpus) {
    if ((m.highlight_kind ?? "highlight") !== "highlight") continue;
    const count = m.document_id.startsWith("book:") ? summary.book : summary.article;
    const terms = [...new Set(evidenceWords(m.text))].slice(0, 2);
    if (terms.length) {
      keywords.add(terms[0]);
      const title = titles.get(m.document_id) ?? "";
      const context = evidenceWords((m.note ?? "") + " " + title)
        .find((word) => !m.text.toLowerCase().includes(word));
      if (context) {
        const pair = [terms[0], context];
        const wasFound = ranked(pair).some((h) => h.id === m.id);
        mixed.tested++;
        if (wasFound) mixed.rankedEight++;
        if ((await lookup(pair.join(" "))).some((h) => h.id === m.id)) mixed.eight++;
        else if (wasFound) mixed.lost++;
      }
    }
    if (terms.length !== 2) {
      count.insufficient++;
      continue;
    }
    count.tested++;
    // Original Ask searched the full list for any match, in API order.
    const before = corpus
      .filter((h) => terms.some((t) => h.text.toLowerCase().includes(t) || h.note?.toLowerCase().includes(t)))
      .slice(0, 8);
    const live = ranked(terms);
    const highlights = await lookup(terms.join(" "));
    const question = await lookup("What did I highlight about " + terms.join(" ") + "?");
    if (before[0]?.id === m.id) count.oldFirst++;
    if (before.some((h) => h.id === m.id)) count.oldEight++;
    if (live[0]?.id === m.id) count.rankedFirst++;
    if (live.some((h) => h.id === m.id)) count.rankedEight++;
    if (highlights[0]?.id === m.id) count.first++;
    if (highlights.some((h) => h.id === m.id)) count.eight++;
    else if (live.some((h) => h.id === m.id)) count.lost++;
    if (question.some((h) => h.id === m.id)) count.questionEight++;
  }
  // Use unique, in-corpus clues. No made-up missing word or source IDs.
  const sparse = { tested: 0, sameRanking: 0, questionSameRanking: 0 };
  const missingPair = { tested: 0, rankedNonempty: 0, candidateNonempty: 0 };
  const words = [...keywords];
  const fields = corpus.map((h) => [h.text, h.note, titles.get(h.document_id)].join("\n").toLowerCase());
  for (const [index, word] of words.entries()) {
    const single = ranked([word]);
    if (!single.length) continue;
    const found = await lookup(word);
    const question = await lookup("What are my highlights about " + word + "?");
    sparse.tested++;
    if (single.length === found.length && single.every((row, i) => row.id === found[i].id)) sparse.sameRanking++;
    if (single.length === question.length && single.every((row, i) => row.id === question[i].id)) sparse.questionSameRanking++;
    const containing = fields.filter((text) => text.includes(word));
    const other = words.slice(index + 1).find((w) => !containing.some((text) => text.includes(w)));
    if (!other) continue;
    missingPair.tested++;
    if (ranked([word, other]).length) missingPair.rankedNonempty++;
    if ((await lookup(word + " " + other)).length) missingPair.candidateNonempty++;
  }
  db.close();
  console.log(JSON.stringify({ marks: corpus.length, excluded: marks.length - corpus.length, ...summary, sparse, mixed, missingPair }));
}
evaluate().catch(() => {
  console.error("Check the owner token, connectivity and completeness of the snapshot.");
  process.exitCode = 1;
});
