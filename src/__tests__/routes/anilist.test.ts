import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireAuth } from "../../middleware/auth";
import route from "../../routes/anilist";
import { readAniList, syncAniList } from "../../services/anilist";
import type { Env } from "../../types/env";

const tick = Date.UTC(2026, 11, 20, 12);
const interval = 15 * 60_000;

function setup() {
  const objects = new Map<string, { etag: string; customMetadata: object; json: () => Promise<unknown> }>();
  const get = async (key: string) => objects.get(key) ?? null;
  const put = vi.fn(async (key: string, text: string, options: R2PutOptions) => {
    const previous = objects.get(key);
    expect(options.onlyIf).toEqual(previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" });
    objects.set(key, { etag: String(text.length), customMetadata: options.customMetadata!, json: async () => JSON.parse(text) });
    return objects.get(key);
  });
  const env = { ANILIST_USER_ID: "42", API_TOKEN: "owner", SITE_TOKEN: "site", R2_PRIVATE: { head: get, get, put } } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/anilist", route);
  const read = (token = "") => app.request("/v1/anilist", { headers: token ? { authorization: "Bearer " + token } : {} }, env);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  return { env, put, read, fetch };
}

function page(type: string, ids = [10], hasNextPage = false, progress = 23) {
  return Response.json({ data: { User: { id: 42, name: "reader" }, Page: {
    pageInfo: { hasNextPage }, mediaList: ids.map(mediaId => ({
      userId: 42, mediaId, status: "CURRENT", progress, progressVolumes: type === "MANGA" ? 2 : null,
      score: 0, updatedAt: mediaId, notes: "private",
      media: { type, title: { english: null, romaji: "Title" }, chapters: null, episodes: 26,
        coverImage: { large: "https://s4.anilist.co/image.jpg" } },
    })),
  } } });
}

afterEach(() => vi.unstubAllGlobals());

describe("AniList background sync", () => {
  it("syncs once per quarter hour, requests only signed OS pages, then serves only the owner", async () => {
    const { env, fetch, put, read } = setup();
    await syncAniList({ ...env, ANILIST_USER_ID: undefined }, tick);
    expect((await read("owner")).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(page("MANGA", [10], true)).mockResolvedValueOnce(page("MANGA", [15]))
      .mockResolvedValueOnce(page("ANIME"));
    await syncAniList(env, tick);
    await syncAniList(env, tick);
    await syncAniList(env, tick + 300_000);
    expect(fetch.mock.calls.map(([url, options]) => {
      expect(url).toBe("https://os.anuragd.me/api/integrations/anilist");
      expect(options.redirect).toBe("manual");
      expect(JSON.stringify(options)).not.toContain("owner");
      const auth = options.headers.Authorization;
      expect(auth).toMatch(/^AniList v1:anilist:\d{13}:42:(MANGA|ANIME):\d+\.[a-f0-9]{64}$/);
      const [, , , , kind, page] = auth.split(".")[0].split(":");
      return [kind, Number(page)];
    })).toEqual([["MANGA", 1], ["MANGA", 2], ["ANIME", 1]]);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await read()).status).toBe(401);
    expect((await read("site")).status).toBe(403);
    const result = await read("owner");
    expect(result.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await result.json()).toMatchObject({
      username: "reader", manga: [{ id: 15, total: null, volumes: 2 }, { id: 10, progress: 23 }],
      anime: [{ id: 10, total: 26, progress: 23, score: null, title: "Title" }],
    });
    expect(JSON.stringify(await readAniList(env))).not.toContain("private");
    expect(await readAniList({ ...env, ANILIST_USER_ID: "43" })).toBeNull();
  });

  it("recovers on a delayed tick or after a missed quarter-hour trigger", async () => {
    const { env, fetch, put } = setup();
    fetch.mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(page("MANGA")).mockResolvedValueOnce(page("ANIME"))
      .mockResolvedValueOnce(page("MANGA", [10], false, 24)).mockResolvedValueOnce(page("ANIME"));
    await expect(syncAniList(env, tick)).rejects.toThrow("AniList HTTP 503");
    await syncAniList(env, tick + 300_000);
    await syncAniList(env, tick + 600_000);
    await syncAniList(env, tick + interval + 300_000);
    expect(put).toHaveBeenCalledTimes(2);
    expect((await readAniList(env))?.manga[0].progress).toBe(24);
  });

  it("reflects corrections, removals and empty lists without accumulating old progress", async () => {
    const { env, fetch } = setup();
    fetch.mockResolvedValueOnce(page("MANGA", [1, 2])).mockResolvedValueOnce(page("ANIME"))
      .mockResolvedValueOnce(page("MANGA", [1], false, 2)).mockResolvedValueOnce(page("ANIME", []));
    await syncAniList(env, tick);
    await syncAniList(env, tick + interval);
    await syncAniList(env, tick);
    expect(await readAniList(env)).toMatchObject({ manga: [{ id: 1, progress: 2 }], anime: [] });
  });

  it.each([
    ["redirect", () => Response.redirect("https://example.org/")],
    ["rate limit", () => new Response("", { status: 429 })],
    ["partial GraphQL data", () => Response.json({ ...{ data: null }, errors: [{ message: "failure" }] })],
    ["invalid media", () => page("MANGA")],
    ["overlapping titles", () => page("ANIME", [9, 9])],
    ["broken page", () => page("ANIME", [], true)],
  ] as const)("keeps both lists after a second-list failure (%s) and recovers next tick", async (_, failure) => {
    const { env, fetch, put } = setup();
    fetch.mockResolvedValueOnce(page("MANGA")).mockResolvedValueOnce(page("ANIME"))
      .mockResolvedValueOnce(page("MANGA", [])).mockResolvedValueOnce(failure())
      .mockResolvedValueOnce(page("MANGA", [8])).mockResolvedValueOnce(page("ANIME"));
    await syncAniList(env, tick);
    const saved = await readAniList(env);
    await expect(syncAniList(env, tick + interval)).rejects.toThrow();
    expect(await readAniList(env)).toEqual(saved);
    expect(put).toHaveBeenCalledTimes(1);
    await syncAniList(env, tick + 2 * interval);
    expect((await readAniList(env))?.manga[0].id).toBe(8);
  });
});
