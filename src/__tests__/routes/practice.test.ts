import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { testD1 } from "../helpers/d1";
import type { Env } from "../../types/env";
import { requireAuth } from "../../middleware/auth";
import { createDocument, insertDocument, saveDocument, setPublished } from "../../services/documents";
import { practiceSnapshot } from "../../schemas/practice";
import practice from "../../routes/practice";

const defaults = { minutes: 30, reading: 5, writing: 3, speaking: 2, reflection: 1, publishing: 1 };
const goals = { ...defaults, minutes: 10, reading: 4, reflection: 0, publishing: 3 };
const period = "?year=2027&tz=America%2FNew_York";

function setup() {
  const { db, DB } = testD1({ migrations: "all" });
  const env = { DB, API_TOKEN: "owner", SITE_TOKEN: "site" } as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.use("/v1/*", requireAuth);
  app.route("/v1/practice", practice);
  const send = (path: string, method = "GET", payload?: unknown, token = "owner") =>
    app.request("/v1/practice" + path, {
      method, headers: token ? { Authorization: "Bearer " + token } : {},
      body: JSON.stringify(payload),
    }, env);
  const get = async (query = period) => practiceSnapshot.parse(await (await send(query)).json());
  const patch = (body: unknown) => send("", "PATCH", body);
  const put = (body: unknown) => send("/day", "PUT", body);
  return { env, db, send, get, patch, put };
}

describe("Private practice", () => {
  it("requires the owner for reads and writes, and serves an uncached, empty initial state", async () => {
    const { send } = setup();
    const first = await send(period);
    expect(first.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await first.json()).toEqual({ goals: defaults, days: [], picks: [] });
    for (const [path, method] of [[period, "GET"], ["", "PATCH"], ["/day", "PUT"]]) {
      expect((await send(path, method, undefined, "")).status).toBe(401);
      expect((await send(path, method, undefined, "site")).status).toBe(403);
    }
  });

  it("joins fractional reading, practice and publications by local day across the year boundary", async () => {
    const { db, get, put } = setup();
    db.exec(`
      INSERT INTO reading_days(day, document_id, minutes) VALUES
        ('2026-12-25', 'too early', 1), ('2026-12-26', 'outside the year but within the week', 1),
        ('2026-12-31','a',1.25), ('2026-12-31','b',0.5), ('2028-01-01','next year',4);
      INSERT INTO book_sessions(id,book_id,started_at,ended_at,created_at) VALUES
        ('b','book','2027-01-01T04:58:00Z','2027-01-01T05:00:30Z','later'),
        ('c','book','2028-01-01T01:30:00Z','2028-01-01T01:33:00Z','later'),
        ('d','book','2028-01-01T05:00:00Z','2028-01-01T05:33:00Z','later');
      INSERT INTO posts(slug,title,published_at) VALUES
        ('first','First','2027-01-01T04:59:00Z'), ('second','Second','2026-12-31'),
        ('draft','Draft',NULL), ('summer','Summer','2027-07-01T04:00:00Z');`);
    for (const kind of ["spoken", "reflected", "written", "written"]) {
      expect((await put({ day: "2026-12-31", kind })).status).toBe(200);
    }
    expect((await get()).days).toEqual([
      expect.objectContaining({ day: "2026-12-26", minutes: 1 }),
      { day: "2026-12-31", minutes: 3.75, book_minutes: 2, written: true, spoken: true, reflected: true, published: true, publications: 2 },
      expect.objectContaining({ day: "2027-01-01", minutes: 0.5, book_minutes: 0.5 }),
      { day: "2027-07-01", minutes: 0, written: false, spoken: false, reflected: false, published: true, publications: 1 },
      expect.objectContaining({ day: "2027-12-31", minutes: 3 }),
    ]);
    expect((await get("?year=2027")).days.find(row => row.day === "2027-01-01"))
      .toMatchObject({ minutes: 2.5, published: true, publications: 1, written: false });
  });

  it("includes older finished articles once and excludes deleted or already tracked estimates", async () => {
    const { db, get } = setup();
    db.exec(`
      INSERT INTO documents(id,kind,title,slug,created_at,updated_at,deleted_at) VALUES
        ('old','link','A','a','2027-01-01','2027-01-01',NULL),
        ('timed','link','B','b','2027-01-01','2027-01-01',NULL),
        ('removed','link','C','c','2027-01-01','2027-01-01','2027-01-02');
      INSERT INTO links(document_id,url,reading_minutes,read_at) VALUES
        ('old','https://example.com/a',20,'2027-01-01T10:00:00Z'),
        ('timed','https://example.com/b',60,'2027-01-01T11:00:00Z'),
        ('removed','https://example.com/c',30,'2027-01-01T13:00:00Z');
      INSERT INTO reading_days(day,document_id,minutes) VALUES ('2027-01-01','timed',10.6);`);
    expect((await get()).days).toEqual([expect.objectContaining({ day: "2027-01-01", minutes: 30.6 })]);
  });

  it("splits book time at midnight and counts overlaps once across the spring clock change", async () => {
    const { db, get } = setup();
    db.exec(`INSERT INTO book_sessions(id,book_id,started_at,ended_at,created_at) VALUES
      ('mac','b','2027-03-14T06:59:00Z','2027-03-14T07:04:00Z','later'),
      ('phone','b','2027-03-14T04:57:00Z','2027-03-14T07:01:00Z','later'),
      ('other','c','2027-03-14T05:01:00Z','2027-03-14T05:02:00Z','later'),
      ('night','b','2027-03-15T03:59:00Z','2027-03-15T04:03:00Z','later');`);
    expect((await get()).days.map(({ day, minutes }) => [day, minutes])).toEqual([
      ["2027-03-13", 3], ["2027-03-14", 125], ["2027-03-15", 3],
    ]);
  });

  it("credits real edits, including shorter revisions, without counting titles, moves, publication or rejected saves", async () => {
    const { env, get, db } = setup();
    const date = (day: number) => new Date(Date.UTC(2027, 0, day, 18, 15));
    const draft = await createDocument(env, { kind: "writing", title: "A", body: "# A\n\n" }, date(1));
    const { id } = draft;
    await saveDocument(env, id, { version: 1, title: "B", body: "# B\r\n" }, date(2));
    await saveDocument(env, id, { version: 2, body: "# B\n\nA very long first sentence." }, date(3));
    await saveDocument(env, id, { version: 3, folder: "Moved" }, date(4));
    await saveDocument(env, id, { version: 4, body: "# B\n\nConcise." }, date(5));
    await saveDocument(env, id, { version: 5, title: "C", body: "# C\n\nConcise.\n" }, date(6));
    await expect(saveDocument(env, id, { version: 4, body: "Rejected" }, date(7))).rejects.toMatchObject({ status: 409 });
    await setPublished(env, id, true, 6, date(8));
    await createDocument(env, { kind: "note", body: "No writing credit" }, date(9));
    await createDocument(env, { kind: "writing", body: "A new piece." }, date(10));
    await createDocument(env, { kind: "writing", body: "A second piece." }, date(10));
    const imported = await insertDocument(env, { kind: "writing", body: "An import." }, date(11), "vault:writing");
    await saveDocument(env, imported.row.id, { version: 1, body: "A revision." }, date(12));
    const { days } = await get();
    expect(days.filter(d => d.written).map(d => d.day)).toEqual(["2027-01-03", "2027-01-05", "2027-01-10", "2027-01-12"]);
    expect(days.filter(d => d.published).map(d => d.day)).toEqual(["2027-01-08"]);
    expect(db.prepare("SELECT * FROM practice_writing ORDER BY at").all()).toEqual(
      ["03", "05", "10", "12"].map(day => ({ at: `2027-01-${day}T18:15:00Z` })),
    );
  });

  it("credits the private Writing folder on both create and revision, without counting ordinary notes", async () => {
    const { env, get } = setup();
    const day = (n: number) => new Date(Date.UTC(2027, 1, n, 16));
    const page = await createDocument(env, { kind: "note", folder: "Writing", body: "# A\n\nIdea" }, day(1));
    await saveDocument(env, page.id, { version: 1, body: "# A\n\nA revision" }, day(2));
    await saveDocument(env, page.id, { version: 2, folder: "Other", body: "More" }, day(3));
    expect((await get()).days.filter(d => d.written).map(d => d.day)).toEqual(["2027-02-01", "2027-02-02"]);
  });

  it("merges edits from the reading dial and an older Practice form without resetting other goals", async () => {
    const { get, patch } = setup();
    expect((await patch({ goals: { minutes: 17 } })).status).toBe(200);
    expect((await get()).goals).toEqual({ ...defaults, minutes: 17 });
    await patch({ goals: { reading: 4, publishing: 0 } });
    await patch({ goals: { minutes: 45 } });
    await patch({ goals: { writing: 1 } });
    expect((await get("?year=2028")).goals).toEqual({ ...defaults, minutes: 45, reading: 4, publishing: 0, writing: 1 });
  });

  it("mutates one pick at a time, keeps goals across years and never publishes a photo", async () => {
    const { db, get, patch } = setup();
    db.exec("INSERT INTO photos(id,url,published) VALUES(2,'one',0),(10,'two',0)");
    for (const id of [10, 2, 2]) expect((await patch({ pick: { id, selected: true } })).status).toBe(200);
    expect((await patch({ goals })).status).toBe(200);
    expect(await get("?year=2028")).toEqual({ goals, days: [], picks: [2, 10] });
    expect(db.prepare("SELECT SUM(published) FROM photos").get()).toEqual({ "SUM(published)": 0 });
    expect((await patch({ pick: { id: 3, selected: true } })).status).toBe(404);
    for (let i = 0; i < 2; i++) expect((await patch({ pick: { id: 10, selected: false } })).status).toBe(200);
    expect((await get()).picks).toEqual([2]);
    db.exec("DELETE FROM photos WHERE id = 2");
    expect(await get()).toEqual({ goals, days: [], picks: [] });
  });

  it("rejects invalid windows, invalid days, mixed requests, private payloads and out-of-range goals", async () => {
    const { send, get, patch, put } = setup();
    for (const query of ["", "?year=1800", "?year=2027.5", "?year=2027&tz=Bad%2FZone"]) {
      expect((await send(query)).status).toBe(400);
    }
    for (const body of [
      { kind: "spoken", day: "2027-02-29" }, { kind: "spoken", day: "2027-01-01", audio: "private" },
      { kind: "published", day: "2027-01-01" }, { kind: "spoken", day: "2027-01-01T00:00:00Z" },
    ]) expect((await put(body)).status).toBe(400);
    for (const body of [
      { goals: { ...goals, minutes: 0 } }, { goals: { ...goals, writing: 8 } }, { goals: { ...goals, publishing: 13 } },
      { goals, pick: { id: 1, selected: false } }, { goals: {} }, { goals: { minutes: 121 } },
      { goals: { unknown: 1 } }, { goals: { minutes: 2.5 } }, { pick: { id: 0, selected: false } },
    ]) expect((await patch(body)).status).toBe(400);
    expect(await get()).toEqual({ goals: defaults, days: [], picks: [] });
  });
});
