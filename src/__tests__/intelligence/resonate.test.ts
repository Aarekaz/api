import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import intelligenceRoute from "../../routes/intelligence";
import { pack } from "../../services/discover/features";
import { testD1 } from "../helpers/d1";

function unitVec(axis: number, secondary = 0, weight = 0): number[] {
  const vec = new Array<number>(1024).fill(0);
  vec[axis] = weight ? Math.sqrt(1 - weight * weight) : 1;
  if (weight) vec[secondary] = weight;
  return vec;
}

describe("Memory in the Margin (/v1/intelligence/resonate) and page-aware Ask", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stays silent without calling AI when semantic_embeddings is empty", async () => {
    const { DB } = testD1({ migrations: "all" });
    const run = vi.fn();
    const env = { DB, AI: { run } } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>();
    app.route("/v1/intelligence", intelligenceRoute);

    const res = await app.request(
      "/v1/intelligence/resonate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "A paragraph about ambition and quiet craft." }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ items: [], silent: true });
    expect(run).not.toHaveBeenCalled();
  });

  it("excludes current page, honors journal opt-in, filters weak matches, and maps CLEF traits", async () => {
    const { DB } = testD1({ migrations: "all" });
    const now = "2026-12-29T12:00:00.000Z";
    await DB.batch([
      DB.prepare("INSERT INTO documents (id, kind, title, slug, folder, body, visibility, created_at, updated_at) VALUES (?, 'link', ?, ?, 'Links', 'body', 'private', ?, ?)")
        .bind("current-link", "Current Article", "current-article", now, now),
      DB.prepare("INSERT INTO links (document_id, url, site, excerpt) VALUES (?, ?, ?, ?)")
        .bind("current-link", "https://example.com/current", "example.com", "Current excerpt"),
      DB.prepare("INSERT INTO highlights (id, document_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind("hl-current", "current-link", "Highlight on current page", now, now),
      DB.prepare("INSERT INTO documents (id, kind, title, slug, folder, body, visibility, created_at, updated_at) VALUES (?, 'note', ?, ?, 'Inbox', ?, 'private', ?, ?)")
        .bind("note-match", "On Ambition", "on-ambition", "Ambition vs contentment tension note", now, now),
      DB.prepare("INSERT INTO documents (id, kind, title, slug, folder, body, visibility, created_at, updated_at) VALUES (?, 'journal', ?, ?, 'Journal', ?, 'locked', ?, ?)")
        .bind("journal-match", "Private Reflection", "private-reflection", "Evening journal on ambition", now, now),
      DB.prepare("INSERT INTO documents (id, kind, title, slug, folder, body, visibility, created_at, updated_at) VALUES (?, 'note', ?, ?, 'Inbox', ?, 'private', ?, ?)")
        .bind("note-weak", "Unrelated Grocery List", "grocery", "Milk and eggs", now, now),
      DB.prepare("INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, traits_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind("link:current-link", "link", "current-link", "current-link", "Current Article", "h1", pack(unitVec(0)), null, now),
      DB.prepare("INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, traits_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind("hl:hl-current", "highlight", "hl-current", "current-link", "Current Article", "h2", pack(unitVec(0)), null, now),
      DB.prepare("INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, traits_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind("doc:note-match", "note", "note-match", "note-match", "On Ambition", "h3", pack(unitVec(0, 1, 0.2)), JSON.stringify({ example: 0.2, mechanism: 0.3, counterpoint: 0.85, reflection: 0.4 }), now),
      DB.prepare("INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, traits_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind("doc:journal-match", "journal", "journal-match", "journal-match", "Private Reflection", "h4", pack(unitVec(0, 2, 0.15)), JSON.stringify({ example: 0.1, mechanism: 0.1, counterpoint: 0.1, reflection: 0.9 }), now),
      DB.prepare("INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, traits_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind("doc:note-weak", "note", "note-weak", "note-weak", "Unrelated Grocery List", "h5", pack(unitVec(5)), null, now),
    ]);

    const run = vi.fn(async () => ({ data: [unitVec(0)] }));
    const env = { DB, AI: { run } } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>();
    app.route("/v1/intelligence", intelligenceRoute);

    // Without journal opt-in: excludes current link, current highlight, weak note, and journal
    const res1 = await app.request(
      "/v1/intelligence/resonate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/current", title: "Current Article", text: "Ambition ideas" }),
      },
      env,
    );
    expect(res1.status).toBe(200);
    const data1 = (await res1.json()) as { silent: boolean; items: Array<{ id: string; relation: string | null }> };
    expect(data1.silent).toBe(false);
    expect(data1.items.map((i) => i.id)).toEqual(["note-match"]);
    expect(data1.items[0].relation).toBe("tension");

    // With journal opt-in: includes journal entry too
    const res2 = await app.request(
      "/v1/intelligence/resonate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/current", title: "Current Article", text: "Ambition ideas", journal: true }),
      },
      env,
    );
    const data2 = (await res2.json()) as { items: Array<{ id: string; relation: string | null }> };
    expect(data2.items.map((i) => i.id)).toEqual(["journal-match", "note-match"]);
    expect(data2.items[0].relation).toBe("reflection");
  });

  it("synthesizes page-aware Ask using token-pass only and manual redirect", async () => {
    const { DB } = testD1({ migrations: "all" });
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "The current page focuses on craft; no saved OS notes match yet." } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const env = { DB, OS_TOKEN_PASS_KEY: "token-pass-test-key" } as unknown as Env;
    const app = new Hono<{ Bindings: Env }>();
    app.route("/v1/intelligence", intelligenceRoute);

    const res = await app.request(
      "/v1/intelligence/ask",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          q: "How does this compare to what I believe?",
          synthesize: true,
          page_context: {
            url: "https://example.com/essay",
            title: "On Craft",
            excerpt: "Good work takes unhurried attention.",
          },
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: { text: string; provider: string } | null };
    expect(body.answer?.provider).toBe("token-pass");
    expect(body.answer?.text).toContain("current page");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe("manual");
    expect(JSON.parse(String(init.body)).providerOptions).toEqual({ gateway: { only: ["token-pass"] } });
  });
});
