// node --test scripts/discover-eval.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { evidence, positive, replay, type Article } from "./discover-eval.ts";

const day = 86_400_000;
const at = (n: number) => new Date(n * day).toISOString();
function article(i: number): Article {
  return {
    id: String(i), url: `https://publisher${i % 7}.example/${i}`,
    title: `An article on design ${i}`, excerpt: null,
    created_at: at(i), read_at: null, first_read: null, read60_at: null,
    progress: null, progress_at: null, first_mark: null,
  };
}

test("a snapshot's final state cannot leak through the training cutoff", () => {
  const a = article(0);
  const later = {
    ...a, first_mark: at(5), mark_count: 20, progress: 0.99, progress_at: at(5),
    read_at: at(6), first_read: at(5), read60_at: at(5), seconds: 900,
  };
  assert.deepEqual(evidence(later, 5 * day), evidence(a, 5 * day));
  assert.equal(evidence(later, 6 * day).marks, 1);
  assert.equal(evidence(later, 5 * day).readMinute, 0);
  assert.equal(evidence(later, 6 * day).readMinute, 1);
  assert.equal(evidence(later, 6 * day).finished, 0);
  assert.equal(evidence(later, 7 * day).finished, 1);
});

test("seven-day labels ignore late progress and archives without independent evidence", () => {
  const a = article(3);
  assert.equal(positive({ ...a, first_mark: at(2) }), false);
  assert.equal(positive({ ...a, read_at: at(4) }), false);
  assert.equal(positive({ ...a, progress: 1, progress_at: at(10) }), false);
  assert.equal(positive({ ...a, first_read: at(4), read60_at: at(11) }), false);
  assert.equal(positive({ ...a, read_at: at(4), first_read: at(4) }), true);
  assert.equal(positive({ ...a, first_mark: at(3) }), true);
  assert.equal(positive({ ...a, read60_at: at(9) }), true);
  assert.equal(positive({ ...a, progress: 0.9, progress_at: at(9) }), true);
});

test("all forward batches use the same eligible saves and aggregate output is anonymous", () => {
  const rows = Array.from({ length: 38 }, (_, i) => article(i));
  rows[31].first_mark = at(32); // first in newest-first order
  rows.push({ ...article(41), url: rows[12].url + "/?utm_source=testing" });
  rows.push({ ...article(42), title: rows[5].title });
  rows.push({ ...article(43), url: "https://publisher.example/a.pdf" });
  rows.push(article(44));
  const r = replay(rows, 50 * day);
  assert.deepEqual(r, replay([...rows].reverse(), 50 * day));
  assert.deepEqual(r.counts, {
    input: 42, ineligible: 1, immature: 1, aliases: 2, warmup: 20, tail: 0, heldOut: 18, positives: 1,
  });
  assert.equal(r.informativeBatches, 1);
  assert.equal(r.result?.newest.ndcgAt5, 0.5);
  assert.equal(r.result?.newest.hits, 1);
  assert.equal(r.result?.newest.meanDistinctSourcesAt5, 5);
  assert.deepEqual(r.result?.previousPersonal, r.result?.challenger);
  assert.equal(r.changedFromPreviousTop5, 0);
  assert.equal(r.result?.vsPreviousPersonal.ties, 2);
  assert.ok((r.result?.vsBaseline.ties ?? 0) >= 1);
  assert.equal(/publisher|design|example/.test(JSON.stringify(r)), false);
});

test("compares the new reading signal against the previous personal ranking on identical candidates", () => {
  const rows = Array.from({ length: 32 }, (_, i) => article(i));
  for (const row of rows) {
    row.title = "General essay";
    if (Number(row.id) < 10) {
      row.title = "Writing";
      row.read_at = row.created_at; // Archived, no reading receipt.
    }
    if (Number(row.id) >= 10 && Number(row.id) < 20) {
      row.title = "Design";
      row.first_read = row.read60_at = row.created_at;
    }
  }
  rows[20].title = "Design";
  rows[20].first_mark = rows[20].created_at;
  rows[24].title = "Writing";
  const run = replay(rows, 50 * day);
  assert.equal(run.changedFromPreviousTop5, 1);
  const result = run.result!;
  assert.equal(result.challenger.ndcgAt5, 1);
  assert.equal(result.newest.hits, 0);
  assert.ok(result.previousPersonal.ndcgAt5 < 1);
  assert.equal(result.vsPreviousPersonal.wins, 1);
  assert.equal(result.vsPreviousPersonal.pairedBootstrap95, null);
});

test("reporting no evaluation is preferable to scoring a batch that cannot separate five picks", () => {
  const r = replay(Array.from({ length: 25 }, (_, i) => article(i)), 50 * day);
  assert.equal(r.counts.tail, 5);
  assert.equal(r.result, null);
});
