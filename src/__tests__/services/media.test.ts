import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Env } from "../../types/env";
import linksRoute from "../../routes/links";
import { isPublicHttpUrl, mirrorArticleMedia } from "../../services/links/media";

function mockR2() {
  const objects = new Map<string, { body: ArrayBuffer; contentType: string }>();
  return {
    objects,
    bucket: {
      head: vi.fn(async (key: string) => (objects.has(key) ? { key, size: objects.get(key)!.body.byteLength } : null)),
      put: vi.fn(async (key: string, body: ArrayBuffer, opts?: { httpMetadata?: { contentType?: string } }) => {
        objects.set(key, { body, contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream" });
        return { key };
      }),
      get: vi.fn(async (key: string) => {
        const hit = objects.get(key);
        if (!hit) return null;
        return { body: hit.body, size: hit.body.byteLength };
      }),
      delete: vi.fn(async (key: string | string[]) => {
        for (const k of [key].flat()) objects.delete(k);
      }),
    },
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("private reader media mirroring", () => {
  it("rejects private, loopback, link-local, metadata, and credentialed URLs", () => {
    for (const bad of [
      "http://localhost/a.png",
      "http://127.0.0.1/a.png",
      "http://10.0.0.5/a.png",
      "http://172.16.0.1/a.png",
      "http://192.168.1.1/a.png",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/a.png",
      "https://user:pass@example.org/a.png",
      "http://internal.local/a.png",
      "file:///etc/passwd",
    ]) {
      expect(isPublicHttpUrl(bad), bad).toBeNull();
    }
    expect(isPublicHttpUrl("https://cdn.example.org/fig.png")?.hostname).toBe("cdn.example.org");
  });

  it("mirrors images into R2_PRIVATE deduplicated by SHA-256, leaves failures untouched, and serves via GET /v1/links/media/:name", async () => {
    const { bucket, objects } = mockR2();
    const publicPut = vi.fn();
    const env = {
      API_BASE_URL: "https://api.anuragd.me",
      R2_PRIVATE: bucket,
      R2_BUCKET: { put: publicPut },
    } as unknown as Env;

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "https://cdn.example.org/a.png" || url === "https://cdn.example.org/dup.png") {
        return new Response(pngBytes, { headers: { "Content-Type": "image/png" } });
      }
      if (url === "https://cdn.example.org/eq.svg") {
        return new Response(svgBytes, { headers: { "Content-Type": "image/svg+xml" } });
      }
      return new Response("not found", { status: 404 });
    }));

    const md = [
      '![Chart](https://cdn.example.org/a.png "Figure 1")',
      "![](https://cdn.example.org/dup.png)",
      "![](https://cdn.example.org/eq.svg)",
      "![](https://cdn.example.org/missing.png)",
      "![](http://127.0.0.1/secret.png)",
    ].join("\n\n");

    const { markdown, pending } = await mirrorArticleMedia(env, md, "https://example.org/post");
    expect(pending).toBe(false);
    expect(publicPut).not.toHaveBeenCalled();
    expect(objects.size).toBe(2); // dup.png deduplicated with a.png
    const urls = [...markdown.matchAll(/!\[[^\]]*\]\((https:\/\/api\.anuragd\.me\/v1\/links\/media\/([0-9a-f]{64}\.(?:png|svg)))/g)];
    expect(urls).toHaveLength(3);
    expect(urls[0][1]).toBe(urls[1][1]);
    expect(markdown).toContain('"Figure 1"');
    expect(markdown).toContain("![](https://cdn.example.org/missing.png)");
    expect(markdown).toContain("![](http://127.0.0.1/secret.png)");

    const app = new Hono<{ Bindings: Env }>().route("/v1/links", linksRoute);
    const pngName = urls[0][2];
    const svgName = urls[2][2];

    const res = await app.request(`/v1/links/media/${pngName}`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toContain("private");
    const etag = res.headers.get("ETag")!;

    const res304 = await app.request(`/v1/links/media/${pngName}`, { headers: { "If-None-Match": etag } }, env);
    expect(res304.status).toBe(304);

    const svgRes = await app.request(`/v1/links/media/${svgName}`, {}, env);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(svgRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const badRes = await app.request("/v1/links/media/%2e%2e%2Fsecret.png", {}, env);
    expect(badRes.status).toBe(404);
    const badHash = await app.request("/v1/links/media/not-a-hash.png", {}, env);
    expect(badHash.status).toBe(404);
  });

  it("caps downloads per pass at 25 and reports pending: true for follow-up passes", async () => {
    const { bucket } = mockR2();
    const env = { API_BASE_URL: "https://api.anuragd.me", R2_PRIVATE: bucket } as unknown as Env;
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      new Response(new TextEncoder().encode(url), { headers: { "Content-Type": "image/png" } }),
    ));
    const md = Array.from({ length: 28 }, (_, i) => `![](https://cdn.example.org/${i}.png)`).join("\n\n");
    const pass1 = await mirrorArticleMedia(env, md);
    expect(pass1.pending).toBe(true);
    expect((pass1.markdown.match(/\/v1\/links\/media\//g) ?? []).length).toBe(25);
    const pass2 = await mirrorArticleMedia(env, pass1.markdown);
    expect(pass2.pending).toBe(false);
    expect((pass2.markdown.match(/\/v1\/links\/media\//g) ?? []).length).toBe(28);
  });
});
