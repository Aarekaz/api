import { describe, expect, it } from "vitest";
import intelligence from "../../routes/intelligence";
import type { Env } from "../../types/env";
import { testD1 } from "../helpers/d1";

function fixture() {
  const { db, DB } = testD1({ migrations: "all" });
  const time = "2026-12-01T12:00:00Z";
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  run("INSERT INTO documents(id,kind,title,slug,created_at,updated_at) VALUES('a','link','Orchard plans','a',?,?)", time, time);
  run("INSERT INTO links(document_id,url,excerpt) VALUES('a','https://example.org/orchard','Which pears to grow')");
  run("INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('b','Farming','pdf','f',1,'xyz',?,?)", time, time);
  const mark = (id: string, parent: string, text: string, note: string | null = null) =>
    run("INSERT INTO highlights(id,document_id,text,note,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      id, parent, text, note, time, time);
  mark("fruit", "a", "The orchard is planted with pears.", "Orchard layout");
  mark("sky", "book:b", "Look up at the stars.", "Celestial navigation");
  const ask = async (q: string) => {
    const response = await intelligence.request("/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q }),
    }, { DB } as Env);
    expect(response.status).toBe(200);
    return await response.json() as { highlights: { id: string; text: string; annotation: boolean }[]; links: { id: string }[] };
  };
  return { db, ask, mark };
}

describe("Ask lookup", () => {
  it("does not fill empty results with unrelated single-word hits or count a repeated word twice", async () => {
    const { db, ask } = fixture();
    try {
      for (const query of ["celestial orchard", "orchard handbook", "orchard orchard handbook"]) {
        const results = await ask(query);
        expect(results.highlights).toEqual([]);
        expect(results.links).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  it("keeps sparse queries, literal punctuation and the right field when the match is in a private annotation", async () => {
    const { db, ask, mark } = fixture();
    try {
      mark("literal", "a", "Costs fell 5% in Q_2.");
      for (const query of ["5%", "Q_2", "5% Q_2"]) {
        expect((await ask(query)).highlights.map((r) => r.id)).toEqual(["literal"]);
      }
      for (const query of ["celestial", "celestial navigation", "What did I highlight about navigation?",
        "What are my highlights about navigation?", "highlights navigation", "find my notes on navigation"]) {
        expect((await ask(query)).highlights).toMatchObject([{ id: "sky", text: "Celestial navigation", annotation: true }]);
      }
    } finally {
      db.close();
    }
  });

  it("uses context from the same mark without returning a page of title-only hits", async () => {
    const { db, ask, mark } = fixture();
    try {
      mark("unrelated", "book:b", "An unrelated passage.");
      expect((await ask("stars navigation")).highlights.map((r) => r.id)).toEqual(["sky"]);
      expect((await ask("farming navigation")).highlights).toMatchObject([{ id: "sky", annotation: true }]);
      expect((await ask("farming")).highlights).toEqual([]);
      expect((await ask("orchard telescope")).highlights).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("accepts two clues in a longer question without requiring every word", async () => {
    const { db, ask, mark } = fixture();
    try {
      mark("partial", "a", "An orchard in winter");
      const results = await ask("Which pears can I grow in my orchard?");
      expect(results.highlights.map((r) => r.id)).toEqual(["fruit"]);
      expect(results.links.map((r) => r.id)).toEqual(["a"]);
    } finally {
      db.close();
    }
  });
});
