import { afterEach, describe, expect, it } from "vitest";
import type { Env } from "../../types/env";
import { allMigrations, testD1, type TestD1 } from "../helpers/d1";
import projectsRoute from "../../routes/projects";
import projectMediaRoute from "../../routes/project-media";

// A project's cover, gallery and video (0062): written by POST, PUT and PATCH,
// read only from GET /v1/projects/{id}. The list the website reads keeps its
// old body, and a PUT that doesn't mention media leaves it alone.

const COVER = { url: "https://media.example.com/projects/a.jpg", key: "projects/a.jpg", alt: "The home screen" };
const SHOT = { url: "https://media.example.com/projects/b.png", key: "projects/b.png", alt: null };
const VIDEO = { url: "https://media.example.com/projects/c.mp4", key: "projects/c.mp4", poster: "https://media.example.com/projects/d.jpg" };

let d1: TestD1 | undefined;
afterEach(() => { d1?.db.close(); d1 = undefined; });

function setup(migrations: string[] | "all" = "all") {
  d1 = testD1({ migrations });
  d1.db.prepare("INSERT INTO projects (title, published, created_at) VALUES (?, 1, ?)").run("Atlas", "2026-01-01T00:00:00Z");
  const env = { DB: d1.DB } as Env;
  const send = (method: string, path: string, body: unknown) => projectsRoute.request(path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }, env);
  const get = async (path: string) => {
    const res = await projectsRoute.request(path, undefined, env);
    expect(res.status).toBe(200);
    return res.json() as Promise<Record<string, unknown>>;
  };
  return { send, get, db: d1.db };
}

describe("project media", () => {
  it("reads empty media for a project that has none", async () => {
    const { get } = setup();
    const project = await get("/1");
    expect(project.cover).toBeNull();
    expect(project.gallery).toEqual([]);
    expect(project.video).toBeNull();
  });

  it("PATCH sets cover, gallery and video, and GET /:id returns them", async () => {
    const { send, get } = setup();
    const res = await send("PATCH", "/1", { cover: COVER, gallery: [COVER, SHOT], video: VIDEO });
    expect(res.status).toBe(200);
    const project = await get("/1");
    expect(project.cover).toEqual(COVER);
    expect(project.gallery).toEqual([COVER, SHOT]);
    expect(project.video).toEqual(VIDEO);
    expect(project).not.toHaveProperty("cover_json");
  });

  it("keeps the list's body as it was: no media fields, no media columns", async () => {
    const { send, get } = setup();
    const before = await get("/");
    await send("PATCH", "/1", { cover: COVER, gallery: [SHOT], video: VIDEO });
    const after = (await get("/")) as unknown as Array<Record<string, unknown>>;
    expect(Object.keys(after[0]).sort()).toEqual(Object.keys((before as unknown as Array<Record<string, unknown>>)[0]).sort());
    for (const key of ["cover", "gallery", "video", "cover_json", "gallery_json", "video_json"]) {
      expect(after[0]).not.toHaveProperty(key);
    }
  });

  it("null clears one field and leaves the others", async () => {
    const { send, get, db } = setup();
    await send("PATCH", "/1", { cover: COVER, video: VIDEO });
    await send("PATCH", "/1", { cover: null });
    const project = await get("/1");
    expect(project.cover).toBeNull();
    expect(project.video).toEqual(VIDEO);
    const row = db.prepare("SELECT cover_json FROM projects WHERE id = 1").get() as { cover_json: string | null };
    expect(row.cover_json).toBeNull();
  });

  it("a PUT without media keeps it; a PUT with media replaces it", async () => {
    const { send, get } = setup();
    await send("PATCH", "/1", { cover: COVER, gallery: [SHOT] });
    expect((await send("PUT", "/1", { title: "Atlas 2" })).status).toBe(200);
    let project = await get("/1");
    expect(project.title).toBe("Atlas 2");
    expect(project.cover).toEqual(COVER);
    expect(project.gallery).toEqual([SHOT]);
    await send("PUT", "/1", { title: "Atlas 3", gallery: [] });
    project = await get("/1");
    expect(project.gallery).toEqual([]);
    expect(project.cover).toEqual(COVER);
  });

  it("POST stores media it is sent", async () => {
    const { send, get } = setup();
    expect((await send("POST", "/", { title: "Beacon", published: true, cover: COVER })).status).toBe(201);
    const project = await get("/2");
    expect(project.cover).toEqual(COVER);
    expect(project.gallery).toEqual([]);
  });

  it("refuses a url that isn't https, and too many pictures", async () => {
    const { send } = setup();
    expect((await send("PATCH", "/1", { cover: { url: "http://example.com/a.jpg" } })).status).toBe(400);
    expect((await send("PATCH", "/1", { video: { url: "javascript:alert(1)" } })).status).toBe(400);
    expect((await send("PATCH", "/1", { gallery: Array.from({ length: 25 }, () => SHOT) })).status).toBe(400);
  });

  it("works before 0062 is applied: reads are empty and writes without media still succeed", async () => {
    const { send, get } = setup(allMigrations().filter((name) => name < "0062"));
    expect((await send("PUT", "/1", { title: "Atlas" })).status).toBe(200);
    expect((await send("POST", "/", { title: "Beacon" })).status).toBe(201);
    const project = await get("/1");
    expect(project.cover).toBeNull();
    expect(project.gallery).toEqual([]);
  });
});

describe("POST /v1/project-media/upload", () => {
  const upload = (contentType: string, size = 4) => {
    const objects = new Map<string, string | undefined>();
    const env = {
      R2_PUBLIC_BASE_URL: "https://media.example.com",
      R2_BUCKET: {
        async put(key: string, value: ReadableStream, options?: { httpMetadata?: { contentType?: string } }) {
          await new Response(value).arrayBuffer();
          objects.set(key, options?.httpMetadata?.contentType);
          return {};
        },
      } as unknown as R2Bucket,
    } as Env;
    const request = projectMediaRoute.request("/upload", {
      method: "POST", headers: { "Content-Type": contentType, "Content-Length": String(size) }, body: new Uint8Array(size),
    }, env);
    return { request, objects };
  };

  it("stores a video under projects/ and answers its url and key", async () => {
    const { request, objects } = upload("video/mp4");
    const res = await request;
    expect(res.status).toBe(201);
    const body = await res.json() as { key: string; url: string; content_type: string };
    expect(body.key).toMatch(/^projects\/[0-9a-f-]+\.mp4$/);
    expect(body.url).toBe(`https://media.example.com/${body.key}`);
    expect(body.content_type).toBe("video/mp4");
    expect(objects.get(body.key)).toBe("video/mp4");
  });

  it("stores a picture, and refuses SVG and HTML", async () => {
    expect((await upload("image/heic").request).status).toBe(201);
    expect((await upload("image/svg+xml").request).status).toBe(415);
    expect((await upload("text/html").request).status).toBe(415);
  });
});
