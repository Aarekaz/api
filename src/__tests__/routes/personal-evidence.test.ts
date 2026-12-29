import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { requireAuth } from "../../middleware/auth";
import intelligence from "../../routes/intelligence";
import { searchDocuments } from "../../services/documents";
import { recommend } from "../../services/discover/model";
import { privateTerms, recentPassage, writingOutcomes, writtenDraft } from "../../services/writing-signal";
import type { Env } from "../../types/env";
import { testD1 } from "../helpers/d1";

const path = "writing/d?version=2";
const essay = "My notes on street photography and the golden hour.";
const quote = "The light you notice in street photography changes how a city feels.";
const time = "2026-12-01T14:00:00Z";
function setup() {
  const { db, DB } = testD1({ migrations: "all" });
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  const page = (id: string, kind: string, text: string) =>
    run(
      `INSERT INTO documents (id,kind,slug,title,body,status,version,created_at,updated_at) VALUES(?,?,?,?,?,'draft',2,?,?)`,
      id,
      kind,
      id,
      id,
      text,
      time,
      time,
    );
  const highlight = (id: string, parent: string, text: string) =>
    run(
      "INSERT INTO highlights (id,document_id,text,created_at,updated_at,note) VALUES(?,?,?,?,?,?)",
      id,
      parent,
      text,
      time,
      time,
      "private annotation",
    );
  page("d", "writing", essay);
  page("a", "link", "a test");
  run("INSERT INTO links(document_id,url,excerpt) VALUES('a','https://example.org/article','light meter')");
  highlight("ha", "a", quote);
  run(
    "INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('b','Light','pdf','f',1,'xyz',?,?)",
    time,
    time,
  );
  highlight("hb", "book:b", "Examples from street photography illustrate surprising effects.");
  const model = vi.fn();
  const env = { DB, API_TOKEN: "owner", SITE_TOKEN: "site", AI: { run: model } } as unknown as Env;
  const api = new Hono<{ Bindings: Env }>();
  api.use("/v1/*", requireAuth);
  api.route("/v1/intelligence", intelligence);
  const request = (url = path, data?: unknown, token = "owner") =>
    api.request(
      "/v1/intelligence/" + url,
      {
        method: data ? "POST" : "GET",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
      env,
    );
  const items = async () => ((await (await request()).json()) as { items: { highlight_id: string }[] }).items;
  return { db, DB, env, request, items, run, model, page, highlight };
}

describe("Source-grounded suggestions", () => {
  it("requires two uncommon terms from the same record to attribute a Discover suggestion", () => {
    const pool = Array.from({ length: 16 }, (_, i) => ({
      id: String(i),
      site: String(i),
      url: "https://example.org/" + i,
      title: i === 15 ? "Typography and semantics" : "Sample",
      topic: "Design",
      minutes: 4,
      excerpt: "",
      published_at: null,
    }));
    const first = (drafts: string[]) =>
      recommend(pool, [], [], new Set(), Date.now(), undefined, 1, { enabled: true, drafts })[0];
    expect(first([]).id).toBe("0");
    expect(first(["Typography alone", "Semantics alone"])).toEqual(first([]));
    expect(first(["Typography with semantics"])).toMatchObject({ id: "15", reason: "Related to your writing" });
  });
  it("returns verifiable links for the saved revision, with no notes, network models or changes", async () => {
    const { request, db, model, highlight } = setup();
    highlight("duplicate", "a", quote);
    const changes = () => db.prepare("SELECT total_changes() AS n").get();
    const before = changes();
    const res = await request();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const json = (await res.json()) as { version: number; items: unknown[] };
    expect(json.version).toBe(2);
    expect(json.items).toHaveLength(2);
    expect(json.items).toContainEqual({
      document_id: "book:b",
      highlight_id: "hb",
      title: "Light",
      text: "Examples from street photography illustrate surprising effects.",
      matched_terms: ["street", "photography"],
      match_kind: "lexical",
    });
    expect(JSON.stringify(json)).not.toMatch(/annotation|golden|example.org/);
    expect(changes()).toEqual(before);
    expect(model).not.toHaveBeenCalled();
  });
  it("does not give a source to a stale, locked, public, imported, deleted, journal or unauthorized request", async () => {
    const { request, run } = setup();
    expect((await request(path, undefined, "site")).status).toBe(403);
    expect((await request("writing/d?version=1")).status).toBe(409);
    expect((await request("writing/d")).status).toBe(400);
    for (const change of [
      "visibility='locked'",
      "visibility='public'",
      "source='clip:123'",
      "post_id=3",
      "kind='journal'",
      "deleted_at='now'",
    ]) {
      run("UPDATE documents SET " + change + " WHERE id='d'");
      expect((await request()).status).toBe(404);
      run(
        "UPDATE documents SET visibility='private',kind='writing',source=NULL,post_id=NULL,deleted_at=NULL WHERE id='d'",
      );
    }
  });
  it("abstains on generic pairs, scattered terms, headings, code, imported or already quoted text", async () => {
    const { run, items } = setup();
    for (const body of [
      "Enough right someone truth comes itself.",
      "The street and photography.\n\nMy street\nPhotography is an art.",
      "street in my notebook.\n\nA photography project.",
      "# Street photography",
      "Source: testing\n" + essay,
      "> " + essay,
      "“" + essay + "”",
      "~~~\n" + essay + "\n~~~",
    ]) {
      run("UPDATE documents SET body=? WHERE id='d'", body);
      expect(await items()).toEqual([]);
    }
    run("UPDATE documents SET body=? WHERE id='d'", essay + "\n" + ".".repeat(13000) + quote);
    expect((await items()).map((i) => i.highlight_id)).toEqual(["hb"]);
  });
  it("never infers claimed sources, notes, bookmarks, missing parents or future marks", async () => {
    const { run, items, highlight } = setup();
    run(
      "UPDATE documents SET frontmatter_json=? WHERE id='d'",
      JSON.stringify({ readingSources: [{ link: "book:b", passage: "hb" }] }),
    );
    highlight("note", "a", quote);
    highlight("flag", "a", quote);
    run("UPDATE highlights SET kind=CASE WHEN id='note' THEN 'note' ELSE 'bookmark' END WHERE id IN ('note','flag')");
    run("UPDATE highlights SET created_at='2100-01-01' WHERE id='ha'");
    expect(await items()).toEqual([]);
    run("UPDATE documents SET frontmatter_json=NULL WHERE id='d'");
    run("UPDATE books SET deleted_at='2026-12-01'");
    run("UPDATE highlights SET created_at=? WHERE id='ha'", time);
    run("UPDATE documents SET visibility='locked' WHERE id='a'");
    expect(await items()).toEqual([]);
  });
  it("excludes dismissedSources from writing suggestions without disturbing writing metrics", async () => {
    const { run, items, DB } = setup();
    run(
      "UPDATE documents SET frontmatter_json=? WHERE id='d'",
      JSON.stringify({ dismissedSources: ["hb"] }),
    );
    expect((await items()).map((i) => i.highlight_id)).toEqual(["ha"]);
    expect((await privateTerms(DB)).drafts).toEqual([]); // draft body is <40 words, unaffected
    const outcomes = await writingOutcomes(DB, Date.parse(time) + 10 * 86400000, "direct");
    expect(outcomes.observed).toBe(0);
  });
  it("honors corrections across Writing, Today and Discover after the source ID changes", async () => {
    const { run, items, DB } = setup();
    run("UPDATE books SET deleted_at='2026-12-01'");
    run(`INSERT INTO discover_items (id,url,title,site,topic,excerpt,imported_at)
      VALUES ('x','https://www.example.org/article/?utm_source=test','article','example.org','Culture','',1)`);
    const vote = (action: string) =>
      run("INSERT INTO discover_feedback(event_id,item_id,action,created_at) VALUES(?,'x',?,1)", action, action);
    vote("less");
    vote("save");
    const now = Date.parse(time) + 60000;
    expect(await items()).toEqual([]);
    expect(await recentPassage(DB, now)).toBeNull();
    expect((await privateTerms(DB, now)).annotations).toEqual([]);
    vote("more");
    expect((await items()).map((i) => i.highlight_id)).toEqual(["ha"]);
    expect((await recentPassage(DB, now))?.highlight_id).toBe("ha");
    expect((await privateTerms(DB, now)).annotations).toEqual([quote]);
  });
});
describe("Ask source permissions", () => {
  it("keeps Journal out until requested, excludes locked rows even then, and leaves direct search alone", async () => {
    const { page, request, run, env, model } = setup();
    page("diary", "journal", "light journal-only");
    page("closed", "writing", "light locked-only");
    run("UPDATE documents SET visibility='locked' WHERE id IN ('closed','diary')");
    run(
      "UPDATE documents SET frontmatter_json=? WHERE id='diary'",
      JSON.stringify({ happened_at: "2024-08-02T11:00:00Z" }),
    );
    for (const journal of [undefined, true, false]) {
      const res = await request("ask", { q: "light", journal });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toContain("no-store");
      const data = await res.text();
      expect(data.includes("journal-only")).toBe(!!journal);
      expect(data.includes("2024-08-02")).toBe(!!journal);
      expect(data).not.toMatch(/locked-only|annotation":"private|private annotation/);
      expect(data).toContain("light meter");
      expect(data).toContain("ha");
    }
    expect((await searchDocuments(env, "light")).map((r) => r.id)).toContain("diary");
    expect((await request("ask", { q: "light", journal: "false" })).status).toBe(400);
    expect((await request("ask", { q: "light" }, "site")).status).toBe(403);
    expect(model).not.toHaveBeenCalled();
  });
  it("returns the actual matching note and excludes locked or deleted reading sources", async () => {
    const { request, run } = setup();
    run("UPDATE documents SET visibility='locked' WHERE id='a'");
    const res = await request("ask", { q: "annotation" });
    expect(((await res.json()) as { highlights: unknown[] }).highlights).toEqual([
      {
        id: "hb",
        document_id: "book:b",
        title: "Light",
        text: "private annotation",
        highlight_kind: "highlight",
        annotation: true,
      },
    ]);
    run("UPDATE books SET deleted_at='gone'");
    expect(await (await request("ask", { q: "annotation" })).json()).toEqual({
      results: [],
      highlights: [],
      links: [],
      books: [],
      photos: [],
      places: [],
      days: [],
      semantic_matches: 0,
    });
  });
});

describe("Reading to writing", () => {
  it("never learns copied prose as the owner's taste when its reference is lost", async () => {
    const { DB, run, items } = setup();
    const longQuote = quote.repeat(8);
    const reference = { link: "a", passage: "ha" };
    const replace = (refs: unknown[]) =>
      run("UPDATE documents SET frontmatter_json=? WHERE id='d'", JSON.stringify({ readingSources: refs }));
    const terms = async () => (await privateTerms(DB)).drafts;
    run("UPDATE documents SET body=? WHERE id='d'", longQuote + "\n\n" + essay);
    run("UPDATE highlights SET text=? WHERE id='ha'", longQuote);
    replace([reference]);
    expect(await terms()).toEqual([]);
    run("UPDATE highlights SET deleted_at='removed' WHERE id='ha'");
    expect(await terms()).toEqual([]);
    expect(await items()).toEqual([]);
    run("UPDATE highlights SET deleted_at=NULL WHERE id='ha'");
    run("UPDATE documents SET visibility='locked' WHERE id='a'");
    expect(await terms()).toEqual([]);
    replace([null, "malformed"]);
    expect(await terms()).toEqual([]);
    replace(Array(13).fill({ link: "a" }));
    expect(await terms()).toEqual([]);
    // A link to the whole article has no attributed passage to subtract.
    replace([{ link: "a" }]);
    expect(await terms()).toHaveLength(1);
  });

  it("accepts private Writing notes for speaking, keeping their seven-day outcomes separate from source drafts", async () => {
    const { DB, run, request } = setup();
    const now = Date.parse(time);
    const explain = () => writtenDraft(DB, now + 1000, (s) => s.slice(0, 10));
    const outcomes = () => writingOutcomes(DB, now + 7 * 86400000, "notes");
    run("INSERT INTO document_versions(document_id,version,title,body,saved_at) VALUES('d',1,'Untitled',?,?)", "# Untitled\n\n", time);
    run("UPDATE documents SET kind='note',folder='Writing',status=NULL WHERE id='d'");
    expect(await explain()).toEqual({ draft_id: "d", draft_version: 2 });
    expect(await outcomes()).toEqual({ observed: 1, with_prose: 1, limited: false });
    expect((await writingOutcomes(DB, now + 7 * 86400000, "direct")).observed).toBe(0);
    expect((await request()).status).toBe(404);
    for (const text of ["> A copied sentence.", "```\nlet x = 1\n```", "Source: imported\nSomeone else's words"]) {
      run("UPDATE documents SET body=? WHERE id='d'", text);
      expect(await explain()).toBeUndefined();
      expect((await outcomes()).with_prose).toBe(0);
    }
    run("UPDATE documents SET body=? WHERE id='d'", essay);
    for (const change of [
      "folder='Journal'", "folder='Writing/Archive'", "source='clip'", "status='draft'", "post_id=41",
      "visibility='locked'", "visibility='public'", "deleted_at='gone'", "frontmatter_json='{'",
      `frontmatter_json='{"readingSources":[{"link":"a","passage":"ha"}]}'`,
    ]) {
      run("SAVEPOINT invalid");
      run("UPDATE documents SET " + change + " WHERE id='d'");
      expect(await explain(), change).toBeUndefined();
      expect((await outcomes()).observed, change).toBe(0);
      run("ROLLBACK TO invalid");
      run("RELEASE invalid");
    }
  });

  it("requires the passage at cutoff and avoids prompting on a copied passage after unlink", async () => {
    const { DB, run } = setup();
    const at = (days: number) => Date.parse(time) + days * 86400000;
    const stamp = (days: number) => new Date(at(days)).toISOString();
    const ref = JSON.stringify({ readingSources: [{ link: "a", passage: "ha" }] });
    const save = (version: number, days: number, body: string, meta: string | null) =>
      run(`INSERT INTO document_versions(document_id,version,title,body,frontmatter_json,saved_at)
        VALUES('d',?,'Title',?,?,?)`, version, body, meta, stamp(days));
    save(1, 0, "# Untitled\n\n", ref);
    save(2, 2, quote, ref);
    run("UPDATE documents SET version=3,updated_at=?,body=?,frontmatter_json='{}' WHERE id='d'", stamp(2), quote);
    expect(await writtenDraft(DB, at(2), (s) => s.slice(0, 10))).toBeUndefined();
    save(3, 4, quote, "{}");
    run("UPDATE documents SET version=4,updated_at=?,frontmatter_json=? WHERE id='d'", stamp(8), ref);
    expect((await writingOutcomes(DB, at(10))).observed).toBe(0);
    // A blank Reader start can acquire its first link on the second save.
    run("UPDATE document_versions SET frontmatter_json=NULL WHERE version=1");
    expect((await writingOutcomes(DB, at(10), "direct")).observed).toBe(0);
    // A link added only after day seven must not rewrite the earlier outcome.
    run("UPDATE document_versions SET frontmatter_json=NULL WHERE version=2");
    expect(await writingOutcomes(DB, at(10), "direct")).toEqual({ observed: 1, with_prose: 1, limited: false });
  });

  it("compares like-for-like direct starts and never moves a withdrawn passage into the baseline", async () => {
    const { DB, run, page, request, model } = setup();
    const at = (days: number) => Date.parse(time) + days * 86400000;
    const linked = JSON.stringify({ readingSources: [{ link: "a", passage: "ha" }] });
    for (const [id, meta] of Object.entries({
      d: linked, direct: null, empty: "{}", list: '{"readingSources":[]}', invalid: "{",
      wrong: '{"readingSources":"bad"}', imported: null, locked: null, public: null, late: null, seeded: null,
    })) {
      if (id !== "d") page(id, "writing", id === "empty" ? "# Title\n\n" : essay);
      run(`INSERT INTO document_versions(document_id,version,title,body,frontmatter_json,saved_at)
        VALUES(?,1,'Title',?,?,?)`, id, id === "seeded" ? "Existing text" : "# Untitled\n\n", meta, time);
      run("UPDATE documents SET frontmatter_json=? WHERE id=?", meta, id);
    }
    run("UPDATE documents SET source='import' WHERE id='imported'");
    run("UPDATE documents SET visibility=id WHERE id IN ('locked','public')");
    run("UPDATE documents SET updated_at=? WHERE id='late'", new Date(at(8)).toISOString());
    expect((await writingOutcomes(DB, at(6), "direct")).observed).toBe(0);
    const baseline = { observed: 4, with_prose: 2, limited: false };
    expect(await writingOutcomes(DB, at(10), "direct")).toEqual(baseline);
    expect((await writingOutcomes(DB, at(10))).observed).toBe(1);
    run("UPDATE documents SET frontmatter_json='{}' WHERE id='d'");
    const clock = vi.spyOn(Date, "now").mockReturnValue(at(10));
    try {
      const response = await request("results");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        arms: [], direct_writing: baseline, writing: { observed: 0, with_prose: 0, limited: false },
        writing_notes: { observed: 0, with_prose: 0, limited: false },
      });
      expect(model).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the last real edit through moves, without crediting the move or crossing a local midnight", async () => {
    const { DB, run } = setup();
    const local = (s: string) => new Date(Date.parse(s) - 5 * 3600000).toISOString().slice(0, 10);
    const at = (s: string) => writtenDraft(DB, Date.parse(s), local);
    const revision = (v: number, body: string, stamp: string) =>
      run("INSERT INTO document_versions(document_id,version,title,body,saved_at) VALUES('d',?,'Title',?,?)", v, body, stamp);
    revision(1, "# Untitled\n\n", "2026-12-31T16:00:00Z");
    revision(2, essay, "2027-01-01T04:15:00Z");
    run("UPDATE documents SET version=3,folder='New folder',updated_at='2027-01-01T04:40:00Z' WHERE id='d'");
    expect(await at("2027-01-01T04:45:00Z")).toEqual({ draft_id: "d", draft_version: 3 });
    revision(3, essay, "2027-01-01T04:40:00Z");
    run("UPDATE documents SET version=4,folder='Another folder',updated_at='2027-01-01T05:10:00Z' WHERE id='d'");
    expect(await at("2027-01-01T05:15:00Z")).toBeUndefined();
    // An incomplete history must not date an older edit using the latest timestamp.
    run("DELETE FROM document_versions WHERE version=2");
    expect(await at("2027-01-01T05:15:00Z")).toBeUndefined();
  });

  it("does not promote an older draft past newer writing just because its metadata changed", async () => {
    const { DB, run, page } = setup();
    const local = (s: string) => s.slice(0, 10);
    const at = () => writtenDraft(DB, Date.parse("2026-12-26T16:00:00Z"), local);
    page("newer", "writing", "Other original work");
    for (const [id, hour] of [["d", "10"], ["newer", "11"]]) {
      run("INSERT INTO document_versions(document_id,version,title,body,saved_at) SELECT id,1,title,body,? FROM documents WHERE id=?", `2026-12-26T${hour}:00:00Z`, id);
    }
    run("UPDATE documents SET updated_at='2026-12-26T14:00:00Z' WHERE id='d'");
    run("UPDATE documents SET updated_at='2026-12-26T13:00:00Z' WHERE id='newer'");
    expect(await at()).toEqual({ draft_id: "newer", draft_version: 2 });
    run("UPDATE documents SET visibility='locked' WHERE id='newer'");
    expect(await at()).toEqual({ draft_id: "d", draft_version: 2 });
    run("UPDATE documents SET deleted_at='gone' WHERE id='d'");
    expect(await at()).toBeUndefined();
  });

  it("distinguishes quotation-only starts, original edits, late writing and withdrawn links", async () => {
    const { run, DB, request } = setup();
    const ref = JSON.stringify({ readingSources: [{ link: "a", passage: "ha" }] });
    const day = 86400000;
    const stamp = (n: number) => new Date(Date.parse(time) + n * day).toISOString();
    const local = (s: string) => s.slice(0, 10);
    const at = (n: number) => writingOutcomes(DB, Date.parse(stamp(n)));
    const version = (v: number, body: string, days: number) =>
      run(
        "INSERT INTO document_versions(document_id,version,title,body,frontmatter_json,saved_at) VALUES('d',?,'Title',?,?,?)",
        v,
        body,
        ref,
        stamp(days),
      );
    const edit = (v: number, body: string, days: number) =>
      run(
        "UPDATE documents SET version=?,body=?,frontmatter_json=?,updated_at=? WHERE id='d'",
        v,
        body,
        ref,
        stamp(days),
      );
    version(1, "# Untitled\n\n", 0);
    const copied = "# Untitled\n\n" + quote.replace("street photography", "street\nphotography");
    edit(2, copied, 1);
    expect(await at(6)).toEqual({ observed: 0, with_prose: 0, limited: false });
    expect(await at(7)).toEqual({ observed: 1, with_prose: 0, limited: false });
    expect(await writtenDraft(DB, Date.parse(stamp(1)), local)).toBeUndefined();
    run("UPDATE highlights SET deleted_at='removed' WHERE id='ha'");
    expect(await writtenDraft(DB, Date.parse(stamp(1)), local)).toBeUndefined();
    run("UPDATE highlights SET deleted_at=NULL WHERE id='ha'");
    expect(((await (await request()).json()) as { items: unknown[] }).items).toEqual([]);
    version(2, copied, 1);
    edit(3, copied + "\n\n" + essay, 8);
    expect(await at(9)).toEqual({ observed: 1, with_prose: 0, limited: false });
    expect(await writtenDraft(DB, Date.parse(stamp(8)), local)).toEqual({ draft_id: "d", draft_version: 3 });
    edit(3, copied + "\n\n" + essay, 5);
    version(3, copied + "\n\n" + essay, 5);
    edit(4, "# Title\n\nNewer version", 10);
    expect(await at(12)).toEqual({ observed: 1, with_prose: 1, limited: false });
    expect(await at(36)).toEqual({ observed: 0, with_prose: 0, limited: false });
    run("UPDATE documents SET frontmatter_json='{}' WHERE id='d'");
    expect(await at(12)).toEqual({ observed: 0, with_prose: 0, limited: false });
    run("UPDATE documents SET frontmatter_json=? WHERE id='d'", ref);
    run("UPDATE highlights SET deleted_at='removed' WHERE id='ha'");
    expect((await at(12)).observed).toBe(0);
  });
});
