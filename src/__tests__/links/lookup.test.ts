import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import linksRoute from "../../routes/links";
import highlightsRoute from "../../routes/highlights";
import { testD1 } from "../helpers/d1";

const PAGE = `<html><head><meta property="og:title" content="Deep Work Essay"><meta property="og:site_name" content="Notes"></head>
<body><article><p>This essay explains how sustained attention compounds over years of deliberate practice and careful reading.</p>
<p>The second paragraph adds enough length for article extraction to succeed cleanly in tests.</p></article></body></html>`;

function setup() {
  const { DB } = testD1({ migrations: "all" });
  const env = { DB } as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.route("/v1/links", linksRoute);
  app.route("/v1/highlights", highlightsRoute);
  const send = (path: string, method = "GET", payload?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: payload !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      },
      env,
    );
  return { env, send };
}

describe("links lookup and found_via_url", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(PAGE, { headers: { "content-type": "text/html" } })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("returns saved: false without creating a link for unknown URLs", async () => {
    const { env, send } = setup();
    const res = await send("/v1/links/lookup?url=" + encodeURIComponent("https://example.com/never-saved?utm_source=x"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: false, link: null, highlights: [] });
    const count = await env.DB.prepare("SELECT count(*) AS n FROM links").first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("matches normalized URLs and trailing-slash variants and returns highlights", async () => {
    const { send } = setup();
    const saveRes = await send("/v1/links", "POST", {
      url: "https://example.com/deep-work?utm_source=newsletter",
      found_via_url: "https://news.ycombinator.com/item?id=123&utm_medium=web",
    });
    expect(saveRes.status).toBe(201);
    const saved = (await saveRes.json()) as { id: string; found_via_url?: string };
    expect(saved.found_via_url).toBe("https://news.ycombinator.com/item?id=123");

    const hlRes = await send("/v1/highlights", "POST", {
      document_id: saved.id,
      text: "sustained attention compounds over years",
      prefix: "explains how ",
      suffix: " of deliberate",
      color: "blue",
      locator: { stance: "writing_seed" },
    });
    expect(hlRes.status).toBe(201);

    // Lookup with trailing slash and tracking params
    const lookupRes = await send("/v1/links/lookup?url=" + encodeURIComponent("https://example.com/deep-work/?fbclid=abc#top"));
    expect(lookupRes.status).toBe(200);
    const data = (await lookupRes.json()) as {
      saved: boolean;
      link: { id: string; found_via_url?: string };
      highlights: Array<{ text: string; color: string; locator: { stance: string } }>;
    };
    expect(data.saved).toBe(true);
    expect(data.link.id).toBe(saved.id);
    expect(data.link.found_via_url).toBe("https://news.ycombinator.com/item?id=123");
    expect(data.highlights).toHaveLength(1);
    expect(data.highlights[0].text).toBe("sustained attention compounds over years");
    expect(data.highlights[0].color).toBe("blue");
    expect(data.highlights[0].locator).toEqual({ stance: "writing_seed" });

    // Re-saving preserves existing found_via_url
    const resave = await send("/v1/links", "POST", {
      url: "https://example.com/deep-work",
      found_via_url: "https://other.example/ref",
    });
    const resaved = (await resave.json()) as { found_via_url?: string };
    expect(resaved.found_via_url).toBe("https://news.ycombinator.com/item?id=123");
  });
});
