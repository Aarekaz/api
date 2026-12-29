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

  it("answers the lighthouse cross-space recall query and enforces journal/locked/trail exclusions", async () => {
    const { db, DB } = testD1({ migrations: "all" });
    try {
      const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
      const day = "2026-06-14";
      run(
        "INSERT INTO photos(title,location,description,url,shot_at,created_at) VALUES(?,?,?,?,?,?)",
        "Point Bonita Lighthouse", "San Francisco, CA", "Fog rolling under the bridge", "https://media.example/lh.jpg",
        `${day}T14:00:00-07:00`, "2026-07-01T12:00:00Z",
      );
      run(
        "INSERT INTO photos(title,location,description,url,shot_at,created_at) VALUES(?,?,?,?,?,?)",
        "Undated lighthouse", "San Francisco, CA", "No shot_at stored", "https://media.example/lh2.jpg",
        null, "2026-08-01T12:00:00Z",
      );
      run(
        "INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('b1','The Foggy Coast','epub','f1',1,'h1',?,?)",
        `${day}T10:00:00Z`, `${day}T10:00:00Z`,
      );
      run(
        "INSERT INTO book_sessions(id,book_id,started_at,ended_at,created_at) VALUES('s1','b1',?,?,?)",
        `${day}T18:00:00Z`, `${day}T18:30:00Z`, `${day}T18:30:00Z`,
      );
      run(
        "INSERT INTO documents(id,kind,title,slug,visibility,source,created_at,updated_at) VALUES('pub-link','link','Public Coast','pub-link','private',NULL,?,?)",
        `${day}T12:00:00Z`, `${day}T12:00:00Z`,
      );
      run("INSERT INTO links(document_id,url,excerpt) VALUES('pub-link','https://example.org/coast','Tides')");
      run(
        "INSERT INTO documents(id,kind,title,slug,visibility,source,created_at,updated_at) VALUES('lock-link','link','Locked Link','lock-link','locked',NULL,?,?)",
        `${day}T12:00:00Z`, `${day}T12:00:00Z`,
      );
      run("INSERT INTO links(document_id,url,excerpt) VALUES('lock-link','https://example.org/locked','Secret')");
      run(
        "INSERT INTO documents(id,kind,title,slug,visibility,source,created_at,updated_at) VALUES('trail-link','link','Trail Copy','trail-link','private','trail:abc',?,?)",
        `${day}T12:00:00Z`, `${day}T12:00:00Z`,
      );
      run("INSERT INTO links(document_id,url,excerpt) VALUES('trail-link','https://example.org/trail','Trial')");
      run(
        "INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES('h-pub','pub-link','Hearing the coast before seeing it','highlight',?,?)",
        `${day}T20:00:00Z`, `${day}T20:00:00Z`,
      );
      run(
        "INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES('h-lock','lock-link','Secret passage','highlight',?,?)",
        `${day}T20:05:00Z`, `${day}T20:05:00Z`,
      );
      run(
        "INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES('h-trail','trail-link','Unsaved trail passage','highlight',?,?)",
        `${day}T20:10:00Z`, `${day}T20:10:00Z`,
      );
      run(
        "INSERT INTO documents(id,kind,title,slug,body,frontmatter_json,visibility,created_at,updated_at) VALUES('j1','journal','Journal','j1','Private foghorn reflection',?,'locked',?,?)",
        JSON.stringify({ happened_at: `${day}T21:00:00Z` }), `${day}T21:00:00Z`, `${day}T21:00:00Z`,
      );
      run(
        "INSERT INTO visits(latitude,longitude,arrived_at,place,city,country,source,source_key,created_at,local_date) VALUES(37.81,-122.53,?,'Point Bonita','San Francisco','US','ios','k1',?,?)",
        `${day}T21:00:00Z`, `${day}T21:00:00Z`, day,
      );

      const query = async (q: string, journal: boolean) => {
        const res = await intelligence.request("/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q, journal, tz: "America/Los_Angeles" }),
        }, { DB } as Env);
        expect(res.status).toBe(200);
        return await res.json() as {
          photos: { title: string | null; shot_at: string | null }[];
          places: { name: string; city: string | null; last_day: string | null; visits: number }[];
          days: { date: string; label: string; items: { kind: string; id: string }[] }[];
        };
      };

      const hidden = await query("What was I reading the day I took that lighthouse photo in San Francisco?", false);
      expect(hidden.photos.map((p) => p.title)).toContain("Point Bonita Lighthouse");
      expect(hidden.days.map((d) => d.date)).toEqual([day]); // undated photo must not invent 2026-08-01
      const hiddenKindsIds = hidden.days[0].items.map((i) => `${i.kind}:${i.id}`);
      expect(hiddenKindsIds).toContain("book:s1");
      expect(hiddenKindsIds).toContain("highlight:h-pub");
      expect(hiddenKindsIds.some((x) => x.startsWith("visit:"))).toBe(true);
      expect(hiddenKindsIds).not.toContain("journal:j1");
      expect(hiddenKindsIds).not.toContain("highlight:h-lock");
      expect(hiddenKindsIds).not.toContain("highlight:h-trail");
      expect(hidden.places).toEqual([{ name: "Point Bonita", city: "San Francisco", last_day: day, visits: 1 }]);

      const shown = await query("What was I reading the day I took that lighthouse photo in San Francisco?", true);
      expect(shown.days[0].items.map((i) => `${i.kind}:${i.id}`)).toContain("journal:j1");
      expect(shown.days[0].items.map((i) => `${i.kind}:${i.id}`)).not.toContain("highlight:h-lock");
      expect(shown.days[0].items.map((i) => `${i.kind}:${i.id}`)).not.toContain("highlight:h-trail");
    } finally {
      db.close();
    }
  });
});
