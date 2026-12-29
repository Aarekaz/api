import { nowIso } from "../utils/date";
import { parseStoredRecord } from "./shelf-enrich";

type Book = { title: string; author: string };
type Edition = { title?: string; subtitle?: string; isbn?: string[]; language?: string[]; edition_name?: string[] };
type RecordDetails = {
  title: string; subtitle?: string; physical_format?: string; identifiers?: { goodreads?: string[] };
  isbn_10?: string[]; isbn_13?: string[]; works?: { key: string }[];
};
type Work = { key: string; title: string; author_name?: string[]; editions?: { docs: Edition[] } };
type Ebook = { trackId: number; trackName: string; artistName: string };

const words = (s: string) => s.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
  .replace(/['’]/g, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const authorName = (s: string) => s.trim().replace(/,\s*ph\.?d\.?$/i, "").replace(/^([^,]+),\s*([^,]+)$/, "$2 $1");
const titleKey = (s: string) => words(s).replace(/^the /, "");
const companion = /\b(summary|workbook|study guide|boxed set|calendar|graphic novel|abridged|audio\s?book|audio|cd rom|analysis of)\b/;

function validISBN(isbn: string): boolean {
  if (!/^(97[89]\d{10}|\d{9}[\dX])$/.test(isbn)) return false;
  const sum = [...isbn].reduce((total, char, i) => {
    const weight = isbn.length === 10 ? 10 - i : i % 2 ? 3 : 1;
    return total + (char === "X" ? 10 : Number(char)) * weight;
  }, 0);
  return sum % (isbn.length === 10 ? 11 : 10) === 0;
}

// Work-level ISBN arrays mix translations, adaptations and editions. Only take the
// catalog's featured edition of a single matching work, and check the edition too.
function catalogEdition(book: Book, works: Work[], key?: string) {
  const [title, ...rest] = book.title.split(":");
  const subtitle = words(rest.join(" "));
  const author = words(authorName(book.author));
  const matches = works.filter(work => (!key || work.key === key)
    && titleKey(work.title.split(":")[0]) === titleKey(title)
    && work.author_name?.some(name => words(authorName(name)) === author));
  if (matches.length !== 1) return;
  const edition = matches[0].editions?.docs[0];
  if (!edition?.title || titleKey(edition.title.split(":")[0]) !== titleKey(title)) return;
  if (edition.language?.length && !edition.language.includes("eng")) return;
  const extra = words([edition.title.split(":").slice(1).join(" "), edition.subtitle].join(" "));
  if (subtitle && subtitle !== extra) return;
  if (!subtitle && /\b(volume|vol|part|book)\s+\w+/.test(extra)) return;
  if (companion.test(words([edition.title, edition.subtitle, ...(edition.edition_name ?? [])].join(" ")))) return;
  const ids = (edition.isbn ?? []).map(s => s.replace(/[\s-]/g, "").toUpperCase()).filter(validISBN);
  const preferred = ids.filter(id => id.length === 13);
  const choices = preferred.length ? preferred : ids;
  if (choices.length === 1) return { isbn: choices[0], work: matches[0].key };
}

async function search<T>(endpoint: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {
    headers: { "User-Agent": "AnuragOS/1.0 (personal shelf; https://anuragd.me)", Accept: "application/json" },
    signal: AbortSignal.timeout(6500),
  });
  if (!response.ok) throw new Error("Catalog unavailable");
  return response.json<T>();
}

async function libraryMatch(book: Book, title: string, author: string, key?: string) {
  const result = await search<{ docs: Work[] }>("https://openlibrary.org/search.json", {
    title, author, lang: "en", limit: "10",
    fields: "key,title,author_name,editions,editions.title,editions.subtitle,editions.isbn,editions.language,editions.edition_name",
  });
  const edition = catalogEdition(book, result.docs, key);
  if (!edition) return;
  const record = await search<RecordDetails>("https://openlibrary.org/isbn/" + edition.isbn + ".json");
  if (!record.works?.some(w => w.key === edition.work)
      || ![...(record.isbn_10 ?? []), ...(record.isbn_13 ?? [])].includes(edition.isbn)
      || titleKey(record.title.split(":")[0]) !== titleKey(title)
      || companion.test(words([record.physical_format, record.title, record.subtitle].join(" ")))) return;
  const ids = record.identifiers?.goodreads;
  if (ids?.length === 1 && /^[1-9]\d*$/.test(ids[0])) return { field: "goodreads_id", value: ids[0] };
  return { field: "isbn", value: edition.isbn };
}

async function lookup(book: Book, key?: string) {
  const title = book.title.split(":")[0].trim();
  const author = authorName(book.author);
  if (!titleKey(title) || !words(author)) return;
  const library = await libraryMatch(book, title, author, key).catch(() => undefined);
  if (library || key) return library; // Respect a work already selected in OS.

  const apple = await search<{ results: Ebook[] }>("https://itunes.apple.com/search", {
    term: book.title + " " + author, media: "ebook", entity: "ebook", country: "us", limit: "10",
  });
  const hits = apple.results.filter(e => words(e.trackName) === words(book.title)
    && words(e.artistName) === words(author) && Number.isSafeInteger(e.trackId) && e.trackId > 0);
  if (hits.length === 1) return { field: "apple_books_id", value: String(hits[0].trackId) };
}

const missing = "type = 'book' AND COALESCE(isbn, '') = '' AND COALESCE(goodreads_id, '') = '' AND COALESCE(apple_books_id, '') = ''";

export async function fillBookCatalog(db: D1Database, id: number) {
  const row = await db.prepare(
    `SELECT title, author, url, metadata_json, created_at FROM shelf_items WHERE id = ? AND ${missing} AND title IS NOT NULL AND author IS NOT NULL`
  ).bind(id).first<Book & { url: string | null; metadata_json: string | null; created_at: string }>();
  if (!row || /^https?:\/\/(?:www\.)?(?:goodreads\.com\/book\/show\/|books\.apple\.com\/|openlibrary\.org\/(?:books|works|isbn)\/)/i.test(row.url ?? "")) return;
  const meta = parseStoredRecord(row.metadata_json);
  const key = meta.openlibrary_key ?? meta.open_library_key;
  const match = await lookup(row, typeof key === "string" ? key : undefined);
  if (!match) return;

  // A late response must not overwrite a manual correction, replacement or deletion.
  await db.prepare(
    `UPDATE shelf_items SET ${match.field} = ?, updated_at = ?
     WHERE id = ? AND ${missing} AND title = ? AND author = ? AND url IS ? AND created_at IS ? AND metadata_json IS ?`
  ).bind(match.value, nowIso(), id, row.title, row.author, row.url, row.created_at, row.metadata_json).run();
}
