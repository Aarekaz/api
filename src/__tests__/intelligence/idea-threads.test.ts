import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import { testD1 } from "../helpers/d1";
import highlightsRoute from "../../routes/highlights";
import intelligenceRoute from "../../routes/intelligence";
import { pack } from "../../services/discover/features";
import { buildIdeaThreads, type EmbeddedHighlight, type EmbeddedWriting } from "../../services/idea-threads";
import { createHighlight, getHighlight, stanceOf, updateHighlight } from "../../services/highlights";

function basis(index: number, mix?: [number, number]): Float32Array {
  const vec = new Float32Array(1024);
  vec[index] = mix ? mix[0] : 1;
  if (mix) vec[index + 1] = mix[1];
  let sq = 0;
  for (let i = 0; i < vec.length; i++) sq += vec[i] * vec[i];
  const norm = Math.sqrt(sq);
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

function makeHighlight(overrides: Partial<EmbeddedHighlight> & { id: string; document_id: string; vector: Float32Array }): EmbeddedHighlight {
  return {
    title: "Source",
    source_kind: "link",
    site: "example.org",
    text: "Deliberate craft and personal agency compound slowly over years of quiet practice.",
    note: null,
    stance: null,
    created_at: "2026-12-20T12:00:00Z",
    traits: null,
    ...overrides,
  };
}

function setupApp() {
  const { db, DB } = testD1({ migrations: "all" });
  const env = {
    DB,
    API_TOKEN: "owner",
    SITE_TOKEN: "site",
    AI: { run: vi.fn(async () => ({ data: [Array.from(basis(10))] })) },
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/highlights", highlightsRoute);
  app.route("/v1/intelligence", intelligenceRoute);
  return { db, DB, env, app };
}

describe("buildIdeaThreads", () => {
  it("clusters semantically close highlights across >=2 distinct sources and skips single-source clusters", () => {
    const highlights: EmbeddedHighlight[] = [
      // Theme A across 3 sources (should cluster)
      makeHighlight({ id: "h1", document_id: "link-1", title: "Essay A", text: "Agency requires choosing your constraints carefully.", vector: basis(0, [1, 0.1]) }),
      makeHighlight({ id: "h2", document_id: "book:b1", title: "Book B", source_kind: "book", text: "Constraints sharpen creative agency and focus.", vector: basis(0, [1, 0.15]) }),
      makeHighlight({ id: "h3", document_id: "link-2", title: "Essay C", text: "Personal agency grows from small repeated constraints.", vector: basis(0, [1, 0.05]) }),
      // Theme B in only 1 source (must NOT form a thread)
      makeHighlight({ id: "s1", document_id: "link-solo", text: "Solo highlight one on typography.", vector: basis(50, [1, 0.02]) }),
      makeHighlight({ id: "s2", document_id: "link-solo", text: "Solo highlight two on typography.", vector: basis(50, [1, 0.04]) }),
    ];

    const res = buildIdeaThreads(highlights, []);
    expect(res.summary.total).toBe(1);
    expect(res.summary.unwritten).toBe(1);
    expect(res.threads[0].source_count).toBe(3);
    expect(res.threads[0].passage_count).toBe(3);
    expect(res.threads[0].shared_terms).toContain("agency");
    expect(res.threads[0].status).toBe("unwritten");
  });

  it("classifies written, in_draft, and unwritten threads via readingSources links and semantic centroid match", () => {
    const highlights: EmbeddedHighlight[] = [
      makeHighlight({ id: "u1", document_id: "d1", text: "Quiet attention shapes lasting memory.", vector: basis(10) }),
      makeHighlight({ id: "u2", document_id: "d2", text: "Attention determines what remains in memory.", vector: basis(10, [1, 0.1]) }),
      makeHighlight({ id: "dr1", document_id: "d3", text: "Draft idea on walking routines.", vector: basis(20) }),
      makeHighlight({ id: "dr2", document_id: "d4", text: "Walking clears mental clutter reliably.", vector: basis(20, [1, 0.1]) }),
      makeHighlight({ id: "wr1", document_id: "d5", text: "Taste develops through deliberate reading.", vector: basis(30) }),
      makeHighlight({ id: "wr2", document_id: "d6", text: "Reading deeply sharpens personal taste.", vector: basis(30, [1, 0.1]) }),
    ];
    const writings: EmbeddedWriting[] = [
      {
        id: "w-draft",
        title: "Why I walk every evening",
        status: "draft",
        frontmatter_json: JSON.stringify({ readingSources: [{ link: "d3", passage: "dr1" }] }),
        vector: basis(99),
      },
      {
        id: "w-pub",
        title: "Building taste over a decade",
        status: "published",
        frontmatter_json: null,
        vector: basis(30, [1, 0.05]),
      },
    ];

    const res = buildIdeaThreads(highlights, writings);
    expect(res.summary.unwritten).toBe(1);
    expect(res.summary.in_draft).toBe(1);
    expect(res.summary.written).toBe(1);
    expect(res.threads.map((t) => t.status)).toEqual(["unwritten", "in_draft", "written"]);
    expect(res.threads[1].linked_writing).toMatchObject({ id: "w-draft", match_kind: "linked" });
    expect(res.threads[2].linked_writing).toMatchObject({ id: "w-pub", match_kind: "semantic" });
  });

  it("flags tension from explicit disagree/question stances and CLEF counterpoint traits", () => {
    const highlights: EmbeddedHighlight[] = [
      makeHighlight({ id: "a1", document_id: "d1", stance: "agree", vector: basis(40) }),
      makeHighlight({ id: "a2", document_id: "d2", stance: "disagree", vector: basis(40, [1, 0.05]) }),
      makeHighlight({ id: "c1", document_id: "d3", traits: { counterpoint: 0.78 }, vector: basis(60) }),
      makeHighlight({ id: "c2", document_id: "d4", vector: basis(60, [1, 0.05]) }),
    ];
    const res = buildIdeaThreads(highlights, []);
    expect(res.summary.with_tension).toBe(2);
    expect(res.threads.every((t) => t.has_tension)).toBe(true);
    const filtered = buildIdeaThreads(highlights, [], { tension: true });
    expect(filtered.threads).toHaveLength(2);
  });
});

describe("highlight stance and /v1/intelligence/threads + /ask", () => {
  it("maps locator.stance on create, supports explicit stance PATCH/clear, and rejects invalid values", async () => {
    const { db, env } = setupApp();
    db.prepare("INSERT INTO documents (id, kind, slug, title, body, visibility, created_at, updated_at) VALUES (?, 'link', 'essay-1', 'Essay', 'Body', 'private', ?, ?)")
      .run("doc-1", "2026-12-20T00:00:00Z", "2026-12-20T00:00:00Z");

    expect(stanceOf(undefined, { stance: "pushback" })).toBe("disagree");
    expect(stanceOf(undefined, { stance: "evidence" })).toBe("evidence");
    expect(stanceOf(undefined, { stance: "key_idea" })).toBeNull();

    const created = await createHighlight(env, {
      document_id: "doc-1",
      text: "Ambition always undermines contentment.",
      locator: { stance: "pushback" },
    });
    expect(created.stance).toBe("disagree");

    const updated = await updateHighlight(env, created.id, { stance: "question" });
    expect(updated.stance).toBe("question");

    const cleared = await updateHighlight(env, created.id, { stance: null });
    expect(cleared.stance).toBeNull();

    await expect(updateHighlight(env, created.id, { stance: "invalid" })).rejects.toThrow(/stance/i);
    expect((await getHighlight(env, created.id)).stance).toBeNull();
  });

  it("serves GET /v1/intelligence/threads and surfaces unwritten threads in POST /v1/intelligence/ask", async () => {
    const { db, env, app } = setupApp();
    const ts = "2026-12-20T12:00:00Z";
    const insertDoc = db.prepare("INSERT INTO documents (id, kind, slug, title, body, visibility, created_at, updated_at) VALUES (?, 'link', ?, ?, 'Body', 'private', ?, ?)");
    insertDoc.run("link-a", "on-ambition", "On Ambition", ts, ts);
    insertDoc.run("link-b", "on-contentment", "On Contentment", ts, ts);

    const insertHl = db.prepare("INSERT INTO highlights (id, document_id, text, kind, stance, created_at, updated_at) VALUES (?, ?, ?, 'highlight', ?, ?, ?)");
    insertHl.run("hl-a", "link-a", "Ambition creates momentum when tied to craft.", "agree", ts, ts);
    insertHl.run("hl-b", "link-b", "Ambition erodes contentment without deliberate limits.", "disagree", ts, ts);

    const vec = pack(Array.from(basis(10)));
    const insertEmb = db.prepare("INSERT INTO semantic_embeddings (item_key, kind, source_id, document_id, title, content_hash, vector, updated_at) VALUES (?, 'highlight', ?, ?, ?, ?, ?, ?)");
    insertEmb.run("hl:hl-a", "hl-a", "link-a", "On Ambition", "qwen3-0.6b:a", vec, ts);
    insertEmb.run("hl:hl-b", "hl-b", "link-b", "On Contentment", "qwen3-0.6b:b", vec, ts);

    const res = await app.request("/v1/intelligence/threads?status=unwritten", {
      headers: { Authorization: "Bearer owner" },
    }, env);
    expect(res.status).toBe(200);
    const json = await res.json<{ threads: { status: string; has_tension: boolean; source_count: number; passages: { stance: string | null }[] }[]; summary: { unwritten: number } }>();
    expect(json.summary.unwritten).toBe(1);
    expect(json.threads[0].status).toBe("unwritten");
    expect(json.threads[0].has_tension).toBe(true);
    expect(json.threads[0].source_count).toBe(2);

    const askRes = await app.request("/v1/intelligence/ask", {
      method: "POST",
      headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
      body: JSON.stringify({ q: "What ideas have I repeatedly highlighted but never written about?" }),
    }, env);
    expect(askRes.status).toBe(200);
    const askJson = await askRes.json<{ threads: { status: string }[]; highlights: { id: string; stance?: string | null }[] }>();
    expect(askJson.threads).toHaveLength(1);
    expect(askJson.threads[0].status).toBe("unwritten");
    expect(askJson.highlights.some((h) => h.id === "hl-b" && h.stance === "disagree")).toBe(true);
  });
});
