import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { testD1 } from "../helpers/d1";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import history from "../../routes/history";

const window = "start=2026-03-08T01:50:00-05:00&end=2026-03-08T03:10:00-04:00";

function setup() {
  const { db, DB } = testD1({
    migrations: ["0002_content", "0025_documents", "0026_highlights", "0046_data_versions", "0064_books"],
    sql: `
      INSERT INTO documents(id,kind,title,slug,body,frontmatter_json,created_at,updated_at)
      VALUES ('j','journal','date','j','A moment','{"happened_at":"2026-03-08T06:50:00Z"}','later','later'),
        ('other','journal','date','other','No time',NULL,'2026-03-08T06:55:00Z','later'),
        ('l','link','Link','l','body',NULL,'later','later');
      INSERT INTO links(document_id,url) VALUES ('l','https://example.org');
      INSERT INTO books(id,title,format,file_key,file_size,sha256,added_at,updated_at)
      VALUES ('b','A book','epub','private',3,'hash','later','later');
      INSERT INTO book_sessions(id,book_id,started_at,ended_at,created_at) VALUES
        ('over','b','2026-03-08T06:40:00Z','2026-03-08T07:20:00Z','later'),
        ('before','b','2026-03-08T06:30:00Z','2026-03-08T06:50:00Z','later'),
        ('after','b','2026-03-08T07:10:00Z','2026-03-08T07:12:00Z','later');
      INSERT INTO highlights(id,document_id,text,kind,created_at,updated_at) VALUES
        ('a','book:b','Passage','highlight','2026-03-08T07:01:00Z','later'),
        ('b','l','Quote','highlight','2026-03-08T07:01:00Z','later'),
        ('c','l','Note','note','2026-03-08T07:01:00Z','later'),
        ('d','book:b','Marker','bookmark','2026-03-08T07:01:00Z','later');
      INSERT INTO photos(url,shot_at) VALUES ('private','2026-03-08T03:01:00-04:00'),
        ('other','2026-03-08T07:10:00Z'),('no-zone','2026-03-08T07:00:00'),('date','2026-03-08');
    `,
  });
  const root = new Hono<{ Bindings: Env }>();
  root.use("/v1/*", requireAuth);
  root.route("/v1/history", history);
  const get = (query = window, token = "owner") => root.request("/v1/history?" + query,
    { headers: { Authorization: "Bearer " + token } }, { DB, API_TOKEN: "owner", SITE_TOKEN: "site" } as Env);
  return { db, get };
}

describe("Connected Day", () => {
  it("matches only timed events in the requested window across a clock change and pages through ties", async () => {
    const { get } = setup();
    const first = await get(window + "&limit=3");
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("private, no-store");
    expect(first.headers.has("ETag")).toBe(false);
    const page = await first.json() as { items: unknown[]; next_cursor: string };
    expect(page.items).toEqual([
      expect.objectContaining({ kind: "book", id: "over", book_id: "b", at: "2026-03-08T06:50:00.000Z", ended_at: "2026-03-08T07:10:00.000Z" }),
      expect.objectContaining({ kind: "journal", id: "j", title: "A moment" }),
      expect.objectContaining({ kind: "highlight", id: "a", book_id: "b" }),
    ]);
    expect(await (await get(window + "&cursor=" + page.next_cursor)).json()).toEqual({
      items: [expect.objectContaining({ kind: "highlight", id: "b", link_id: "l" }),
        expect.objectContaining({ kind: "photo", id: "1", at: "2026-03-08T07:01:00.000Z" })],
      next_cursor: null,
    });
  });

  it("keeps records whose local date differs from UTC and sessions spanning several days", async () => {
    const { db, get } = setup();
    db.exec(`UPDATE highlights SET created_at='2026-03-07T20:59:00-10:00' WHERE id='a';
      UPDATE photos SET shot_at='2026-03-07T23:04:00-08:00' WHERE id=1;
      UPDATE book_sessions SET started_at='2026-03-02T20:01:00Z' WHERE id='over';`);
    const result = await (await get()).json() as { items: { id: string; at: string }[] };
    expect(result.items.map(row => row.id)).toEqual(["over", "j", "a", "b", "1"]);
    expect(result.items.at(-1)?.at).toBe("2026-03-08T07:04:00.000Z");
  });

  it("drops deleted sources immediately without a change to Places", async () => {
    const { db, get } = setup();
    await get();
    db.exec("UPDATE documents SET deleted_at='now'; UPDATE books SET deleted_at='now';");
    expect(await (await get()).json()).toEqual({ items: [expect.objectContaining({ kind: "photo" })], next_cursor: null });
  });

  it("keeps the website out, and rejects unbounded, inverted or invalid windows", async () => {
    const { get } = setup();
    expect((await get(window, "site")).status).toBe(403);
    for (const query of ["", "start=2026-03-08&end=2026-03-09", window.replace("03:10:00", "01:10:00"),
      window.replace("start=2026", "start=2025"), window + "&cursor=x"]) {
      expect((await get(query)).status).toBe(400);
    }
  });
});
