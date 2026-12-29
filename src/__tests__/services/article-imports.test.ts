import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { testD1 } from "../helpers/d1";
import type { Env } from "../../types/env";
import linksRoute from "../../routes/links";
import { captureRoute } from "../../routes/documents";
import { fetchArticle, getLink, presentLink, saveLink } from "../../services/links";
import { bodyHash, importJob, laterAt, PENDING, WARNING, WEEK } from "../../services/links/archive";
import { runArticleChecks } from "../../services/links/checks";

const start = new Date("2026-12-17T10:00:00Z");
const at = (minutes: number) => new Date(laterAt(start, minutes));
const url = "https://example.org/issue";
const intro = "A long opening paragraph can look like the complete story even when there is a lot more to read.";
const end = "The last two sentences matter. They change the entire argument.";
const page = (text: string) => '<title>Notes</title><article>' + text + '</article>';
const source = page('<p>' + intro + '</p><p>' + end + '</p>') + '<script>const internalOnly = 1</script>';
const html = (value = source) => new Response(value, { headers: { "Content-Type": "text/html" } });
function setup() {
  const { DB } = testD1({ migrations: "all" });
  const objects = new Map<string, string>();
  const put = vi.fn(async (key: string, value: string) => { objects.set(key, value); return {}; });
  const publicPut = vi.fn();
  const env = {
    DB, R2_BUCKET: { put: publicPut },
    R2_PRIVATE: {
      put, get: async (key: string) => objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null,
      delete: async (key: string | string[]) => { for (const k of [key].flat()) objects.delete(k); },
    },
  } as unknown as Env;
  const request = vi.fn(async () => html());
  vi.stubGlobal("fetch", request);
  return { env, DB, objects, put, publicPut, request };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("automatic article checks", () => {
  it("returns the save before the publisher responds, then privately archives the source once", async () => {
    const { env, request, objects, publicPut } = setup();
    let complete!: (response: Response) => void;
    const waiting = new Promise<Response>(resolve => { complete = resolve; });
    request.mockReturnValueOnce(waiting);
    const work: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => work.push(p) } as unknown as ExecutionContext;
    const app = new Hono<{ Bindings: Env }>().route("/v1/links", linksRoute);
    const res = await app.request("/v1/links", { method: "POST", body: JSON.stringify({ url }) }, env, ctx);
    expect(res.status).toBe(201);
    const saved = await res.json() as { id: string };
    expect(saved).toMatchObject({ fetched_at: null });
    expect(saved).not.toHaveProperty("body");
    expect(await importJob(env, saved.id)).toMatchObject({ state: "pending", attempts: 0 });
    await saveLink(env, url + "?utm_source=again");
    complete(html());
    await Promise.all(work);
    const link = await getLink(env, saved.id);
    expect(link.body).toContain(end);
    expect(link.fetch_error).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(objects.size).toBe(1);
    expect(publicPut).not.toHaveBeenCalled();
    expect(JSON.parse([...objects.values()][0])).toEqual({ kind: "html", url, html: source });
    expect(JSON.stringify(presentLink(link, true))).not.toMatch(/internalOnly|reader\/|source_key/);
  });

  it("runs the same checks on a bare URL captured from the share sheet", async () => {
    const { env, request } = setup();
    const work: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => work.push(p) } as unknown as ExecutionContext;
    const app = new Hono<{ Bindings: Env }>().route("/v1/capture", captureRoute);
    const res = await app.request("/v1/capture", { method: "POST", body: JSON.stringify({ text: url }) }, env, ctx);
    expect(res.status).toBe(201);
    const { link } = await res.json() as { link: { id: string } };
    await Promise.all(work);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await importJob(env, link.id)).toMatchObject({ state: "ready" });
    expect((await getLink(env, link.id)).body).toContain(end);
  });

  it("recovers a stopped import once even if cron overlaps, ignoring late responses", async () => {
    const { env, request, objects } = setup();
    let late!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
    const work: Promise<unknown>[] = [];
    const link = await saveLink(env, url, start, p => work.push(p));
    await runArticleChecks(env, at(4));
    await Promise.all([runArticleChecks(env, at(5)), runArticleChecks(env, at(5))]);
    late(html(page("<p>" + intro + "</p>")));
    await Promise.all(work);
    expect(request).toHaveBeenCalledTimes(2);
    expect((await getLink(env, link.id)).body).toContain(end);
    expect(objects.size).toBe(1);
    expect(await importJob(env, link.id)).toMatchObject({ state: "ready", attempts: 0 });
  });

  it("repairs an omitted passage from private storage without changing the reading record or querying the publisher", async () => {
    const { env, DB, request } = setup();
    const link = await saveLink(env, url, start);
    await runArticleChecks(env, at(WEEK));
    expect((await getLink(env, link.id)).version).toBe(link.version);
    await DB.prepare("UPDATE documents SET body = ? WHERE id = ?").bind(intro, link.id).run();
    await DB.prepare("UPDATE article_imports SET body_hash = ? WHERE document_id = ?").bind(await bodyHash(intro), link.id).run();
    await DB.prepare("INSERT INTO link_reading(document_id, progress, progress_anchor, note) VALUES (?, .42, 'b2:0.3','private')").bind(link.id).run();
    await DB.prepare("INSERT INTO highlights(id, document_id, text, note, created_at, updated_at) VALUES ('m', ?, ?, 'mine', 'a','b')").bind(link.id, intro).run();
    await runArticleChecks(env, at(2 * WEEK));
    expect(await getLink(env, link.id)).toMatchObject({ body: link.body, note: "private", progress: .42, progress_anchor: "b2:0.3" });
    expect(await DB.prepare("SELECT text, note FROM highlights WHERE id = 'm'").first()).toEqual({ text: intro, note: "mine" });
    expect(await DB.prepare("SELECT body FROM document_versions WHERE document_id = ? AND body = ?").bind(link.id, intro).first()).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("retries partial and blocked responses quietly, stops network retries and accepts a later browser render", async () => {
    const { env, request } = setup();
    request.mockResolvedValueOnce(new Response(source, { status: 206, headers: { "Content-Type": "text/html" } }))
      .mockImplementation(() => Promise.resolve(html(page("<p>Checking your browser</p>"))));
    const link = await saveLink(env, url, start);
    expect(link).toMatchObject({ body: "", fetch_error: PENDING });
    await runArticleChecks(env, at(5));
    await runArticleChecks(env, at(34));
    expect((await getLink(env, link.id)).fetch_error).toBe(PENDING);
    await runArticleChecks(env, at(35));
    expect((await getLink(env, link.id)).fetch_error).toBe(WARNING);
    await runArticleChecks(env, at(WEEK + 35));
    const recovered = await fetchArticle(env, link.id, at(WEEK + 40), { html: source });
    expect(recovered.fetch_error).toBeNull();
    expect(recovered.body).toContain(end);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("replaces a temporary loading stub on browser recovery and keeps the very first source as well", async () => {
    const { env, request, objects } = setup();
    request.mockResolvedValueOnce(html(page("<p>Please wait for the story to load.</p>")));
    const link = await saveLink(env, url, start);
    expect(link.fetch_error).toBe(PENDING);
    const result = await fetchArticle(env, link.id, at(1), { html: source });
    expect(result.fetch_error).toBeNull();
    expect(result.body).toContain(end);
    await runArticleChecks(env, at(WEEK + 1));
    expect(request).toHaveBeenCalledTimes(1);
    const job = await importJob(env, link.id);
    expect(objects.get(job!.original_key!)).toContain("Please wait");
    expect(objects.get(job!.source_key!)).toContain(end);
    expect(objects.size).toBe(2);
  });

  it("keeps real prose available if private storage fails, and retries archiving it", async () => {
    const { env, put, objects } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    put.mockRejectedValueOnce(new Error("temporary outage"));
    const link = await saveLink(env, url, start);
    expect(link.body).toContain(end);
    expect((await importJob(env, link.id))?.state).toBe("pending");
    await runArticleChecks(env, at(5));
    expect(objects.size).toBe(1);
    expect((await getLink(env, link.id)).fetch_error).toBeNull();
  });

  it("keeps the best copy, including its archive, if a longer replacement drops a middle block", async () => {
    const { env, request, objects } = setup();
    const middle = "There is one exception to the rule.";
    request.mockResolvedValueOnce(html(source.replace("<p>" + end, "<p>" + middle + "</p><p>" + end)));
    const link = await saveLink(env, url, start);
    const changed = source.replace("<p>" + end, "<p>A long sponsored message with almost nothing to say.</p><p>" + end);
    const result = await fetchArticle(env, link.id, at(2), { html: changed });
    expect(result).toMatchObject({ body: link.body, fetch_error: "Saved copy kept", version: link.version });
    expect(result.body).toContain(middle);
    expect(objects.size).toBe(1);
    expect([...objects.values()][0]).toContain(middle);
  });

  it("recovers an omitted equation in the middle of a saved X article from the archive alone", async () => {
    const { env, DB, request } = setup();
    const formula = "Y = F(K, L)";
    const post = { article: { title: "The production function", content: {
      blocks: [{ type: "unstyled", text: intro }, { type: "atomic", text: formula, entityRanges: [{ key: 1, offset: 0, length: formula.length }] },
        { type: "unstyled", text: end }],
      entityMap: [{ key: "1", value: { type: "LATEX", data: {} } }],
    } } };
    request.mockResolvedValueOnce(Response.json({ tweet: post }));
    const link = await saveLink(env, "https://x.com/author/status/123", start);
    const earlier = [intro, end].join("\n\n");
    await DB.prepare("UPDATE documents SET body = ? WHERE id = ?").bind(earlier, link.id).run();
    await DB.prepare("UPDATE article_imports SET body_hash = ? WHERE document_id = ?").bind(await bodyHash(earlier), link.id).run();
    await runArticleChecks(env, at(WEEK));
    expect((await getLink(env, link.id)).body.split("\n\n")).toEqual([intro, "```math\n" + formula + "\n```", end]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("leaves edits, untracked records, and deleted pages out of automatic changes", async () => {
    const { env, request, objects, DB } = setup();
    const tracked = await saveLink(env, url, start);
    const removed = await saveLink(env, url + "/removed", start);
    await saveLink({ ...env, R2_PRIVATE: undefined }, url + "/older", start);
    await DB.prepare("UPDATE documents SET body = 'my edit', version = version + 1 WHERE id = ?").bind(tracked.id).run();
    await DB.prepare("UPDATE documents SET deleted_at = 'deleted' WHERE id = ?").bind(removed.id).run();
    await runArticleChecks(env, at(WEEK));
    expect((await getLink(env, tracked.id)).body).toBe("my edit");
    expect(await importJob(env, removed.id)).toBeNull();
    expect(objects.size).toBe(1);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("replays structured X equations offline and never treats an unknown atomic block as complete", async () => {
    const { env, request, objects } = setup();
    const post = { article: { title: "Costs", content: {
      blocks: [{ type: "unstyled", text: intro }, { type: "atomic", text: "Y = F(K, L)", entityRanges: [{ key: 0, offset: 0, length: 11 }] },
        { type: "unstyled", text: end }],
      entityMap: [{ key: "0", value: { type: "LATEX", data: {} } }],
    } } };
    request.mockImplementation(async () => Response.json({ tweet: post }));
    const link = await saveLink(env, "https://x.com/person/status/123", start);
    expect(link.body).toContain("Y = F(K, L)");
    expect(link.fetch_error).toBeNull();
    await runArticleChecks(env, at(WEEK));
    expect((await getLink(env, link.id)).body).toBe(link.body);
    expect(request).toHaveBeenCalledTimes(1);
    expect([...objects.values()][0]).toContain("entityMap");
    post.article.content.entityMap[0].value.type = "FUTURE_BLOCK";
    const unknown = await saveLink(env, "https://x.com/person/status/456", start);
    expect(unknown.fetch_error).toBe(PENDING);
    await runArticleChecks(env, at(5));
    await runArticleChecks(env, at(35));
    expect((await getLink(env, unknown.id)).fetch_error).toBe(WARNING);
  });

  it("keeps an extensionless PDF classified as a PDF instead of scheduling a broken article", async () => {
    const { env, request } = setup();
    request.mockImplementation(async () => new Response("pdf", { headers: { "Content-Type": "application/pdf" } }));
    const link = await saveLink(env, url, start);
    expect(presentLink(link).kind).toBe("pdf");
    await runArticleChecks(env, at(5));
    expect(request).toHaveBeenCalledTimes(1);
  });
});
