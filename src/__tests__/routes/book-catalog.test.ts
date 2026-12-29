import { afterEach, describe, expect, it, vi } from "vitest";
import { testD1 } from "../helpers/d1";
import shelf from "../../routes/shelf";
import type { Env } from "../../types/env";

const book = { type: "book", title: "Grit: The Power of Passion and Perseverance", author: "Duckworth, Angela" };
const work = {
  key: "/works/OL17361140W", title: "Grit", author_name: ["Angela Duckworth"],
  editions: { docs: [{ title: "Grit", subtitle: "The Power of Passion and Perseverance", isbn: ["1501111108", "9781501111105"] }] },
};
const record = { title: "Grit", works: [{ key: work.key }], isbn_13: ["9781501111105"] };

function setup() {
  const { DB, db } = testD1({ migrations: "all" });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as ExecutionContext;
  const save = (data: unknown, id?: number) => shelf.request(id ? "/" + id : "/", {
    method: id ? "PATCH" : "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json" },
  }, { DB } as Env, ctx);
  const read = (id = 1) => db.prepare("SELECT * FROM shelf_items WHERE id = ?").get(id);
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ docs: [work] }));
  vi.stubGlobal("fetch", fetch);
  return { save, read, fetch, pending };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shelf book catalog", () => {
  it("saves a private book immediately and fills only a verified reference in the background", async () => {
    const { save, read, pending, fetch } = setup();
    let finish!: (value: Response) => void;
    fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const res = await save({ ...book, published: false, note: "personal note", url: "https://shop.example/123" });
    expect(res.status).toBe(201);
    expect(read()).toMatchObject({ isbn: null });
    expect(pending).toHaveLength(1);
    finish(Response.json(record));
    await Promise.all(pending);
    expect(read()).toMatchObject({ isbn: "9781501111105", published: 0, note: "personal note", url: "https://shop.example/123" });
    const [query, detail] = fetch.mock.calls.map(([url]) => new URL(url));
    expect(query.searchParams.get("author")).toBe("Angela Duckworth");
    expect(query.searchParams.get("title")).toBe("Grit");
    expect(detail.href).toBe("https://openlibrary.org/isbn/9781501111105.json");
    expect(JSON.stringify(fetch.mock.calls)).not.toMatch(/personal note|shop\.example/);
  });

  it("can complete a saved title when the author is supplied later", async () => {
    const { save, read, pending, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ ...record, identifiers: { goodreads: ["27213329"] } }));
    await save({ type: "book", title: book.title });
    await Promise.all(pending);
    expect(fetch).not.toHaveBeenCalled();
    await save({ author: book.author }, 1);
    await Promise.all(pending);
    expect(read()).toMatchObject({ goodreads_id: "27213329" });
  });

  it("does not look up other media, manual identifiers or unrelated edits", async () => {
    const { save, pending, fetch } = setup();
    await save({ ...book, type: "movie" });
    await save({ ...book, isbn: "1501111108" });
    await save({ ...book, apple_books_id: "456" });
    await save({ ...book, goodreads_id: "123" });
    await save({ title: "Changed" }, 2);
    await save({ note: "edited" }, 3);
    await Promise.all(pending);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never overwrites the user's identifier if the lookup completes after an edit", async () => {
    const { save, read, pending, fetch } = setup();
    let finish!: (value: Response) => void;
    fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    await save(book);
    await save({ goodreads_id: "999" }, 1);
    finish(Response.json(record));
    await Promise.all(pending);
    expect(read()).toMatchObject({ goodreads_id: "999", isbn: null });
  });

  it("rejects an audio edition and falls back to a single exact ebook", async () => {
    const { save, read, pending, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ ...record, physical_format: "Audiobook" }))
      .mockResolvedValueOnce(Response.json({ results: [{ trackName: book.title, artistName: "Angela Duckworth", trackId: 456 }] }));
    await save(book);
    await Promise.all(pending);
    expect(read()).toMatchObject({ apple_books_id: "456", isbn: null });
  });

  it.each([
    ["competing works", [work, { ...work, key: "/works/OL1W" }]],
    ["other author", [{ ...work, author_name: ["A. Writer"] }]],
    ["different volume", [{ ...work, editions: { docs: [{ title: "Grit", subtitle: "Volume 2", isbn: ["1501111108"] }] } }]],
    ["invalid checksum", [{ ...work, editions: { docs: [{ ...work.editions.docs[0], isbn: ["9781501111104"] }] } }]],
  ] as const)("skips %s and ambiguous fallback results", async (_, docs) => {
    const { save, read, pending, fetch } = setup();
    const ebook = { trackName: book.title, artistName: "Angela Duckworth" };
    fetch.mockReset().mockResolvedValueOnce(Response.json({ docs }))
      .mockResolvedValueOnce(Response.json({ results: [{ ...ebook, trackId: 1 }, { ...ebook, trackId: 2 }] }));
    await save(book);
    await Promise.all(pending);
    expect(fetch.mock.calls.map(([url]) => url.hostname)).toEqual(["openlibrary.org", "itunes.apple.com"]);
    expect(read()).toMatchObject({ isbn: null, goodreads_id: null, apple_books_id: null });
  });

  it("keeps the saved book when the catalogs are unavailable", async () => {
    const { save, read, pending, fetch } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetch.mockReset().mockRejectedValue(new Error("offline"));
    expect((await save(book)).status).toBe(201);
    await Promise.all(pending);
    expect(read()).toMatchObject({ ...book, isbn: null });
  });
});
