import type { Env } from "../types/env";
import { qwen } from "./discover/features";
import { findLinkByUrl } from "./links/store";
import { semanticSearch, type ItemTraits } from "./semantic-index";

export type ResonateRelation = "tension" | "example" | "mechanism" | "reflection";

export type ResonateInput = {
  url?: string;
  title?: string;
  text: string;
  selection?: string;
  journal?: boolean;
  limit?: number;
};

export type ResonateItem = {
  kind: "highlight" | "bookmark" | "note" | "writing" | "journal" | "link" | "book" | "quote";
  id: string;
  document_id: string;
  title: string;
  snippet: string;
  score: number;
  relation: ResonateRelation | null;
  item_key: string;
  annotation?: boolean;
};

export type ResonateResponse = {
  items: ResonateItem[];
  silent: boolean;
  model: string;
};

const RELATION_THRESHOLD = 0.62;
const DEFAULT_MIN_SCORE = 0.52;
const SHORT_SELECTION_MIN_SCORE = 0.5;

function relationFromTraits(raw: string | null): ResonateRelation | null {
  if (!raw) return null;
  let traits: Partial<ItemTraits>;
  try {
    traits = JSON.parse(raw) as Partial<ItemTraits>;
  } catch {
    return null;
  }
  const candidates: Array<[ResonateRelation, unknown]> = [
    ["tension", traits.counterpoint],
    ["example", traits.example],
    ["mechanism", traits.mechanism],
    ["reflection", traits.reflection],
  ];
  let best: { relation: ResonateRelation; score: number } | null = null;
  for (const [relation, value] of candidates) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < RELATION_THRESHOLD) continue;
    if (!best || value > best.score) best = { relation, score: value };
  }
  return best?.relation ?? null;
}

/**
 * Memory in the Margin: given the page or passage currently being read, surface
 * 0-3 high-signal connections from the owner's private semantic index (or stay
 * silent when nothing clears the similarity bar).
 */
export async function resonateWithPage(env: Env, input: ResonateInput): Promise<ResonateResponse> {
  if (!env.AI || !env.DB) return { items: [], silent: true, model: qwen };
  const hasAny = await env.DB.prepare("SELECT 1 FROM semantic_embeddings LIMIT 1").first();
  if (!hasAny) return { items: [], silent: true, model: qwen };

  let currentId: string | null = null;
  if (input.url?.trim()) {
    const existing = await findLinkByUrl(env, input.url).catch(() => null);
    currentId = existing?.id ?? null;
  }

  const selection = input.selection?.trim() ?? "";
  const title = input.title?.trim() ?? "";
  const body = input.text.trim();
  const queryText = [selection, title, body].filter(Boolean).join("\n").slice(0, 2400);
  if (!queryText) return { items: [], silent: true, model: qwen };

  const minScore =
    selection.length > 0 && selection.length < 280
      ? SHORT_SELECTION_MIN_SCORE
      : DEFAULT_MIN_SCORE;
  const maxItems = Math.max(1, Math.min(input.limit ?? 3, 5));

  const hits = await semanticSearch(env, queryText, {
    journal: Boolean(input.journal),
    limit: 16,
    minScore: SHORT_SELECTION_MIN_SCORE,
  });

  const pool: ResonateItem[] = [];
  for (const hl of hits.highlights) {
    if (currentId && (hl.id === currentId || hl.document_id === currentId)) continue;
    const kind = hl.highlight_kind === "bookmark" ? "bookmark" : "highlight";
    pool.push({
      kind,
      id: hl.id,
      document_id: hl.document_id,
      title: hl.title || "Saved highlight",
      snippet: hl.text,
      score: hl.score,
      relation: null,
      item_key: `hl:${hl.id}`,
      annotation: hl.annotation,
    });
  }
  for (const doc of hits.documents) {
    if (doc.kind === "journal" && !input.journal) continue;
    if (currentId && doc.id === currentId) continue;
    const kind = (["note", "writing", "journal", "quote"].includes(doc.kind) ? doc.kind : "note") as ResonateItem["kind"];
    pool.push({
      kind,
      id: doc.id,
      document_id: doc.id,
      title: doc.title || (kind === "writing" ? "Draft" : kind === "journal" ? "Journal" : "Note"),
      snippet: doc.snippet,
      score: doc.score,
      relation: null,
      item_key: `doc:${doc.id}`,
    });
  }
  for (const link of hits.links) {
    if (currentId && link.id === currentId) continue;
    pool.push({
      kind: "link",
      id: link.id,
      document_id: link.id,
      title: link.title || link.site || "Saved article",
      snippet: link.excerpt,
      score: link.score,
      relation: null,
      item_key: `link:${link.id}`,
    });
  }
  for (const book of hits.books) {
    const docId = `book:${book.id}`;
    if (currentId && (book.id === currentId || docId === currentId)) continue;
    pool.push({
      kind: "book",
      id: book.id,
      document_id: docId,
      title: book.title,
      snippet: book.author ? `by ${book.author} · ${book.status}` : book.status,
      score: book.score,
      relation: null,
      item_key: `book:${book.id}`,
    });
  }

  // Filter by score threshold and deduplicate by source document_id (keep strongest).
  const byDoc = new Map<string, ResonateItem>();
  for (const candidate of pool.sort((a, b) => b.score - a.score)) {
    if (candidate.score < minScore) continue;
    if (!byDoc.has(candidate.document_id)) {
      byDoc.set(candidate.document_id, candidate);
    }
  }
  const chosen = [...byDoc.values()].sort((a, b) => b.score - a.score).slice(0, maxItems);
  if (chosen.length === 0) return { items: [], silent: true, model: qwen };

  // Fetch CLEF trait tags sequentially (never concurrent with semanticSearch batch).
  const placeholders = chosen.map(() => "?").join(",");
  const traitRows = await env.DB.prepare(
    `SELECT item_key, traits_json FROM semantic_embeddings WHERE item_key IN (${placeholders})`,
  )
    .bind(...chosen.map((item) => item.item_key))
    .all<{ item_key: string; traits_json: string | null }>()
    .catch(() => ({ results: [] as { item_key: string; traits_json: string | null }[] }));
  const traitMap = new Map(traitRows.results.map((r) => [r.item_key, r.traits_json]));

  const items = chosen.map((item) => ({
    ...item,
    relation: relationFromTraits(traitMap.get(item.item_key) ?? null),
  }));

  return { items, silent: items.length === 0, model: qwen };
}
