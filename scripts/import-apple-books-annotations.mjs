#!/usr/bin/env node
// Brings Apple Books' highlights and notes into /v1/highlights, onto the books
// import-books.mjs uploaded (document_id book:<id>), with the EPUB CFI as the
// locator ({type: "epubcfi", value}) and the time each was made.
//
//   node scripts/import-apple-books-annotations.mjs --dry-run   # what it would do, nothing written
//   node scripts/import-apple-books-annotations.mjs             # do it
//
// Reads, never writes, Apple Books' own databases: each is copied (with its
// -wal and -shm) to a temporary folder and opened read-only there.
//   ~/Library/Containers/com.apple.iBooksX/Data/Documents/AEAnnotation/*.sqlite  (ZAEANNOTATION)
//   ~/Library/Containers/com.apple.iBooksX/Data/Documents/BKLibrary/*.sqlite     (ZBKLIBRARYASSET)
// --annotations <file> and --library <file> point at other copies. macOS may
// hide these folders from Terminal until it has Full Disk Access.
//
// A book is found by its file: the asset's ZPATH, hashed the way the upload
// hashed it, against the library's sha256. A file not on this Mac falls back
// to the title (and the author's surname) when exactly one book matches.
// Running it again adds nothing: a mark already there (same CFI and text) is skipped.
// PDFs keep their marks inside the PDF, not here, so this only finds EPUBs'.
//
// The API token is read from ../os/.env.local (API_TOKEN) and never printed.

import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir, tmpdir } from "node:os";
// node:sqlite is built into Node 22.5 and later.
import { DatabaseSync } from "node:sqlite";
import { api, base, bookSha256, readToken, useToken } from "./books-lib.mjs";

const args = process.argv.slice(2);
const option = (name) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
const dryRun = args.includes("--dry-run");
const DOCS = join(homedir(), "Library/Containers/com.apple.iBooksX/Data/Documents");

/** Apple's Core Data dates count seconds from 2001-01-01. */
const coreDataDate = (seconds) => (typeof seconds === "number" ? new Date((seconds + 978_307_200) * 1000).toISOString() : undefined);

// Apple Books' highlight styles. Any short colour name is kept by the API; the apps draw the ones they know.
const STYLES = { 0: "underline", 1: "green", 2: "blue", 3: "yellow", 4: "pink", 5: "purple" };

function newestSqlite(dir, explicit) {
  if (explicit) return explicit;
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".sqlite")).map((f) => join(dir, f));
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

/** A read-only copy of a SQLite database (with its journal files) in `work`. */
function openCopy(path, work) {
  const copy = join(work, basename(path));
  copyFileSync(path, copy);
  for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
  return new DatabaseSync(copy, { readOnly: true });
}

function requireColumns(db, table, needed) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  if (!have.size) throw new Error(`${table} isn't in this database`);
  const missing = needed.filter((c) => !have.has(c));
  if (missing.length) throw new Error(`${table} has no ${missing.join(", ")}; Apple Books' schema has changed, so nothing was imported`);
  return have;
}

/** A title compared loosely (the API's rule): lower case, no subtitle, letters and digits only. */
const looseTitle = (title) => String(title ?? "").toLowerCase().split(/:| - | — /)[0].normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");
const surname = (author) => String(author ?? "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]+/gu, " ").trim().split(/\s+/).pop() ?? "";

async function allBooks() {
  const books = [];
  let cursor = null;
  do {
    const { body } = await api(`/v1/books?limit=2000${cursor ? `&cursor=${cursor}` : ""}`);
    books.push(...body.items);
    cursor = body.next_cursor;
  } while (cursor);
  return books;
}

async function main() {
  const annotationsPath = newestSqlite(join(DOCS, "AEAnnotation"), option("--annotations"));
  const libraryPath = newestSqlite(join(DOCS, "BKLibrary"), option("--library"));
  if (!annotationsPath || !libraryPath) {
    console.error(`Apple Books' databases aren't readable here:\n  ${join(DOCS, "AEAnnotation")}\n  ${join(DOCS, "BKLibrary")}\n`
      + "Open Books on this Mac once (or give Terminal Full Disk Access), or pass --annotations <file> --library <file>.");
    process.exit(1);
  }
  useToken(readToken());

  const work = mkdtempSync(join(tmpdir(), "apple-books-"));
  try {
    const annotationsDb = openCopy(annotationsPath, work);
    const libraryDb = openCopy(libraryPath, work);
    const columns = requireColumns(annotationsDb, "ZAEANNOTATION", ["ZANNOTATIONASSETID", "ZANNOTATIONSELECTEDTEXT", "ZANNOTATIONNOTE",
      "ZANNOTATIONLOCATION", "ZANNOTATIONSTYLE", "ZANNOTATIONCREATIONDATE", "ZANNOTATIONDELETED"]);
    requireColumns(libraryDb, "ZBKLIBRARYASSET", ["ZASSETID", "ZTITLE", "ZAUTHOR", "ZPATH"]);

    const uuid = columns.has("ZANNOTATIONUUID") ? "ZANNOTATIONUUID" : "NULL";
    const marks = annotationsDb.prepare(
      `SELECT ZANNOTATIONASSETID AS asset, ZANNOTATIONSELECTEDTEXT AS text, ZANNOTATIONNOTE AS note, ZANNOTATIONLOCATION AS cfi,
         ZANNOTATIONSTYLE AS style, ZANNOTATIONCREATIONDATE AS created, ${uuid} AS uuid
       FROM ZAEANNOTATION WHERE ZANNOTATIONDELETED = 0 AND ZANNOTATIONLOCATION IS NOT NULL ORDER BY ZANNOTATIONCREATIONDATE`,
    ).all();
    const assets = new Map(libraryDb.prepare("SELECT ZASSETID AS id, ZTITLE AS title, ZAUTHOR AS author, ZPATH AS path FROM ZBKLIBRARYASSET")
      .all().map((a) => [a.id, a]));
    annotationsDb.close();
    libraryDb.close();

    const books = await allBooks();
    const bySha = new Map(books.map((b) => [b.sha256, b]));
    const bookFor = new Map();
    const findBook = async (assetId) => {
      if (bookFor.has(assetId)) return bookFor.get(assetId);
      const asset = assets.get(assetId);
      let found = null;
      if (asset?.path && existsSync(asset.path)) {
        try {
          const folder = statSync(asset.path).isDirectory();
          found = bySha.get(await bookSha256(asset.path, folder)) ?? null;
        } catch { /* not downloaded or unreadable: try the title */ }
      }
      if (!found && asset?.title) {
        const same = books.filter((b) => looseTitle(b.title) === looseTitle(asset.title)
          && (!asset.author || !b.author || surname(b.author) === surname(asset.author)));
        if (same.length === 1) found = same[0];
      }
      bookFor.set(assetId, { asset, book: found });
      return bookFor.get(assetId);
    };

    const summary = { added: 0, already: 0, positions: 0, unmatched: new Map(), failed: [] };
    const existing = new Map();
    for (const mark of marks) {
      const text = (mark.text ?? "").trim();
      const note = (mark.note ?? "").trim();
      // A place with no passage and no note is where reading stopped, not a mark.
      if (!text && !note) { summary.positions += 1; continue; }
      const { asset, book } = await findBook(mark.asset);
      if (!book) {
        const name = asset?.title ?? mark.asset;
        summary.unmatched.set(name, (summary.unmatched.get(name) ?? 0) + 1);
        continue;
      }
      if (!existing.has(book.id)) {
        const { body } = await api(`/v1/highlights?document_id=${encodeURIComponent(`book:${book.id}`)}&limit=2000`);
        existing.set(book.id, body.items);
      }
      const there = existing.get(book.id).some((h) => h.locator?.value === mark.cfi && (h.text ?? "") === text.slice(0, 5000));
      if (there) { summary.already += 1; continue; }

      const highlight = {
        document_id: `book:${book.id}`,
        text: text.slice(0, 5000) || note.slice(0, 200),
        note: note ? note.slice(0, 5000) : null,
        color: STYLES[mark.style] ?? null,
        kind: note ? "note" : "highlight",
        locator: { type: "epubcfi", value: mark.cfi, source: "apple-books", ...(mark.uuid ? { id: mark.uuid } : {}) },
        created_at: coreDataDate(mark.created),
      };
      if (dryRun) {
        console.log(`would add to "${book.title}": ${highlight.kind} "${highlight.text.slice(0, 60)}${highlight.text.length > 60 ? "…" : ""}"`);
        summary.added += 1;
        continue;
      }
      try {
        const { body } = await api("/v1/highlights", { method: "POST", json: highlight });
        existing.get(book.id).push(body);
        summary.added += 1;
      } catch (error) {
        summary.failed.push(`${book.title}: ${error.message}`);
      }
    }

    console.log(`\nSummary${dryRun ? " (dry run: nothing written)" : ""} against ${base}`);
    console.log(`  ${dryRun ? "would add" : "added"}: ${summary.added}`);
    console.log(`  already there: ${summary.already}`);
    console.log(`  reading places without a passage (skipped): ${summary.positions}`);
    if (summary.unmatched.size) {
      console.log(`  books not in the library (import them first): ${summary.unmatched.size}`);
      for (const [title, count] of summary.unmatched) console.log(`    ${title} (${count})`);
    }
    if (summary.failed.length) {
      console.log(`  failed: ${summary.failed.length}`);
      for (const line of summary.failed) console.log(`    ${line}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
