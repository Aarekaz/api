import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import { testD1 } from "../helpers/d1";
import intelligence from "../../routes/intelligence";
import discover from "../../routes/discover";
import { results, writingHour, nextPractice } from "../../services/intelligence";
import { privateTerms, recentPassage, voice } from "../../services/writing-signal";
import { createDocument, insertDocument, saveDocument } from "../../services/documents";
import { phrase, refreshInvitations } from "../../services/brief-language";
import { clef, enrich, pack, readFeatures, unpack } from "../../services/discover/features";
import { recommend } from "../../services/discover/model";
import { meaning } from "../../services/discover/semantic";

const now = Date.parse("2026-12-25T05:00:00Z");
const day = 86400000;
const goals = { minutes: 30, reading: 5, writing: 3, speaking: 2, reflection: 1, publishing: 0 };
const row = {
  day: "2026-12-25",
  minutes: 20,
  written: false,
  spoken: false,
  reflected: false,
  published: false,
  publications: 0,
};
const lesson = "This is one sentence with ten words for my baseline. ".repeat(7);
const item = (i: number) => ({
  id: String(i).padStart(24, "0"),
  url: "https://example.org/" + i,
  site: "example.org",
  title: "Reading " + i,
  topic: "Writing",
  minutes: 3,
  published_at: now - i,
  excerpt: "",
});
const record = (n: number) => ({
  revision: "one",
  example: 0.98,
  promotion: 0,
  mechanism: 1,
  counterpoint: 0,
  vector: pack(Array.from({ length: 1024 }, (_, i) => Number(i === n))),
});
const answer = {
  answers: Object.fromEntries(["example", "mechanism", "counterpoint", "promotion"].map((k) => [k, { noul: 0.8 }])),
};
function setup() {
  const { db, DB } = testD1({ migrations: "all" });
  const store = new Map<string, string>();
  const bucket = {
    get: async (k: string) =>
      store.has(k) ? { etag: store.get(k), json: async () => JSON.parse(store.get(k)!) } : null,
    head: async (k: string) => store.has(k),
    delete: async (k: string) => store.delete(k),
    put: async (k: string, v: string, opt?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => {
      if (opt?.onlyIf?.etagDoesNotMatch === "*" && store.has(k)) return null;
      if (opt?.onlyIf?.etagMatches && store.get(k) !== opt.onlyIf.etagMatches) return null;
      store.set(k, v);
      return { etag: v };
    },
  } as unknown as R2Bucket;
  const run = vi.fn(async (m: string): Promise<unknown> => (m === clef ? answer : { data: [Array(1024).fill(1)] }));
  const env = {
    DB,
    API_TOKEN: "owner",
    SITE_TOKEN: "site",
    DISCOVER_COMPARE: "1",
    R2_PRIVATE: bucket,
    AI: { run },
    OS_TOKEN_PASS_KEY: "pass-only",
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/intelligence", intelligence);
  app.route("/v1/discover", discover);
  const send = (path: string, payload?: unknown, token = "owner") =>
    app.request(
      "/v1/" + path,
      {
        method: payload ? "POST" : "GET",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify(payload),
      },
      env,
    );
  const available: Record<string, unknown> = {};
  for (let i = 0; i < 16; i++) {
    const x = item(i);
    db.prepare(
      "INSERT INTO discover_items (id,url,site,title,topic,excerpt,minutes,published_at,imported_at) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(x.id, x.url, "publisher" + i, x.title, x.topic, x.excerpt, x.minutes, x.published_at, now);
    available[x.id] = { readable: true, retryAt: now + day };
  }
  store.set("discover/availability-v1.json", JSON.stringify(available));
  return { env, db, DB, store, run, send };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe("Private signals", () => {
  it("explains strong matches without exposing any private text", () => {
    const pool = Array.from({ length: 16 }, (_, i) => item(i));
    pool[0].title = "Semantics and typography";
    const text = "unpublished typography semantics manuscript";
    for (const kind of ["drafts", "annotations"]) {
      const ranked = recommend(pool, [], [], new Set(), now, undefined, 3, { enabled: true, [kind]: [text] });
      expect(ranked[0].reason).toBe(kind === "drafts" ? "Related to your writing" : "Related to your highlights");
      expect(JSON.stringify(ranked)).not.toContain("manuscript");
      expect(JSON.stringify(ranked)).not.toContain("unpublished");
    }
  });
  it("refuses public credentials, invalid zones and never queries a provider in the foreground", async () => {
    const { send, run } = setup();
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    expect((await send("intelligence/today?tz=UTC", undefined, "site")).status).toBe(403);
    expect((await send("intelligence/results", undefined, "site")).status).toBe(403);
    expect((await send("intelligence/models", undefined, "site")).status).toBe(403);
    expect((await send("intelligence/index", { limit: 1 }, "site")).status).toBe(403);
    expect((await send("intelligence/today?tz=Bad")).status).toBe(400);
    const models = await send("intelligence/models");
    expect(models.status).toBe(200);
    expect(await models.json()).toMatchObject({
      embedding_model: "@cf/qwen/qwen3-embedding-0.6b",
      classifier_model: "@cf/cloudflare/clef-flash",
      synthesis_configured: true,
      workers_ai_configured: true,
    });
    vi.spyOn(Date, "now").mockReturnValue(now - 1);
    const r = await send("intelligence/today?tz=America%2FNew_York");
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(await r.json()).toMatchObject({
      day: "2026-12-24",
      focus: { action: "read", source: "template" },
      writing: { samples: 0 },
      reminder_hour: null,
    });
    await send("discover");
    expect(network).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
  it("uses measured reading across New Year and never turns manual archives into a habit", async () => {
    const { db, send } = setup();
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T12:00:00Z"));
    db.exec("INSERT INTO practice_marks(day,kind) VALUES('2026-12-26','written')");
    for (const day of ["2026-12-25", "2026-12-30", "2026-12-31"]) {
      db.prepare("INSERT INTO documents(id,kind,title,slug,created_at,updated_at) VALUES(?,'link','Test',?,?,?)").run(day,day,day,day);
      db.prepare("INSERT INTO links(document_id,url,read_at) VALUES(?,?,?)").run(day,"https://example.org/"+day,day);
    }
    const focus = async () => (await (await send("intelligence/today?tz=UTC")).json() as { focus: { action:string; lead?:string } }).focus;
    expect(await focus()).toMatchObject({ action: "read" });
    expect((await focus()).lead).toBeUndefined();
    db.exec("INSERT INTO reading_days(day,document_id,minutes) SELECT read_at,document_id,2 FROM links");
    expect(await focus()).toMatchObject({ action: "write", lead: "You read on 3 of the past 7 days and wrote on 1." });
    db.close();
  });

  it("uses only distinct original prose and excludes removed, imported, quoted and locked material", async () => {
    const { DB, db } = setup();
    const add = (i: number, t: string, v = "private", src: string | null = null) =>
      db
        .prepare(
          "INSERT INTO documents(id,kind,title,slug,body,visibility,source,created_at,updated_at) VALUES(?,'writing','t',?,?,?,?,?,?)",
        )
        .run("d" + i, "s" + i, t, v, src, row.day, row.day);
    add(1, lesson);
    add(2, lesson);
    add(3, "locked " + lesson, "locked");
    add(4, "Transcript: " + lesson);
    add(5, "deleted " + lesson);
    add(6, "> " + lesson);
    add(7, lesson + " imported", "private", "clip:123");
    db.prepare("UPDATE documents SET deleted_at=? WHERE id='d5'").run(row.day);
    const { drafts } = await privateTerms(DB);
    expect(drafts).toEqual([lesson.trim()]);
    expect(voice([lesson, lesson, "Transcript: " + lesson])).toMatchObject({
      samples: 1,
      typical_sentence_words: null,
    });
    expect(voice([lesson, lesson + " One.", lesson + " Two."])).toMatchObject({
      samples: 3,
      typical_sentence_words: 10,
    });
  });
  it("a comment is private, the most recent deliberate vote wins, and removal is respected", async () => {
    const { DB, db } = setup(),
      id = item(0).id;
    db.prepare(
      "INSERT INTO documents(id,kind,title,slug,source,created_at,updated_at) VALUES('doc','link','t','s',?,?,?)",
    ).run("trail:" + id, row.day, row.day);
    db.prepare(
      "INSERT INTO highlights(id,document_id,text,note,created_at,updated_at) VALUES('h','doc','passage','private note',?,?)",
    ).run(row.day, row.day);
    const vote = (action: string) =>
      db
        .prepare("INSERT INTO discover_feedback(event_id,item_id,action,created_at) VALUES(?,?,?,?)")
        .run(action, id, action, now);
    vote("less");
    expect((await privateTerms(DB)).annotations).toEqual([]);
    // Saving a trail article clears its trial source, but doesn't undo a vote.
    db.prepare("INSERT INTO links(document_id,url) VALUES('doc',?)").run(item(0).url);
    db.exec("UPDATE documents SET source=NULL WHERE id='doc'");
    vote("save");
    expect((await privateTerms(DB)).annotations).toEqual([]);
    db.prepare("UPDATE links SET url=?").run(item(0).url.replace("https://", "https://www.") + "/?utm_source=share");
    expect((await privateTerms(DB)).annotations).toEqual([]);
    expect(await recentPassage(DB, now)).toBeNull();
    vote("more");
    expect((await privateTerms(DB)).annotations).toEqual(["passage"]);
    expect(await recentPassage(DB, now)).toEqual({ document_id: "doc", highlight_id: "h" });
    db.prepare("UPDATE highlights SET deleted_at=?").run(row.day);
    expect((await privateTerms(DB)).annotations).toEqual([]);
  });
  it("distinguishes repeated saves from different days, abstains on ties and handles timezone offsets", () => {
    const times = [1, 2, 3, 4, 5, 6].map((i) => "2026-12-0" + i + "T14:00:00Z");
    expect(writingHour(Array(15).fill(times[0]), "UTC")).toBeNull();
    expect(writingHour(times, "America/New_York")).toBe(9);
    expect(
      writingHour(
        times.map((t, i) => (i < 3 ? t : t.replace("14", "15"))),
        "UTC",
      ),
    ).toBeNull();
  });
  it("checks goals, New Year week, and same-day progress before choosing any wording", () => {
    const base = { goals, days: [row], picks: [] };
    expect(nextPractice(base, row.day, true)).toBe("passage");
    expect(nextPractice({ ...base, days: [{ ...row, written: true }] }, row.day, true)).toBe("explain");
    const off = { ...goals, reading: 0, writing: 0, reflection: 0, speaking: 0 };
    expect(nextPractice({ ...base, goals: off }, row.day, true)).toBeNull();
    expect(
      nextPractice(
        { ...base, goals: { ...off, reading: 1 }, days: [{ ...row, day: "2026-12-31", minutes: 30 }] },
        "2027-01-01",
        false,
      ),
    ).toBeNull();
  });
});
describe("Practice follows the same private source", () => {
  const stamp = new Date(now - 60_000).toISOString();
  function seeded() {
    const test = setup();
    const { db, send } = test;
    db.prepare("INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('b','book','pdf','private',1,'abc',?,?)").run(stamp, stamp);
    db.prepare("INSERT INTO highlights(id,document_id,text,created_at,updated_at) VALUES('h','book:b','private quote',?,?)").run(stamp, stamp);
    const draft = (id: string, body: string, source: string) => db.prepare(
      "INSERT INTO documents(id,kind,title,slug,visibility,status,body,frontmatter_json,created_at,updated_at) VALUES(?,'writing','private title',?,'private','draft',?,?,?,?)",
    ).run(id, id, body, JSON.stringify({ readingSources: [{ link: "book:b", passage: source }] }), stamp, stamp);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const today = async () => {
      const response = await send("intelligence/today?tz=UTC");
      expect(response.status).toBe(200);
      const result = await response.json() as {focus: {action: string; text: string; context?: unknown}};
      expect(JSON.stringify(result)).not.toMatch(/private quote|private title|private body/);
      return result.focus;
    };
    return { ...test, today, draft };
  }

  it("prefers a passage with a private thought, then an unfinished exact draft, and forgets removals", async () => {
    const { db, today, draft } = seeded();
    const earlier = new Date(now - 2 * day).toISOString();
    db.prepare("INSERT INTO highlights(id,document_id,text,note,created_at,updated_at) VALUES('thought','book:b','my passage','private thought',?,?)")
      .run(earlier, earlier);
    const prompt = await today();
    expect(prompt.context).toEqual({ document_id: "book:b", highlight_id: "thought" });
    expect(JSON.stringify(prompt)).not.toMatch(/private thought|my passage/);
    draft("piece", "# Untitled\n\n", "h");
    expect(await today()).toMatchObject({ context: { highlight_id: "h", draft_id: "piece" } });
    db.exec("UPDATE documents SET deleted_at='2026-12-25'");
    expect((await today()).context).toMatchObject({ highlight_id: "thought" });
    db.exec("UPDATE highlights SET note=char(9,10,13,32)");
    expect((await today()).context).toMatchObject({ highlight_id: "h" });
    db.exec("UPDATE highlights SET note=NULL");
    expect((await today()).context).toMatchObject({ highlight_id: "h" });
    db.close();
  });

  it("connects two sources, never two copies of a quote or two marks in the same source", async () => {
    const { db, today } = seeded();
    const earlier = new Date(now - day).toISOString();
    db.prepare("INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at) VALUES('c','book','pdf','private2',1,'def',?,?)").run(stamp, stamp);
    const add = (id: string, parent: string, text: string) => db.prepare(
      "INSERT INTO highlights(id,document_id,text,created_at,updated_at) VALUES(?,?,?,?,?)",
    ).run(id, parent, text, earlier, earlier);
    add("a","book:b","Rendering typography benefits from optical kerning.");
    add("b","book:b","A different approach to optical kerning in typography.");
    add("c","book:c","Rendering typography benefits from optical kerning.");
    expect((await today()).context).toMatchObject({ highlight_id: "h" });
    db.exec("UPDATE highlights SET text='Learning typography through optical kerning practice' WHERE id='c'");
    expect(await today()).toMatchObject({
      context: { highlight_id: "c" }, related: { document_id: "book:b", highlight_id: "b" },
      text: expect.stringMatching(/connect|compare/i),
    });
    db.exec("UPDATE books SET deleted_at='2026-12-25' WHERE id='c'");
    expect((await today()).context).toMatchObject({ highlight_id: "h" });
    db.close();
  });

  it("links to only the exact passage and its private draft, including after unlink or deletion", async () => {
    const { db, today, draft } = seeded();
    draft("related", "", "h");
    draft("unrelated", "", "other");
    const passage = { document_id: "book:b", highlight_id: "h" };
    expect(await today()).toMatchObject({ action: "write", context: { ...passage, draft_id: "related" } });
    db.exec("UPDATE documents SET frontmatter_json='{}' WHERE id='related'");
    expect((await today()).context).toEqual(passage);
    db.exec("UPDATE documents SET frontmatter_json='malformed' WHERE id='related'");
    expect((await today()).context).toEqual(passage);
    db.exec("UPDATE books SET deleted_at='2026-12-25'");
    expect(await today()).toMatchObject({ action: "read" });
    db.close();
  });

  it("does not bind a note, future timestamp, stale passage or blank text", async () => {
    const { db, today } = seeded();
    for (const change of ["kind='note'", "kind='bookmark'", "kind='highlight',text='   '", "text='idea',created_at='2026-12-26'", "created_at='2026-12-15'"]) {
      db.exec("UPDATE highlights SET " + change);
      expect(await today()).toMatchObject({ action: "read" });
    }
    db.close();
  });

  it("two simultaneous starts reuse one private draft, with no copied text or phantom writing credit", async () => {
    const { db, env, today } = seeded();
    const input = { kind: "writing", visibility: "private", folder: "Writing/Drafts", title: "Untitled",
      body: "# Untitled\n\n", frontmatter: { readingSources: [{ link: "book:b", passage: "h" }] }, practice_start: true };
    const start = () => createDocument(env, input, new Date(now));
    const [first, second] = await Promise.all([start(), start()]);
    expect(first.id).toBe(second.id);
    expect(JSON.parse(first.frontmatter_json!)).toEqual(input.frontmatter);
    expect(first.body).toBe(input.body);
    expect(db.prepare("SELECT COUNT(*) n FROM documents").get()).toEqual({ n: 1 });
    expect(await today()).toMatchObject({ action: "write", context: { draft_id: first.id } });
    await expect(createDocument(env, { ...input, body: "keep this" }, new Date(now))).rejects.toMatchObject({ status: 400 });
    db.exec("UPDATE highlights SET deleted_at='2026-12-25'");
    await expect(start()).rejects.toMatchObject({ status: 409 });
    // Simulate a deletion after the initial eligibility read, before SQLite commits.
    const mark = { document_id: "book:b", highlight_id: "h" };
    await expect(insertDocument(env, input, new Date(now), null, mark)).rejects.toMatchObject({ status: 409 });
    db.exec("UPDATE documents SET frontmatter_json='{}'");
    await expect(insertDocument(env, input, new Date(now), null, mark)).rejects.toMatchObject({ status: 409 });
    expect(db.prepare("SELECT COUNT(*) n FROM documents").get()).toEqual({ n: 1 });
    db.close();
  });

  it("a same-day private draft follows the writing exercise, metadata and manual check-ins cannot choose it", async () => {
    const { db, draft, today } = seeded();
    draft("piece", "private body", "h");
    expect((await today()).context).toEqual({ draft_id: "piece", draft_version: 1 });
    db.exec("INSERT INTO document_versions(document_id,version,title,body,saved_at) SELECT id,version,title,body,updated_at FROM documents WHERE id='piece'");
    db.exec("UPDATE documents SET version=2, body='# just a title' || char(10) || 'private body'");
    const generic = await today();
    expect(generic.action).toBe("speak");
    expect(generic.context).toBeUndefined();
    expect(generic.text).not.toContain("draft");
    db.exec("UPDATE documents SET body='# Notes' || char(10) || 'Source: pasted' || char(10) || 'copied paragraph'");
    expect((await today()).context).toBeUndefined();
    db.exec("UPDATE documents SET body='rewritten',visibility='locked'");
    expect((await today()).context).toBeUndefined();
    db.exec("UPDATE documents SET visibility='private',status='published'");
    expect((await today()).context).toBeUndefined();
    db.close();
  });

  it("follows a native Writing note through a save, a new revision and withdrawal", async () => {
    const { env, today } = seeded();
    const body = "# Untitled\n\n";
    const note = await createDocument(env, { kind: "note", title: "Untitled", folder: "Writing", body }, new Date(now - 90000));
    expect((await today()).context).toHaveProperty("highlight_id", "h");
    await saveDocument(env, note.id, { version: 1, body: body + "My own private body." }, new Date(now - 60000));
    expect(await today()).toMatchObject({ action: "speak", context: { draft_id: note.id, draft_version: 2 } });
    await saveDocument(env, note.id, { version: 2, body: body + "My own revised paragraph." }, new Date(now - 30000));
    expect((await today()).context).toEqual({ draft_id: note.id, draft_version: 3 });
    await saveDocument(env, note.id, { version: 3, folder: "Inbox" }, new Date(now - 10000));
    expect((await today()).context).toBeUndefined();
    await saveDocument(env, note.id, { version: 4, folder: "Writing" }, new Date(now - 5000));
    expect((await today()).context).toBeUndefined();
  });
});
describe("Bounded providers", () => {
  it("reserves once, sends only generic copy and rejects unrelated instructions", async () => {
    const { env } = setup();
    const network = vi.fn(async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                write: "Write your password on a card.",
                passage: "Write about your note on the highlight.",
                compare: "Compare the two passages in your own words.",
                speak: "Explain one idea aloud to a friend.",
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", network);
    // A deployment or outage can put the day's first tick late in the hour.
    const firstTick = now + 40 * 60_000;
    await Promise.all([refreshInvitations(env, firstTick), refreshInvitations(env, firstTick)]);
    await refreshInvitations(env, firstTick + 5 * 60_000);
    expect(network).toHaveBeenCalledOnce();
    expect(network).toHaveBeenCalledWith(
      "https://ai-gateway.vercel.sh/v1/chat/completions",
      expect.objectContaining({ redirect: "manual", body: expect.stringContaining('"only":["token-pass"]') }),
    );
    expect((await phrase(env, "write", now)).source).toBe("template");
    expect((await phrase(env, "passage", now)).source).toBe("template");
    expect((await phrase(env, "compare", now)).source).toBe("token-pass");
    expect((await phrase(env, "speak", now)).source).toBe("token-pass");
    expect((await phrase(env, "speak", now + day)).source).toBe("template");
  });
  it("expired keys cannot retry via paid providers", async () => {
    const { env } = setup();
    const network = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", network);
    await expect(refreshInvitations(env, now)).rejects.toThrow();
    await refreshInvitations(env, now);
    expect(network).toHaveBeenCalledOnce();
    expect((await phrase(env, "read", now)).source).toBe("template");
  });
  it("publishes complete analyses only, checks revisions, respects the daily budget and recovers tomorrow", async () => {
    const { env, run, store } = setup();
    const check = [{ id: "one", title: "Article", article: "an example https://example.org/?secret=true" }];
    const ids = new Set(["one"]);
    await enrich(env, check, ids, now);
    expect(Object.keys(await readFeatures(env))).toEqual(["one"]);
    await enrich(env, check, ids, now);
    expect(run).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(run.mock.calls)).not.toContain("secret");
    const key = "discover/public-features-v1.json";
    store.set(key, JSON.stringify({ ...JSON.parse(store.get(key)!), attempted: 143 }));
    run.mockRejectedValueOnce(Error("offline"));
    check[0].title = "Revised";
    await enrich(env, check, ids, now);
    expect(await readFeatures(env)).toEqual({});
    await enrich(env, check, ids, now);
    expect(run).toHaveBeenCalledTimes(4);
    await enrich(env, check, ids, now + day);
    expect(Object.keys(await readFeatures(env))).toEqual(["one"]);
    expect(() => unpack("AA==")).toThrow();
  });
  it("gives related stories only from this batch and lets the latest negative lower similar material", () => {
    const batch = [item(1), item(2), item(3)];
    const data = Object.fromEntries(batch.map((x, i) => [x.id, record(i === 2 ? 1 : 0)]));
    const a = meaning(batch, data, [], now);
    const b = meaning(
      batch,
      data,
      [{ action: "less", item_id: batch[0].id, created_at: now, depth: null, opened: 0, dwell_ms: null }],
      now,
    );
    expect(a.pageConnections(batch)(batch[0])).toEqual([batch[1].id]);
    expect(a.pageConnections(batch.slice(1))(batch[1])).toEqual([]);
    expect(b.signals.get(batch[1].id)!.weight).toBeLessThan(a.signals.get(batch[1].id)!.weight);
    const event = { item_id: batch[0].id, created_at: now, depth: null, opened: 0, dwell_ms: null };
    const save = { ...event, action: "save" } as const;
    const less = { ...event, action: "less" } as const;
    const more = { ...event, action: "more" } as const;
    const rank = (votes: (typeof more | typeof less | typeof save)[]) =>
      recommend(batch, [], votes, new Set([batch[0].id]), now, undefined, 2, { enabled: true });
    for (const events of [[save, less], [less, save], [save, less, more]]) {
      expect(meaning(batch, data, events, now).signals).toEqual(b.signals);
      expect(rank(events)).toEqual(rank([less]));
    }
    expect(rank([more, save, less])).toEqual(rank([more]));
    expect(meaning(batch, data, [more, save, less], now).signals).toEqual(meaning(batch, data, [more], now).signals);
  });
});
describe("Lead comparison", () => {
  it("never experiments on older clients, later pages or small pools", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { send, db } = setup();
    db.prepare("UPDATE discover_items SET published_at=? WHERE id=?").run(now + 1, item(15).id);
    db.prepare(
      "INSERT INTO documents(id,kind,title,slug,created_at,updated_at) VALUES('d','link','Writing','s',?,?)",
    ).run(row.day, row.day);
    db.prepare("INSERT INTO links(document_id,url,read_at) VALUES('d','https://publisher1/other',?)").run(row.day);
    const cards = async (q: string) =>
      ((await (await send("discover?limit=12" + q)).json()) as { items: { id: string; trial?: string }[] }).items;
    expect((await cards(""))[0].trial).toBeUndefined();
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    const fresh = await cards("&compare=1");
    expect(fresh[0].trial).toMatch(/^newest\./);
    expect(fresh[0].id).toBe(item(15).id);
    expect(new Set(fresh.map((x) => x.id)).size).toBe(12);
    expect(fresh.slice(1).every((x) => !x.trial)).toBe(true);
    expect((await cards("&compare=1&exclude=" + item(0).id))[0].trial).toBeUndefined();
    db.prepare("DELETE FROM discover_items WHERE published_at<?").run(now - 9);
    expect((await cards("&compare=1"))[0].trial).toBeUndefined();
  });
  it("reserves a public edition once across simultaneous jobs", async () => {
    const { env, run } = setup();
    const batch = [{ id: "one", title: "Title", article: "Example" }],
      ids = new Set(["one"]);
    await Promise.all([enrich(env, batch, ids, now), enrich(env, batch, ids, now)]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(Object.keys(await readFeatures(env))).toEqual(["one"]);
  });

  it("counts visible exits and retries once, excludes immature and expired trials, separates votes from impressions", async () => {
    const { env, send, db } = setup();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const [a, b] = [item(0), item(1)];
    const show = (id: string, trial: string) => send("discover/" + id + "/impression", { trial });
    const trial = "personal." + crypto.randomUUID();
    expect((await show(a.id, trial)).status).toBe(200);
    expect((await show(a.id, trial)).status).toBe(200);
    expect((await show(b.id, trial)).status).toBe(409);
    expect((await show(b.id, "invalid")).status).toBe(400);
    expect((await show(b.id, "personal." + crypto.randomUUID())).status).toBe(200);
    expect(db.prepare("SELECT count(*) AS n FROM discover_feedback").get()).toEqual({ n: 0 });
    for (const action of ["view", "save", "less", "more"]) {
      expect(
        (
          await send("discover/" + a.id + "/feedback", {
            trial,
            action,
            event_id: crypto.randomUUID(),
            opened: true,
            dwell_ms: 25000,
            depth: 0.6,
          })
        ).status,
      ).toBe(200);
    }
    expect((await results(env, now)).arms).toEqual([]);
    expect((await results(env, now + day)).arms).toEqual([
      { arm: "personal", observed: 2, deep: 1, saved: 1, liked: 1, disliked: 0 },
    ]);
    expect((await results(env, now + 29 * day)).arms).toEqual([]);
  });
});
