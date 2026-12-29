import { afterEach, describe, expect, it, vi } from "vitest";
import intelligence from "../../routes/intelligence";
import type { Env } from "../../types/env";
import { clef, qwen } from "../../services/discover/features";
import { syncSemanticIndex } from "../../services/semantic-index";
import { testD1 } from "../helpers/d1";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

  it("indexes private library items semantically, enforces privacy exclusions, and synthesizes via Token Pass only", async () => {
    const { db, DB } = testD1({ migrations: "all" });
    try {
      const time = "2026-12-10T12:00:00Z";
      const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
      run("INSERT INTO documents(id,kind,title,slug,body,visibility,created_at,updated_at) VALUES('note-1','note','Quiet ambition','note-1','Choosing calm depth over frantic velocity.','private',?,?)", time, time);
      run("INSERT INTO documents(id,kind,title,slug,body,visibility,created_at,updated_at) VALUES('lock-1','note','Private lock','lock-1','Secret locked ambition manuscript.','locked',?,?)", time, time);
      run("INSERT INTO documents(id,kind,title,slug,body,visibility,source,created_at,updated_at) VALUES('trail-1','link','Trail item','trail-1','Unsaved trial essay on ambition.','private','trail:xyz',?,?)", time, time);
      run("INSERT INTO documents(id,kind,title,slug,body,visibility,created_at,updated_at) VALUES('j-1','journal','Journal','j-1','Tonight I reflected on contentment and ambition.','locked',?,?)", time, time);
      run("INSERT INTO documents(id,kind,title,slug,body,visibility,created_at,updated_at) VALUES('link-1','link','Slow Craft','link-1','Working steadily without noise.','private',?,?)", time, time);
      run("INSERT INTO links(document_id,url,site,excerpt) VALUES('link-1','https://example.org/craft','example.org','Steady craft')");
      run("INSERT INTO books(id,title,author,format,file_key,file_size,sha256,added_at,updated_at) VALUES('book-1','Deep Work','Cal Newport','epub','b1',1,'sha1',?,?)", time, time);
      run("INSERT INTO highlights(id,document_id,text,note,kind,created_at,updated_at) VALUES('hl-1','book:book-1','Focus requires subtracting distraction.','My own take on focus','highlight',?,?)", time, time);
      run("INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES('bm-1','link-1','Bookmark on calm attention.','bookmark',?,?)", time, time);

      const basis = (dim: number) => Array.from({ length: 1024 }, (_, i) => (i === dim ? 1 : 0));
      const aiRun = vi.fn(async (model: string, input: Record<string, unknown>): Promise<unknown> => {
        if (model === clef) {
          return {
            answers: {
              example: { noul: 0.7 },
              mechanism: { noul: 0.8 },
              counterpoint: { noul: 0.4 },
              reflection: { noul: 0.9 },
            },
          };
        }
        expect(model).toBe(qwen);
        const text = String((input.text as string[])?.[0] ?? "").toLowerCase();
        // Zero shared words between query "serene aspiration" and stored texts: both map to dim 0.
        if (text.includes("serene") || text.includes("ambition") || text.includes("craft") || text.includes("focus") || text.includes("attention") || text.includes("deep work")) {
          return { data: [basis(0)] };
        }
        return { data: [basis(1)] };
      });

      const env = { DB, AI: { run: aiRun }, OS_TOKEN_PASS_KEY: "tp-test" } as unknown as Env;
      const first = await syncSemanticIndex(env, { limit: 20, classify: true, now: Date.parse(time) });
      expect(first.indexed).toBe(6); // note-1, j-1, link-1, book-1, hl-1, bm-1 (excludes lock-1 and trail-1)
      expect(first.remaining).toBe(0);
      expect(first.classified).toBeGreaterThan(0);

      // Re-running with unchanged content skips re-embedding.
      const callsBefore = aiRun.mock.calls.length;
      const second = await syncSemanticIndex(env, { limit: 20, classify: true, now: Date.parse(time) });
      expect(second.indexed).toBe(0);
      expect(aiRun.mock.calls.length).toBe(callsBefore);

      // Locking note-1 prunes it on next sync.
      run("UPDATE documents SET visibility='locked' WHERE id='note-1'");
      const pruned = await syncSemanticIndex(env, { limit: 20, classify: true, now: Date.parse(time) });
      expect(pruned.pruned).toBe(1);
      run("UPDATE documents SET visibility='private' WHERE id='note-1'");
      await syncSemanticIndex(env, { limit: 20, classify: true, now: Date.parse(time) });

      // Synthesize answer via Vercel AI Gateway (Token Pass only), journal excluded when false.
      const fetchMock = vi.fn(async () =>
        Response.json({
          choices: [{ message: { content: "You value calm depth [1] and highlighted subtracting distraction [2]." } }],
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const res = await intelligence.request("/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "serene aspiration", journal: false, synthesize: true }),
      }, env);
      expect(res.status).toBe(200);
      const data = await res.json() as {
        results: { id: string }[];
        highlights: { id: string }[];
        books: { id: string }[];
        semantic_matches: number;
        answer: { text: string; provider: string; citations: { index: number }[] } | null;
      };
      expect(data.semantic_matches).toBeGreaterThan(0);
      expect(data.results.map((r) => r.id)).toContain("note-1");
      expect(data.results.map((r) => r.id)).not.toContain("j-1");
      expect(data.results.map((r) => r.id)).not.toContain("lock-1");
      expect(data.highlights.map((h) => h.id)).toEqual(expect.arrayContaining(["hl-1", "bm-1"]));
      expect(data.books.map((b) => b.id)).toContain("book-1");
      expect(data.answer?.provider).toBe("token-pass");
      expect(data.answer?.citations.map((c) => c.index)).toEqual([1, 2]);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://ai-gateway.vercel.sh/v1/chat/completions",
        expect.objectContaining({ redirect: "manual", body: expect.stringContaining('"only":["token-pass"]') }),
      );
      const sentBody = String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body);
      expect(sentBody).not.toContain("Secret locked");
      expect(sentBody).not.toContain("contentment and ambition");

      // With journal: true, j-1 is allowed.
      const withJournal = await intelligence.request("/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "serene aspiration", journal: true, synthesize: false }),
      }, env);
      const jData = await withJournal.json() as { results: { id: string }[] };
      expect(jData.results.map((r) => r.id)).toContain("j-1");

      // Gateway error degrades gracefully to answer: null without failing Ask.
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
      const degraded = await intelligence.request("/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "serene aspiration", journal: false, synthesize: true }),
      }, env);
      expect(degraded.status).toBe(200);
      expect(((await degraded.json()) as { answer: unknown }).answer).toBeNull();
    } finally {
      db.close();
    }
  });

  it("returns semantic writing passage matches without lexical overlap while respecting dismissedSources and less votes", async () => {
    const { db, DB } = testD1({ migrations: "all" });
    try {
      const time = "2026-12-10T12:00:00Z";
      const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
      run(
        "INSERT INTO documents(id,kind,title,slug,body,visibility,status,version,created_at,updated_at) VALUES('draft-1','writing','Slow Living','draft-1','A quiet meditation on serene aspiration and deliberate living.','private','draft',1,?,?)",
        time, time,
      );
      run("INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('b1','Calm Book','epub','f1',1,'s1',?,?)", time, time);
      run("INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('b2','Dismissed Book','epub','f2',1,'s2',?,?)", time, time);
      run(
        "INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES('h-sem','book:b1','Restoring balance demands patience and cutting noise.','highlight',?,?)",
        time, time,
      );
      run(
        "INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES('h-dis','book:b2','Patience unlocks steady creative endurance over years.','highlight',?,?)",
        time, time,
      );

      const basis = (dim: number) => Array.from({ length: 1024 }, (_, i) => (i === dim ? 1 : 0));
      const env = {
        DB,
        AI: {
          run: vi.fn(async (model: string): Promise<unknown> =>
            model === clef
              ? { answers: { example: { noul: 0.5 }, mechanism: { noul: 0.5 }, counterpoint: { noul: 0.5 }, reflection: { noul: 0.5 } } }
              : { data: [basis(0)] },
          ),
        },
      } as unknown as Env;

      await syncSemanticIndex(env, { limit: 20, classify: false, now: Date.parse(time) });

      const first = await intelligence.request("/writing/draft-1?version=1", undefined, env);
      expect(first.status).toBe(200);
      const body1 = await first.json() as {
        version: number;
        items: { highlight_id: string; match_kind: string; matched_terms: string[]; similarity?: number }[];
      };
      expect(body1.items.map((i) => i.highlight_id)).toEqual(expect.arrayContaining(["h-sem", "h-dis"]));
      expect(body1.items.every((i) => i.match_kind === "semantic" && i.matched_terms.length === 0 && (i.similarity ?? 0) >= 0.5)).toBe(true);

      // Dismiss h-dis and verify it drops from semantic suggestions too.
      run(
        "UPDATE documents SET frontmatter_json=? WHERE id='draft-1'",
        JSON.stringify({ dismissedSources: ["h-dis"] }),
      );
      const afterDismiss = await intelligence.request("/writing/draft-1?version=1", undefined, env);
      const body2 = await afterDismiss.json() as { items: { highlight_id: string }[] };
      expect(body2.items.map((i) => i.highlight_id)).toEqual(["h-sem"]);
    } finally {
      db.close();
    }
  });
});
