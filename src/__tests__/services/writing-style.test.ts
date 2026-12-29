import { describe, expect, it } from "vitest";
import { authored, ownText, privateTerms, voice, writingOutcomes, writtenDraft, type WritingSample } from "../../services/writing-signal";
import { testD1 } from "../helpers/d1";

const piece = (i: number) => [
  `Why does line ${i} still matter? I spent half the morning trying to explain it in simpler language.`,
  "The short answer surprised me. I had mistaken what I remembered for what I had actually written.",
  "My old notebook was sitting on the shelf beside the kitchen window. I picked it up and started reading again.",
  "It took one quiet hour to find the missing example in my notes.",
].join("\n\n");
const samples = Array.from({ length: 5 }, (_, i) => piece(i));

describe("Private writing patterns", () => {
  it("weighs each piece once, with no phrases or source details in the profile", () => {
    const long = "What if every sentence were also a long question with an example?\n\n".repeat(55);
    expect(voice([...samples, long]).style).toEqual({
      samples: 6,
      short_sentences_pct: 43,
      questions_pct: 14,
      single_sentence_paragraphs_pct: 25,
    });
  });

  it("cannot reach the threshold with copies, borrowed prose, fragments, code or imports", () => {
    const quote = samples[4];
    expect(voice([...samples.slice(0, 4), samples[0], samples[0].replaceAll(" ", "  "),
      ownText({ body: quote, quoted: JSON.stringify([quote]) }),
      "Imported from a clipping\n" + quote, "From: The Observer\n" + quote,
      "“" + quote, "> " + quote.replaceAll("\n", "\n> "), "   ~~~\n" + quote,
      quote.split("\n").map((line) => "    " + line).join("\n"),
      quote.replaceAll(".", ""),
    ]).style).toBeUndefined();
  });

  it("withholds traits that vary widely across pieces", () => {
    const questions = samples.slice(0, 3).map((s, i) => s.replaceAll(".", "?") + " Another example " + i + "?");
    const profile = voice([...samples.slice(0, 3), ...questions]).style;
    expect(profile?.questions_pct).toBeNull();
    expect(profile?.short_sentences_pct).toBe(46);
  });

  it("keeps the same private corpus for voice and interest when devices recover, relink or import drafts", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const add = (id: string, body: string, title = id, source: string | null = null) => db.prepare(
      `INSERT INTO documents (id,kind,folder,title,slug,body,source,created_at,updated_at)
        VALUES (?,'writing','Writing',?,?,?,?,'2026-12-20','2026-12-20')`,
    ).run(id, title, id, "# " + title + "\n\n" + body, source);
    add("a", samples[0]);
    add("b", samples[0].toUpperCase().replaceAll(" ", "  ").replaceAll(".", "!"));
    add("c", samples[1], "Recovered words");
    add("d", samples[2], "Chapter (recovered)");
    add("e", samples[3], "Notes", "vault:Writing/Notes.md");
    add("f", samples[4], "Paste", "capture:paste");
    add("g", samples[3], "Post", "post:10");
    add("h", samples[2], "Post", "post:12");
    add("i", samples[1]);
    add("j", samples[2]);
    db.exec(`
      UPDATE documents SET kind='note' WHERE id IN ('a','c','d');
      INSERT INTO posts (id,slug,title,published_at) VALUES (10,'test','Test','2026-12-20');
      UPDATE documents SET visibility='public',status='published',post_id=10 WHERE id IN ('g','h');
      INSERT INTO document_versions (document_id,version,title,body,frontmatter_json,saved_at)
        VALUES ('i',1,'Original','','{"readingSources":[{"link":"a","passage":"h"}]}','2026-12-19');
      UPDATE documents SET version=2 WHERE id='i';
      UPDATE documents SET frontmatter_json='{"readingSources":[{"link":"  "}]}' WHERE id='j';
    `);
    const profile = async () => voice((await DB.prepare(authored).all<WritingSample>()).results.map(ownText));
    expect((await profile()).samples).toBe(2);
    expect((await privateTerms(DB)).drafts).toEqual([samples[0], samples[3]]);
    db.exec("UPDATE posts SET published_at=NULL");
    expect((await profile()).samples).toBe(1);
  });

  it("removes a plain passage after a smart punctuation and whitespace change", () => {
    const quoted = JSON.stringify(["I didn't expect to see a café."]);
    expect(ownText({ body: "I didn’t expect to\nsee a cafe\u0301.\n\nMy own words.", quoted })).toBe("My own words.");
  });

  it("does not count a contraction inside a quotation as new writing for any decision", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const now = "2026-12-20T14:00:00Z";
    const body = `# Untitled\n\n‘It’s good.\n\n${samples[0]}’`;
    db.prepare(`INSERT INTO documents (id,kind,title,slug,status,body,version,created_at,updated_at)
      VALUES ('draft','writing','Untitled','a','draft',?,2,?,?)`).run(body, now, now);
    db.prepare(`INSERT INTO document_versions (document_id,version,title,body,saved_at)
      VALUES ('draft',1,'Untitled',?,?)`).run("# Untitled\n\n", now);
    expect(voice([body]).samples).toBe(0);
    expect((await privateTerms(DB)).drafts).toEqual([]);
    expect(await writtenDraft(DB, Date.parse(now) + 1000, (s) => s.slice(0, 10))).toBeUndefined();
    expect(await writingOutcomes(DB, Date.parse(now) + 7 * 86400000, "direct"))
      .toEqual({ observed: 1, with_prose: 0, limited: false });
  });
});
