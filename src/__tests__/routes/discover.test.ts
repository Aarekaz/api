import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import { allMigrations, testD1 } from "../helpers/d1";
import discoverRoute from "../../routes/discover";
import linksRoute from "../../routes/links";
import documentsRoute, { searchRoute } from "../../routes/documents";
import siteRoute from "../../routes/site-reading";
import { pendingDocuments } from "../../services/backup";
import { listFeatured } from "../../routes/featured";
import { recommend, reward, type Impression, type Pick } from "../../services/discover/model";
import {
  feeds,
  ingest,
  parseFeed,
  readEssay,
  checkEditions,
  refreshDiscover,
  siteOf,
  trimIntro,
} from "../../services/discover/sources";

const now = Date.parse("2026-12-25T03:00:00Z");
const pages: Pick[] = ["Writing", "Writing", "Design", "Work", "Engineering", "Science", "Design", "Design"].map(
  (topic, n) => ({
    topic,
    id: String(n).padStart(24, "0"),
    title: "A " + topic + " essay " + n,
    minutes: 3,
    site: siteOf(feeds[n][0]),
    url: new URL("/essay", feeds[n][0]).href,
    excerpt: "A new essay",
    published_at: now,
  }),
);
function setup(migrations: "all" | string[] = "all") {
  const { db, DB } = testD1({ migrations });
  const env = { DB, API_TOKEN: "owner", SITE_TOKEN: "site" } as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/discover", discoverRoute);
  app.route("/v1/links", linksRoute);
  app.route("/v1/documents", documentsRoute);
  app.route("/v1/search", searchRoute);
  app.route("/v1/site", siteRoute);
  const get = async (path: string) =>
    (await app.request("/v1/" + path, { headers: { Authorization: "Bearer owner" } }, env)).json();
  const links = (path = "", payload?: unknown, method = payload ? "POST" : "GET") =>
    app.request("/v1/links" + path, {
      method,
      headers: { Authorization: "Bearer owner" },
      body: JSON.stringify(payload),
    }, env);
  const send = (path = "", payload?: unknown, token = "owner") =>
    app.request(
      "/v1/discover" + path,
      {
        method: payload ? "POST" : "GET",
        headers: token ? { Authorization: "Bearer " + token } : {},
        body: JSON.stringify(payload),
      },
      env,
    );
  for (const i of pages)
    db.prepare("INSERT INTO discover_items (id,url,site,title,topic,excerpt,minutes,published_at,imported_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
      i.id,
      i.url,
      i.site,
      i.title,
      i.topic,
      i.excerpt,
      i.minutes,
      now,
      now,
    );
  return { db, DB, env, send, links, get };
}
const event = (action: Impression["action"], n = 0): Impression => ({
  action,
  item_id: pages[n].id,
  dwell_ms: 700,
  opened: 0,
  depth: null,
  created_at: now,
});
const copy = "This publisher wrote an essay about learning to draw by hand and sketching landscapes. ".repeat(8);
const rss = `<rss><channel><item><link>https://www.henrikkarlsson.xyz/a?utm_medium=email#one</link>
  <title>How to draw &amp; think</title><description><![CDATA[<p>${copy}</p><script>bad()</script>]]></description></item>
  <item><link>https://example.com/other</link><title>Cross-site</title><description>${copy}</description></item>
  <item><link>https://henrikkarlsson.xyz/a</link><title>How to draw &amp; think</title><description>${copy}</description></item></channel></rss>`;
afterEach(() => vi.unstubAllGlobals());

describe("Discover", () => {
  it("restricts all routes to the owner and never captures on exposure", async () => {
    const { db, send } = setup();
    const item = "/" + pages[0].id;
    for (const path of ["", item, item + "/feedback", item + "/open", item + "/undo"]) {
      const payload = path.startsWith(item + "/") ? {} : undefined;
      expect((await send(path, payload, "")).status).toBe(401);
      expect((await send(path, payload, "site")).status).toBe(403);
    }
    const r = await send();
    expect(r.headers.get("Cache-Control")).toContain("no-store");
    const page = (await r.json()) as { items: Pick[] };
    expect(page.items).toHaveLength(4);
    for (const item of page.items) {
      const source = feeds.find(([url]) => siteOf(url) === item.site);
      expect(item).toHaveProperty("publisher", source?.[2]);
    }
    expect(new Set(page.items.map((i) => i.site)).size).toBe(4);
    expect(page.items[0]).not.toHaveProperty("seen");
    expect(db.prepare("SELECT * FROM links").all()).toHaveLength(0);
    expect(db.prepare("SELECT * FROM discover_feedback").all()).toHaveLength(0);
    await expect((await send("?exclude=" + pages.map((i) => i.id).join(","))).json()).resolves.toEqual({
      items: [],
      next_cursor: null,
    });
  });

  it("suppresses owned URLs and uses real reading progress, books and annotation counts without revealing text", async () => {
    const { db, send } = setup();
    db.exec(`INSERT INTO documents(id,kind,title,slug,created_at,updated_at) VALUES('a','link','Product design','a','2026','2026');
      INSERT INTO links(document_id,url) VALUES('a','https://henrikkarlsson.xyz/essay/?utm_source=newsletter');
      INSERT INTO link_reading(document_id,progress,note) VALUES('a',0.85,'secret');
      INSERT INTO books(id,title,format,file_key,file_size,sha256,progress,status,added_at,updated_at)
      VALUES('b','Interface design','epub','file',0,'book',1,'finished','2026','2026');
      INSERT INTO highlights(id,document_id,text,note,created_at,updated_at) VALUES('m','book:b','secret words','secret','2026','2026');`);
    const page = (await (await send()).json()) as { items: Pick[] };
    expect(page.items[0].topic).toBe("Design");
    expect(page.items.map((i) => i.id)).not.toContain(pages[0].id);
    expect(JSON.stringify(page)).not.toContain("secret");
  });

  it("retries safely, rejects conflicting IDs and malformed measurements and suppresses seen items", async () => {
    const { db, send } = setup();
    const path = "/" + pages[0].id + "/feedback";
    const payload = { action: "view", event_id: crypto.randomUUID(), dwell_ms: 3000, depth: 0.65, opened: true };
    for (const arg of [
      { depth: 1.2 },
      { dwell_ms: -5 },
      { event_id: "unbounded" },
      { title: "private" },
      { action: "publish" },
    ]) {
      expect((await send(path, { ...payload, ...arg })).status).toBe(400);
    }
    expect((await send("?exclude=" + Array(257).fill(pages[0].id).join(","))).status).toBe(400);
    expect((await send("/" + "f".repeat(24) + "/feedback", payload)).status).toBe(404);
    for (let n = 0; n < 2; n++) expect((await send(path, payload)).status).toBe(200);
    expect((await send(path, { ...payload, action: "less" })).status).toBe(409);
    expect(db.prepare("SELECT * FROM discover_feedback").all()).toHaveLength(1);
    expect(JSON.stringify(await (await send()).json())).not.toContain(pages[0].id);
    expect(db.prepare("SELECT * FROM links").all()).toHaveLength(0);
  });

  it("offers a longer trail without repeating early cards after the first 40", async () => {
    const { db, send } = setup();
    const add = db.prepare(`INSERT INTO discover_items (id,url,site,title,topic,excerpt,imported_at)
      VALUES(?,?,?,?,?,?,?)`);
    for (const [i, feed] of feeds.entries()) for (let n = 0; n < 4; n++) {
      add.run(String(100 + i * 4 + n).padStart(24, "0"), new URL("/story-" + n, feed[0]).href,
        siteOf(feed[0]), "Essay " + n, feed[1], copy, now);
    }
    const seen = new Set<string>();
    for (let n = 0; n < 6; n++) {
      const page = await (await send("?limit=12" + (n ? "&exclude=" + [...seen].join(",") : ""))).json() as { items: Pick[] };
      expect(page.items).toHaveLength(12);
      for (const item of page.items) seen.add(item.id);
      expect(seen.size).toBe(12 * (n + 1));
    }
    for (const bad of ["0", "2.5", "13", "abc"]) expect((await send("?limit=" + bad)).status).toBe(400);
  });

  it("scores active dwell against personal pace, caps glances and treats idle previews as neutral", () => {
    const view = { ...event("view"), dwell_ms: 3500 };
    expect(reward(view, 1000)).toBeGreaterThan(0);
    expect(reward(view, 8500)).toBeLessThan(0);
    expect(reward({ ...view, dwell_ms: 180000 }, 1000)).toBe(0);
    const deep = { ...view, opened: 1, dwell_ms: 30000, depth: 0.9 };
    expect(reward(deep, 1000)).toBeGreaterThan(reward({ ...deep, depth: 0.1 }, 1000));
    expect(reward(event("save"), 1000)).toBeGreaterThan(reward(deep, 1000));
  });

  it("responds to a change of mind and tries a distinct fourth subject", () => {
    const rank = (events: Impression[]) => recommend(pages, [], events, new Set(), now);
    const more = rank([event("view", 2), event("more", 2)]);
    expect(more[0].topic).toBe("Design");
    expect(more.slice(0, 3).map((i) => i.topic)).not.toContain(more[3].topic);
    const less = rank([event("less", 2), event("more", 2)]);
    expect(less[0].topic).not.toBe("Design");
    expect(rank([event("view", 2), event("view", 3), event("view", 4)])[0].reason).toBe("A different direction");
  });

  it("learns from sustained reading of a long article before halfway, without equating an archive with a read", async () => {
    const { db, send } = setup();
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO documents (id,kind,title,slug,created_at,updated_at)
      VALUES('one','link','Writing','one',?,?),('two','link','Design','two',?,?)`).run(stamp, stamp, stamp, stamp);
    db.prepare(`INSERT INTO links(document_id,url,read_at)
      VALUES('one','https://example.org/one',?),('two','https://example.org/two',NULL)`).run(stamp);
    db.prepare("INSERT INTO link_reading(document_id,progress,progress_updated_at) VALUES('two',0.08,?)").run(stamp);
    const report = db.prepare("INSERT INTO reading_reports VALUES('two',?,date(?),30,?)");
    const lead = async () => ((await (await send()).json()) as { items: Pick[] }).items[0].topic;
    report.run("first", stamp, stamp);
    expect(await lead()).toBe("Writing");
    report.run("second", stamp, stamp);
    expect(await lead()).toBe("Design");
    db.prepare("UPDATE documents SET source=? WHERE id='two'").run("trail:" + pages[2].id);
    db.prepare("UPDATE links SET url=? WHERE document_id='two'").run(pages[2].url);
    // Paging avoids the separate Continue reading position.
    const next = async () => ((await (await send("?exclude=" + pages[4].id)).json()) as { items: Pick[] }).items[0].topic;
    expect(await next()).toBe("Design");
    db.exec("DELETE FROM reading_reports WHERE document_id='two'");
    expect(await next()).toBe("Writing");
    report.run("first", stamp, stamp);
    report.run("second", stamp, stamp);
    db.exec("UPDATE documents SET visibility='locked' WHERE id='two'");
    expect(await lead()).toBe("Writing");
  });

  it("keeps one deep read through a later glance, while an explicit correction still wins", () => {
    const rank = (events: Impression[]) => recommend(pages, [], events, new Set(), now, undefined, 4, { enabled: true });
    const read = { ...event("view", 2), dwell_ms: 45000, opened: 1, depth: 0.95, created_at: now - 120000 };
    expect(rank([event("view", 2), read])).toEqual(rank([read]));
    expect(rank([event("less", 2), read])).toEqual(rank([event("less", 2)]));
    const glance = { ...read, dwell_ms: 900, created_at: now };
    expect(rank([glance, { ...read, depth: 0.03 }])).toEqual(rank([glance]));
  });

  it("only changes direction after skipping three distinct articles in this session", () => {
    const rank = (events: Impression[]) =>
      recommend(pages, [], events, new Set(), now, undefined, 1, { enabled: true })[0].reason;
    const skips = [2, 3, 4].map((n) => event("view", n));
    expect(rank(skips)).toBe("A different direction");
    expect(rank(skips.map(() => skips[0]))).not.toBe("A different direction");
    expect(rank(skips.map((e) => ({ ...e, created_at: now - 86400000 })))).not.toBe("A different direction");
    expect(rank([event("more", 2), ...skips])).not.toBe("A different direction");
  });

  it("extracts only publisher-owned RSS and Atom articles with no active HTML", async () => {
    const feed = await parseFeed(rss, feeds[0], now);
    expect(feed).toHaveLength(1);
    expect(feed[0].title).toBe("How to draw & think");
    expect(feed[0].excerpt).not.toContain("bad()");
    expect(feed[0].url).not.toContain("utm");
    const atom = await parseFeed(
      `<feed><entry><title>Notes</title><link rel="alternate" href="https://www.henrikkarlsson.xyz/a"/><summary>${copy}</summary></entry></feed>`,
      feeds[0],
      now,
    );
    expect(atom[0].id).toBe(feed[0].id);
  });

  it("keeps event adverts and paid placements out of the queue", async () => {
    const ad = rss.replaceAll(copy, "This article is a sponsored by a vendor. " + copy);
    const event = rss.replaceAll("How to draw &amp; think", "UX Conference March Announced");
    for (const xml of [ad, event]) expect(await parseFeed(xml, feeds[0], now)).toEqual([]);
  });

  it("retries an unsolicited partial response once and never accepts the prefix", async () => {
    const { DB, db } = setup();
    const range = () => new Response(rss, { status: 206, headers: { "Content-Range": "bytes 0-99/5000" } });
    const mock = vi
      .fn()
      .mockResolvedValueOnce(range())
      .mockResolvedValueOnce(range())
      .mockResolvedValueOnce(range())
      .mockResolvedValueOnce(new Response(rss));
    vi.stubGlobal("fetch", mock);
    await expect(ingest(DB, feeds[0], now)).rejects.toThrow("No complete response");
    expect(db.prepare("SELECT * FROM discover_sources").all()).toHaveLength(0);
    expect(await ingest(DB, feeds[0], now)).toBe(1);
    expect(mock.mock.calls[3][1].headers.get("Accept-Encoding")).toBe("identity");
  });

  it("conditional refresh is idempotent and feed failures keep previous recommendations", async () => {
    const { db, DB, env } = setup();
    const mock = vi
      .fn()
      .mockResolvedValueOnce(new Response(rss, { headers: { etag: '"v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValue(new Response("", { status: 503 }));
    vi.stubGlobal("fetch", mock);
    expect(await ingest(DB, feeds[0], now)).toBe(1);
    const stamp = await DB.prepare("SELECT * FROM discover_sources").first<Parameters<typeof ingest>[3]>();
    expect(await ingest(DB, feeds[0], now + 1, stamp!)).toBe(0);
    expect(mock.mock.calls[1][1].headers.get("If-None-Match")).toBe('"v1"');
    await refreshDiscover(env, now + 2);
    expect(db.prepare("SELECT * FROM discover_items").all()).toHaveLength(pages.length + 1);
  });

  it("recognizes navigation and leaves short opening text, formulas and the final paragraph intact", () => {
    const prose = "Capital and labor\n\nY = F(K, L)\n\nThe final paragraph.";
    const page = "- About\n\n- Contact\n\nWork\n\n" + prose;
    expect(trimIntro(page, "Work", "example.org")).toBe(prose);
    expect(trimIntro("Work\n\nBy J. Smith\n\nWork\n\n" + prose, "Work", "example.org"))
      .toBe("By J. Smith\n\n" + prose);
    expect(trimIntro(prose, "Work", "example.org")).toBe(prose);
    const illustrated = "### By M. P.\n\n![Work](https://example.org/pic.jpg)\n\n" + prose;
    expect(trimIntro("### CONNECT\n\n[Tumblr](http://explore.brainpickings.org/)\n\n# Work\n\n" + illustrated,
      "Work", "themarginalian.org")).toBe(illustrated);
    expect(trimIntro("- [Comments](https://example.org/#comments)\n\n- Read Later\n\n# Work\n\n" + prose,
      "Work", "quantamagazine.org")).toBe(prose);
  });

  it("drops the Quanta feed's standalone Source link without clipping the last preview line", async () => {
    const story = `<rss><channel><item><link>https://www.quantamagazine.org/story</link><title>Science</title>
      <content:encoded><![CDATA[<p>${copy.slice(0, 300)} final thought…</p><p><a href="https://www.quantamagazine.org/story">Source</a></p>]]></content:encoded>
      </item></channel></rss>`;
    expect((await parseFeed(story, feeds[8], now))[0].excerpt).toMatch(/final thought…$/);
  });

  it("reads recent words in previews even when the title and topic give no clue", () => {
    const context = [
      { ...pages[0], title: "Notes", excerpt: "A study of maps" },
      { ...pages[1], title: "Notes", excerpt: "A study of calligraphy" },
    ];
    const history = [
      {
        site: "",
        title: "Letters",
        excerpt: "calligraphy",
        progress: 1,
        finished: 1,
        marks: 3,
        noted: 1,
        touched: new Date(now).toISOString(),
      },
    ];
    const rank = (n: number) => recommend(context, [{ ...history[0], marks: n }], [], new Set(), now);
    expect(rank(3)[0].id).toBe(pages[1].id);
    expect(rank(100)).toEqual(rank(3));
  });

  it("prunes passive traces while preserving explicit choices and avoiding needless refetches", async () => {
    const { db, env } = setup();
    const tick = Date.parse("2026-12-25T04:00:00Z");
    const old = tick - 31 * 86400000;
    for (const [url] of feeds)
      db.prepare("INSERT INTO discover_sources(url,checked_at) VALUES(?,?)").run(url, tick);
    for (const a of ["less", "view"])
      db.prepare("INSERT INTO discover_feedback(event_id,item_id,action,created_at) VALUES(?,?,?,?)").run(
        a,
        pages[0].id,
        a,
        old,
      );
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    await refreshDiscover(env, tick);
    expect(mock).not.toHaveBeenCalled();
    expect(db.prepare("SELECT action FROM discover_feedback").all()).toEqual([{ action: "less" }]);
  });

  it("starts a magazine at the actual essay and keeps its ending", async () => {
    const html = `<article>Author bio<div><section class=article__summary>Brief</section></div><p>Opening words. ${copy}</p>
      <p>The final line.</p><div class=signature>Footer</div></article>`;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(html, { headers: { "Content-Type": "text/html" } })),
    );
    const essay = await readEssay({
      url: "https://www.smashingmagazine.com/article",
      site: "smashingmagazine.com",
      title: "Essay",
    });
    expect(essay?.startsWith("Opening words.")).toBe(true);
    expect(essay?.endsWith("The final line.")).toBe(true);
  });

  it("allows the original on failed, incomplete or redirected articles, with no forwarding of credentials", async () => {
    const { send } = setup();
    const mock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "https://other.site" } }))
      .mockResolvedValueOnce(new Response("<p>Cut short</p>", { headers: { "Content-Type": "text/html" } }))
      .mockResolvedValueOnce(
        new Response(`<html><body><article><p>${copy}</p><p>Final sentence stays.</p></article></body></html>`, {
          headers: { "Content-Type": "text/html" },
        }),
      );
    vi.stubGlobal("fetch", mock);
    const path = "/" + pages[0].id;
    expect((await send(path)).status).toBe(502);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0][1].headers).toEqual({ Accept: "text/html" });
    expect(await readEssay(pages[0])).toBeNull();
    expect(((await (await send(path)).json()) as { body: string }).body).toContain("Final sentence stays.");
  });
});

describe("Reading Trail", () => {
  const item = "/" + pages[0].id;
  const open = item + "/open";
  const undo = item + "/undo";
  const complete = () => new Response(
    `<html><body><article><p>${copy}</p><p><strong>Final sentence stays.</strong></p></article></body></html>`,
    { headers: { "Content-Type": "text/html" } },
  );
  it("uses the full article for preview minutes and the opened copy for a resume", async () => {
    const { db, env, send } = setup();
    const tick = Date.now();
    let cached = JSON.stringify({ [pages[0].id]: { readable: true, retryAt: tick + 1000 } });
    env.R2_PRIVATE = {
      get: async (key: string) => key === "discover/availability-v1.json" ? { json: () => JSON.parse(cached) } : null,
      put: async (_key: string, data: string) => { cached = data; },
    } as unknown as R2Bucket;
    const cards = async () => ((await (await send("?limit=12")).json()) as { items: Pick[] }).items;
    db.prepare("UPDATE discover_items SET minutes=NULL WHERE id=?").run(pages[1].id);
    expect(await cards()).toContainEqual(expect.objectContaining({ id: pages[0].id, minutes: 3 }));
    const mock = vi.fn(async () => new Response(
      `<html><body><article><p>${"word ".repeat(231)}</p></article></body></html>`,
      { headers: { "Content-Type": "text/html" } },
    ));
    vi.stubGlobal("fetch", mock);
    // The previous release cached successful checks for a day without a duration.
    await checkEditions(env, tick);
    const checked = mock.mock.calls.length;
    await checkEditions(env, tick + 1001);
    expect(mock).toHaveBeenCalledTimes(checked);
    const previews = await cards();
    for (const page of pages.slice(0, 2)) expect(previews.find(p => p.id === page.id)?.minutes).toBe(2);
    await expect((await send(open, {})).json()).resolves.toMatchObject({ reading_minutes: 2 });
    mock.mockImplementation(async () => complete());
    await checkEditions(env, tick + 25 * 3600000);
    const updated = await cards();
    expect(updated[0]).toMatchObject({ id: pages[0].id, reason: "Continue reading", minutes: 2 });
    expect(updated.find(p => p.id === pages[1].id)?.minutes).toBe(1);
    db.close();
  });

  it("preflights public candidates without storing text or recording a dislike, and retries publisher failures", async () => {
    const { env, db, send } = setup();
    let cached = "";
    env.R2_PRIVATE = {
      get: async () => cached ? { json: () => JSON.parse(cached) } : null,
      put: async (_key: string, data: string) => { cached = data; },
    } as unknown as R2Bucket;
    const tick = Date.now();
    const mock = vi.fn(async (url: string) => {
      if (url === pages[0].url) return new Response("Subscribe to continue reading", { headers: { "Content-Type": "text/html" } });
      if (url === pages[1].url) throw new Error("offline");
      return complete();
    });
    vi.stubGlobal("fetch", mock);
    await checkEditions(env, tick);
    expect(cached).not.toContain("https://");
    expect(cached).not.toContain("Final sentence");
    const ids = async () => ((await (await send("?limit=12")).json()) as { items: Pick[] }).items.map(row => row.id);
    expect(await ids()).not.toContain(pages[0].id);
    expect(await ids()).not.toContain(pages[1].id);
    expect(await ids()).toContain(pages[2].id);
    expect(db.prepare("SELECT count(*) n FROM discover_feedback").get()).toEqual({ n: 0 });
    mock.mockImplementation(async () => complete());
    await checkEditions(env, tick + 3600001);
    expect(await ids()).toContain(pages[1].id);
    expect(await ids()).not.toContain(pages[0].id);
    await checkEditions(env, tick + 6 * 3600000 + 1);
    expect(await ids()).toContain(pages[0].id);
    db.close();
  });

  it("keeps the same editorial body and anchors after saving, despite rotating publisher controls", async () => {
    const { db, env, send, links } = setup();
    const site = "www.themarginalian.org";
    const url = "https://" + site + "/example/";
    db.prepare("UPDATE discover_items SET site=?,url=?,title='Work' WHERE id=?")
      .run("themarginalian.org", url, pages[0].id);
    const put = vi.fn(async () => ({}));
    env.R2_PRIVATE = { put } as unknown as R2Bucket;
    const page = () => new Response(`<article><h3>CONNECT</h3><p><a href="https://example.org">Tumblr</a></p>
      <h1>Work</h1><p>${copy}</p><p>Final words.</p>
      <img src="https://${site}/wp-content/footer.jpg" alt="BP"><h1>${site}</h1>
      <h4>PRINT ARTICLE</h4><h4><a href="https://${site}/cdn-cgi/l/email-protection#${crypto.randomUUID()}">EMAIL ARTICLE</a></h4>
      <h1>View Full Site</h1></article>`, { headers: { "Content-Type": "text/html" } });
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const first = await (await send(open, {})).json() as { id: string; body: string };
    expect(first.body).toMatch(/^This publisher/);
    expect(first.body).toMatch(/Final words\.$/);
    await links("/" + first.id + "/progress", { progress: 0.4, anchor: "second" });
    const saved = await (await links("", { url })).json();
    expect(saved).toMatchObject({ id: first.id, body: first.body, fetch_error: null, progress_anchor: "second" });
    expect(put).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT state FROM article_imports").get()).toEqual({ state: "ready" });
  });

  it("retains a previously checked Trail copy when the Save refresh fails", async () => {
    const { env, send, links } = setup();
    env.R2_PRIVATE = {} as R2Bucket;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(complete()).mockRejectedValue(new Error("offline")));
    const first = await (await send(open, {})).json() as { id: string; body: string };
    await links("", { url: pages[0].url });
    await expect((await send(open, {})).json()).resolves.toMatchObject({ id: first.id, body: first.body });
  });
  it("keeps private browsing out of documents, search, exports and public feeds", async () => {
    const { send, links, get, env } = setup();
    vi.stubGlobal("fetch", vi.fn(async () => complete()));
    const { id } = await (await send(open, {})).json() as { id: string };
    const hidden = async () => {
      await expect(get("documents?include=body")).resolves.toMatchObject({ items: [] });
      await expect(get("documents?kind=link&include_deleted=1")).resolves.toMatchObject({ items: [] });
      await expect(get("search?q=sketching")).resolves.toEqual({ results: [] });
      await expect(pendingDocuments(env, null, 10)).resolves.toEqual([]);
    };
    await hidden();
    await links("/" + id + "/archive", {});
    await hidden();
    await expect(get("site/links")).resolves.toMatchObject({ items: [] });
    await expect(listFeatured(env, ["link", "passage"])).resolves.toEqual([]);
    await links("", { url: pages[0].url });
    await expect(get("documents?kind=link")).resolves.toMatchObject({ items: [{ id }] });
    await expect(get("search?q=sketching")).resolves.toMatchObject({ results: [{ id }] });
    await expect(pendingDocuments(env, null, 10)).resolves.toMatchObject([{ id }]);
    await expect(get("site/links")).resolves.toMatchObject({ items: [] });
  });

  it("works with links from before the website publishing migrations", async () => {
    const { send, links } = setup(allMigrations().filter(name => name < "0065" || name.startsWith("0070")));
    vi.stubGlobal("fetch", vi.fn(async () => complete()));
    const { id } = await (await send(open, {})).json() as { id: string };
    await expect((await links("/" + id)).json()).resolves.toMatchObject({ id, trail_only: true, published: false });
    await expect((await links()).json()).resolves.toMatchObject({ items: [] });
    await links("/" + id + "/archive", {});
    await expect((await links("?state=archived")).json()).resolves.toMatchObject({ items: [{ id }] });
  });

  it("adopts the winner if a deliberate save commits while the publisher is loading", async () => {
    const { db, send, links } = setup();
    const mock = vi.fn(async () => complete());
    mock.mockImplementationOnce(async () => {
      expect((await links("", { url: pages[0].url })).status).toBe(201);
      return complete();
    });
    vi.stubGlobal("fetch", mock);
    const opened = await (await send(open, {})).json() as { id: string };
    expect(opened).toHaveProperty("id");
    expect(opened).not.toHaveProperty("trail_only");
    await expect((await links("?state=inbox")).json()).resolves.toMatchObject({ items: [{ id: opened.id }] });
    expect(db.prepare("SELECT id FROM documents").all()).toEqual([{ id: opened.id }]);
  });
  it("opens one private full Reader copy, resumes it and keeps it out of collections until finished", async () => {
    const { db, send, links } = setup();
    vi.stubGlobal("fetch", vi.fn(async () => complete()));
    const responses = await Promise.all([send(open, {}), send(open, {})]);
    const [first, retry] = await Promise.all(responses.map(r => r.json())) as { id: string; body: string }[];
    expect(first).toMatchObject({ trail_only: true, visibility: "private", published: false });
    expect(first.body).toContain("**Final sentence stays.**");
    expect(retry).toEqual(first);
    expect(db.prepare("SELECT * FROM documents").all()).toHaveLength(1);
    const path = "/" + first.id;
    await expect((await links(path)).json()).resolves.toEqual(first);
    expect((await links(path + "/progress", { progress: 0.48, anchor: "p2" })).status).toBe(200);
    expect((await links(path, { tags: ["essay"], note: "private" }, "PATCH")).status).toBe(200);
    db.prepare("INSERT INTO highlights (id,document_id,text,created_at,updated_at) VALUES ('m',?,'passage','2026','2026')").run(first.id);
    for (const filter of ["?state=all", "?state=inbox", "?state=archived", "/tags"]) {
      await expect((await links(filter)).json()).resolves.toMatchObject({ items: [] });
    }
    await expect((await links("/stats")).json()).resolves.toMatchObject({ totals: { saved: 0 } });
    const result = await (await send()).json() as { items: Pick[] };
    expect(result.items).toHaveLength(4);
    expect(new Set(result.items.map(i => i.site)).size).toBe(4);
    expect(result.items[0]).toMatchObject({ id: pages[0].id, progress: 0.48, document_id: first.id });
    expect(JSON.stringify(result)).not.toContain("private");
    const next = await (await send("?exclude=" + pages[0].id)).json() as { items: Pick[] };
    expect(next.items.map(i => i.id)).not.toContain(pages[0].id);

    const finished = await (await links(path + "/archive", {})).json() as { read_at: string };
    expect(finished).toMatchObject({ state: "archived" });
    expect(finished).not.toHaveProperty("trail_only");
    await expect((await links("?state=archived")).json()).resolves.toMatchObject({ items: [{ id: first.id }] });
    await expect((await send(open, {})).json()).resolves.toMatchObject({ read_at: finished.read_at });
    expect((await send("/" + pages[1].id + "/undo", { document_id: first.id })).status).toBe(409);
    for (let n = 0; n < 2; n++) {
      await expect((await send(undo, { document_id: first.id })).json()).resolves.toMatchObject({
        id: first.id, trail_only: true, progress: 0.48, progress_anchor: "p2", note: "private", read_at: null,
      });
    }
    await expect((await links()).json()).resolves.toMatchObject({ items: [] });
    await links(path + "/archive", {});
    // A matching explicit Save wins whether it arrives before or after the undo.
    await Promise.all([links("", { url: pages[0].url }), send(undo, { document_id: first.id })]);
    await expect((await links("?state=inbox")).json()).resolves.toMatchObject({ items: [{ id: first.id, progress: 0.48 }] });
    await expect((await links("/tags")).json()).resolves.toMatchObject({ items: [{ tag: "essay", inbox: 1 }] });
    const saved = await (await send(open, {})).json();
    expect(saved).not.toHaveProperty("trail_only");
    expect(saved).toMatchObject({ id: first.id, note: "private", progress_anchor: "p2" });
    expect(db.prepare("SELECT document_id FROM highlights").all()).toEqual([{ document_id: first.id }]);
    await links(path + "/archive", {});
    expect((await send(undo, { document_id: first.id })).status).toBe(409);
    await expect((await links(path)).json()).resolves.toMatchObject({ state: "archived" });
  });

  it("manual moves to Inbox survive a late undo", async () => {
    const { send, links } = setup();
    vi.stubGlobal("fetch", vi.fn(async () => complete()));
    for (const [i, manual] of ["unarchive", "patch"].entries()) {
      const path = "/" + pages[i].id;
      const { id } = await (await send(path + "/open", {})).json() as { id: string };
      if (manual === "unarchive") {
        await links("/" + id + "/archive", {});
        await links("/" + id + "/unarchive", {});
      } else await links("/" + id, { state: "inbox" }, "PATCH");
      expect((await send(path + "/undo", { document_id: id })).status).toBe(409);
      expect(await (await links("/" + id)).json()).not.toHaveProperty("trail_only");
    }
    expect((await (await links("?state=inbox")).json() as { items: Pick[] }).items).toHaveLength(2);
  });

  it("does not resurrect a removed article or overwrite an existing library copy, even under a URL alias", async () => {
    const { db, send } = setup();
    db.exec(`INSERT INTO documents(id,kind,title,slug,body,created_at,updated_at)
      VALUES('a','link','Existing','a','My copy','2026','2026');
      INSERT INTO links(document_id,url,published,read_at,fetched_at)
      VALUES('a','https://henrikkarlsson.xyz/essay/?utm_source=newsletter',1,'2026','2026');`);
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    await expect((await send(open, {})).json()).resolves.toMatchObject({
      id: "a", body: "My copy", published: true, read_at: "2026", updated_at: "2026",
    });
    db.exec("UPDATE documents SET deleted_at='2026'");
    expect((await send(open, {})).status).toBe(404);
    expect(mock).not.toHaveBeenCalled();
    expect(db.prepare("SELECT deleted_at FROM documents").all()).toEqual([{ deleted_at: "2026" }]);
  });

  it("rejects caller URLs, cross-site redirects, failed and partial responses without ghost saves", async () => {
    const { db, send } = setup();
    const mock = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "https://other.site" } }))
      .mockResolvedValueOnce(new Response("<article>Short</article>", { headers: { "Content-Type": "text/html" } }))
      .mockRejectedValueOnce(new Error("network failure"));
    vi.stubGlobal("fetch", mock);
    expect((await send(open, { url: "https://example.net" })).status).toBe(400);
    for (let n = 0; n < 3; n++) expect((await send(open, {})).status).toBe(502);
    db.prepare("UPDATE discover_items SET url='https://example.net' WHERE id=?").run(pages[0].id);
    expect((await send(open, {})).status).toBe(502);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(db.prepare("SELECT * FROM documents").all()).toHaveLength(0);
  });

  it("returns credited feed artwork and rejects arbitrary trackers or author email addresses", async () => {
    const { DB, send } = setup();
    const feed = `<rss><channel><item><link>https://www.henrikkarlsson.xyz/story</link>
      <title>Sketching</title><dc:creator>Sam</dc:creator>
      <description><![CDATA[<img src="https://third.party/tracker.png"><img src="/asset.jpg" width="400">${copy}]]></description>
      </item></channel></rss>`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(feed)));
    expect(await ingest(DB, feeds[0], now)).toBe(1);
    const cards = await (await send("?exclude=" + pages.map(p=>p.id).join(","))).json() as { items: Pick[] };
    expect(cards.items[0]).toMatchObject({ author: "Sam", image_url: "https://www.henrikkarlsson.xyz/asset.jpg" });
    const atom = `<feed><entry><title>Handwork</title><link href="https://simonwillison.net/story"/>
      <author><name>Sam</name><email>sam@example.org</email></author>
      <summary><![CDATA[<img src="https://tracker.com/a.png">${copy}]]></summary></entry></feed>`;
    expect((await parseFeed(atom, feeds[4], now))[0]).toMatchObject({ author: "Sam", image_url: null });
  });
});
